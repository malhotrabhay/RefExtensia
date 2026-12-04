const EXPRESSIONS = ["neutral", "happy", "sad", "angry", "surprised", "talk"];
const setup = document.querySelector("#setup");
const game = document.querySelector("#game");
const setupForm = document.querySelector("#setup-form");
const portrait = document.querySelector("#portrait");
const preview = document.querySelector("#preview");
const uploadPrompt = document.querySelector("#upload-prompt");
const setupError = document.querySelector("#setup-error");
const dialogue = document.querySelector("#dialogue");
const sprite = document.querySelector("#sprite");
const character = document.querySelector("#character");
const vfx = document.querySelector("#vfx");
const chatForm = document.querySelector("#chat-form");
const messageInput = document.querySelector("#message");
const sessionId = crypto.randomUUID();
let activeCharacter = null;
let talkTimer = null;
let voiceEnabled = false;
let kokoroReady = false;
let activeAudio = null;
let activeAudioContext = null;
let lipFrame = 0;
let activeAudioUrl = null;

function setCharacter(data) {
  activeCharacter = data;
  setup.hidden = true;
  game.hidden = false;
  document.querySelector("#character-name").textContent = data.persona.name.toUpperCase();
  sprite.src = data.sprites.neutral;
  localStorage.setItem("yume-character", data.id);
}

function showError(target, error) {
  target.textContent = error instanceof Error ? error.message : "Something went wrong. Please try again.";
}

async function loadCharacter(id) {
  const response = await fetch(`/api/character/${encodeURIComponent(id)}`);
  if (!response.ok) throw new Error("Saved character could not be loaded.");
  setCharacter(await response.json());
}

portrait.addEventListener("change", () => {
  const file = portrait.files?.[0];
  if (!file) return;
  preview.src = URL.createObjectURL(file);
  preview.hidden = false;
  uploadPrompt.hidden = true;
});

for (const eventName of ["dragenter", "dragover"]) {
  document.querySelector(".upload-zone").addEventListener(eventName, (event) => {
    event.preventDefault();
    event.currentTarget.classList.add("dragging");
  });
}
for (const eventName of ["dragleave", "drop"]) {
  document.querySelector(".upload-zone").addEventListener(eventName, (event) => {
    event.preventDefault();
    event.currentTarget.classList.remove("dragging");
  });
}
document.querySelector(".upload-zone").addEventListener("drop", (event) => {
  const file = event.dataTransfer?.files?.[0];
  if (!file || !file.type.startsWith("image/")) return;
  const transfer = new DataTransfer();
  transfer.items.add(file);
  portrait.files = transfer.files;
  portrait.dispatchEvent(new Event("change"));
});

setupForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  setupError.textContent = "";
  const file = portrait.files?.[0];
  if (!file) return showError(setupError, new Error("Choose a portrait to continue."));
  const submit = setupForm.querySelector("button[type=submit]");
  submit.disabled = true;
  submit.querySelector("span").textContent = "Creating your story…";
  try {
    const form = new FormData(setupForm);
    const query = new URLSearchParams({
      name: form.get("name"),
      personality: form.get("personality"),
      scenario: form.get("scenario"),
      remove_background: form.has("remove_background") ? "true" : "false",
      warp_expressions: form.has("warp_expressions") ? "true" : "false",
    });
    const response = await fetch(`/api/character/upload?${query}`, {
      method: "POST",
      headers: { "Content-Type": file.type },
      body: file,
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.detail || "Could not create character.");
    setCharacter(result);
  } catch (error) {
    showError(setupError, error);
  } finally {
    submit.disabled = false;
    submit.querySelector("span").textContent = "Begin your story";
  }
});

function appendLine(role, name, text, animate = false) {
  const line = document.createElement("article");
  line.className = `line ${role}`;
  const label = document.createElement("span");
  label.className = "line-name";
  label.textContent = name;
  const content = document.createElement("p");
  content.className = "line-text";
  line.append(label, content);
  dialogue.querySelector(".empty-dialogue")?.remove();
  dialogue.append(line);
  if (!animate) {
    content.textContent = text;
    dialogue.scrollTop = dialogue.scrollHeight;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let index = 0;
    const tick = () => {
      content.textContent = text.slice(0, index);
      index = Math.min(index + 3, text.length);
      dialogue.scrollTop = dialogue.scrollHeight;
      if (index >= text.length) resolve();
      else requestAnimationFrame(tick);
    };
    tick();
  });
}

function animateResponse(result) {
  const expression = EXPRESSIONS.includes(result.emotion) ? result.emotion : "neutral";
  sprite.src = activeCharacter.sprites[expression] || activeCharacter.sprites.neutral;
  vfx.className = `vfx vfx-${result.vfx || "none"}`;
  character.className = `character animation-${result.animation || "none"}`;
}

function stopVoice() {
  window.clearInterval(talkTimer);
  cancelAnimationFrame(lipFrame);
  character.classList.remove("talking");
  if ("speechSynthesis" in window) window.speechSynthesis.cancel();
  if (activeAudio) {
    activeAudio.pause();
    activeAudio = null;
  }
  if (activeAudioUrl) {
    URL.revokeObjectURL(activeAudioUrl);
    activeAudioUrl = null;
  }
  if (activeAudioContext) {
    void activeAudioContext.close();
    activeAudioContext = null;
  }
}

function currentExpression(result) {
  const expression = EXPRESSIONS.includes(result.emotion) ? result.emotion : "neutral";
  return activeCharacter.sprites[expression];
}

function speakWithBrowser(text, result) {
  if (!voiceEnabled || !("speechSynthesis" in window)) return;
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.onstart = () => {
    character.classList.add("talking");
    talkTimer = window.setInterval(() => {
      sprite.src = sprite.src === activeCharacter.sprites.talk
        ? currentExpression(result)
        : activeCharacter.sprites.talk;
    }, 180);
  };
  utterance.onend = utterance.onerror = () => {
    window.clearInterval(talkTimer);
    character.classList.remove("talking");
    sprite.src = currentExpression(result);
  };
  window.speechSynthesis.cancel();
  window.speechSynthesis.speak(utterance);
}

async function speakWithKokoro(text, result) {
  const response = await fetch("/api/tts", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text }),
  });
  if (!response.ok) {
    const body = await response.json();
    throw new Error(body.detail || "Kokoro speech synthesis failed.");
  }
  const blob = await response.blob();
  activeAudioUrl = URL.createObjectURL(blob);
  activeAudio = new Audio(activeAudioUrl);
  activeAudioContext = new AudioContext();
  const analyser = activeAudioContext.createAnalyser();
  analyser.fftSize = 256;
  const source = activeAudioContext.createMediaElementSource(activeAudio);
  source.connect(analyser);
  analyser.connect(activeAudioContext.destination);
  const samples = new Uint8Array(analyser.fftSize);
  const drawLipSync = () => {
    analyser.getByteTimeDomainData(samples);
    let energy = 0;
    for (const sample of samples) {
      const amplitude = (sample - 128) / 128;
      energy += amplitude * amplitude;
    }
    sprite.src = energy / samples.length > 0.0025
      ? activeCharacter.sprites.talk
      : currentExpression(result);
    lipFrame = requestAnimationFrame(drawLipSync);
  };
  activeAudio.addEventListener("ended", () => {
    cancelAnimationFrame(lipFrame);
    character.classList.remove("talking");
    sprite.src = currentExpression(result);
    if (activeAudioUrl) URL.revokeObjectURL(activeAudioUrl);
    activeAudio = null;
    activeAudioUrl = null;
    if (activeAudioContext) void activeAudioContext.close();
    activeAudioContext = null;
  }, { once: true });
  await activeAudioContext.resume();
  await activeAudio.play();
  character.classList.add("talking");
  drawLipSync();
}

async function speak(text, result) {
  if (!voiceEnabled) return;
  stopVoice();
  if (kokoroReady) {
    try {
      await speakWithKokoro(text, result);
      return;
    } catch (error) {
      stopVoice();
      await appendLine("error-line", "VOICE", `Neural voice unavailable: ${error.message}. Using browser voice.`);
    }
  }
  speakWithBrowser(text, result);
}

chatForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const message = messageInput.value.trim();
  if (!message || !activeCharacter) return;
  messageInput.value = "";
  messageInput.disabled = true;
  chatForm.querySelector(".send-button").disabled = true;
  await appendLine("user", "YOU", message);
  try {
    const response = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session_id: sessionId, character_id: activeCharacter.id, message }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.detail || "Could not send message.");
    animateResponse(result);
    await appendLine("character-line", activeCharacter.persona.name.toUpperCase(), result.dialogue, true);
    speak(result.dialogue, result);
  } catch (error) {
    await appendLine("error-line", "STORY", error.message);
  } finally {
    messageInput.disabled = false;
    chatForm.querySelector(".send-button").disabled = false;
    messageInput.focus();
  }
});

document.querySelector("#speak-toggle").addEventListener("click", (event) => {
  voiceEnabled = !voiceEnabled;
  event.currentTarget.classList.toggle("enabled", voiceEnabled);
  event.currentTarget.setAttribute("aria-pressed", String(voiceEnabled));
  event.currentTarget.title = voiceEnabled ? "Voice on" : "Voice off";
  if (!voiceEnabled) {
    stopVoice();
    sprite.src = activeCharacter?.sprites.neutral || "";
  }
});

document.querySelector("#restart").addEventListener("click", () => {
  localStorage.removeItem("yume-character");
  stopVoice();
  game.hidden = true;
  setup.hidden = false;
  activeCharacter = null;
});

const savedCharacter = localStorage.getItem("yume-character");
if (savedCharacter) {
  loadCharacter(savedCharacter).catch(() => localStorage.removeItem("yume-character"));
}

fetch("/api/models")
  .then((response) => response.ok ? response.json() : Promise.reject(new Error("Could not check models.")))
  .then((status) => {
    kokoroReady = status.kokoro_ready || status.inflect_ready;
    const backgroundToggle = document.querySelector("#remove-background");
    const warpToggle = document.querySelector("#warp-expressions");
    backgroundToggle.disabled = !status.background_removal_ready;
    warpToggle.disabled = !status.expression_warp_ready;
    document.querySelector("#background-status").textContent = status.background_removal_ready
      ? "isnet-anime · ONNX CPU · ready"
      : "isnet-anime · install optional models";
    document.querySelector("#warp-status").textContent = status.expression_warp_ready
      ? "MediaPipe + OpenCV · CPU · ready"
      : "MediaPipe + OpenCV · install optional models";
  })
  .catch((error) => console.warn(error.message));
