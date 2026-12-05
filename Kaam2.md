# Extenxia - short version of TEF.md

A condensed version of [TEF.md](TEF.md). Every finding and every recommendation is here; what has been left behind is the pasteable code and the step-by-step explanation written for a newcomer. Each item keeps its original label (Step 1-15, A1-A9, B1-B5, C1-C3, D1-D3, E, 2.1-2.10), so this reads as an index into the long file rather than a replacement for it.

**Context.** The target is a hackathon or internal submission judged in the next few weeks against the KPIs in the README, so every item carries an effort estimate and says which claim it moves. Approach 1 fixes the current design from the inside; Approach 2 is free to change the design, with one fixed constraint - it stays a Chrome extension.

**Trust note.** The review covered `agent.js`, `protocol.js`, `workflow.js`, `skills.js`, `llm.js`, `router.js`, `browser.js`, `page-agent.js`, `overlay.js`, `background.js`, `offscreen/host.js`, `speech.js`, `manifest.json`, the test file, the native helper, the README and `arch-diagram.md`. Every claim about that code was verified by reading it. Nothing was run: Node is not installed in the environment where this was written, so the test suite was not executed and the Whisper code has not been run in a real browser. Where an item is a judgement call rather than a fact about the code, it says so.

---

# Part 1 of TEF.md - Whisper listening inside the browser (Option 2)

**Goal.** Replace Chrome's Web Speech API with Whisper running inside the extension. The end user installs nothing: one button in options downloads the model, then it works offline and no audio leaves the machine.

**Developer prerequisites.** Node 20+, Chrome 138+, and network access to `huggingface.co` (check this first - a company proxy blocking it kills the whole approach, and the project already hit this with its voice model).

**Scope of the change.** Only the last box on the microphone path changes. `overlay.js` → `background.js` → `offscreen/host.js` is untouched; the host gains a second engine and delivers the transcript exactly as today. The agent, overlay and tab handling do not change.

## Files

- **Create:** `scripts/build-stt.mjs`, `extension/lib/browser-stt.js`, `extension/lib/mic-recorder.js`, `extension/lib/whisper-listener.js`, `extension/vendor/whisper/` (generated, committed, never hand-edited).
- **Edit:** `package.json`, `extension/lib/settings.js`, `extension/offscreen/host.js`, `extension/background.js`, `extension/options/index.html`, `extension/options/voice.js`, `extension/test/extension.test.mjs`, `README.md`.
- **No manifest change needed:** `huggingface.co` and `*.hf.co` are already in `optional_host_permissions`, and the offscreen document already has the `USER_MEDIA` reason.

## The fifteen steps

**Bundle the library** (extensions may not load code from a CDN, so it must ship inside the package; copy the pattern in `scripts/build-voice.mjs`).

- **Step 1.** Add `@huggingface/transformers` at **exactly 3.8.1** to `devDependencies` (same version the Kokoro voice uses, so both share one engine), add `build:stt` and a combined `build` script, then `npm install`.
- **Step 2.** Write `scripts/build-stt.mjs`: esbuild bundles only `{ pipeline, env }` to `extension/vendor/whisper/whisper.js` with `platform: 'browser'`, `target: 'chrome138'`, then copies `ort-wasm-simd-threaded.jsep.{mjs,wasm}` and the licences.
- **Step 3.** `npm run build:stt`. Expect a few-megabyte `whisper.js` plus the two WASM files. "Is not installed" means you skipped `npm install`; esbuild complaining about `fs` or `sharp` means you dropped `platform: 'browser'`.

**The engine.**

- **Step 4.** `extension/lib/browser-stt.js`, the twin of `browser-tts.js`. Owns: model list (`tiny` / `base` / `small`, default `base`, all `onnx-community/whisper-*`), download with progress, `isSttModelDownloaded` via Cache Storage `transformers-cache` (shared with the Kokoro voice), idle unload after 10 minutes, `transcribeInBrowser` (30 s chunking, and it deliberately never auto-downloads, so a first command cannot surprise the user with a 90 MB transfer), `removeSttModel`, `whisperLanguage` (`en-US` -> `en`), and `cleanTranscript` which strips `[BLANK_AUDIO]`-style tags and known silence hallucinations ("Thanks for watching", "you", "bye"). Two details worth keeping: the download ends by transcribing one second of silence to prove the model actually runs on this device, and any failure deletes the partial files and maps proxy-mangled downloads to a readable "allow huggingface.co" message.
- **Step 5.** `extension/lib/mic-recorder.js`. `getUserMedia` with echo cancellation, `MediaRecorder` (Opus), an `AnalyserNode` RMS loop at 10 Hz for end-of-speech detection, and `decodeTo16k` which uses `decodeAudioData` + `OfflineAudioContext` to produce mono 16 kHz `Float32Array`, the only format Whisper accepts. Tunables: `SILENCE_RMS 0.012`, `SILENCE_MS 1200`, `MIN_SPEECH_MS 300`, `MAX_UTTERANCE_MS 30000`, `NO_SPEECH_MS 8000`.
- **Step 6.** `extension/lib/whisper-listener.js`. Record + transcribe + repeat, with callbacks deliberately shaped like `Voice.startListening` so the two engines are interchangeable. The finished behaviour: click the microphone once and it records, notices when you stop talking, transcribes, sends the text, and listens again; click it again to stop.

**Wiring.**

- **Step 7.** Two settings in `DEFAULTS`: `sttEngine: 'browser' | 'chrome'` and `sttModel: 'tiny' | 'base' | 'small'`, plus one guard in `normalizeSettings`. The options page picks up any key in `DEFAULTS` automatically if an input shares its id.
- **Step 8.** `offscreen/host.js`: import the engine, add `getWhisper()`, and a `startMic()` that uses Whisper only when the model is downloaded and otherwise emits `stt-fallback` and uses Chrome's recogniser. Two guards matter: `canRecord` blocks recording while she is speaking **and** for a moment after (`voice.spokenUntil`), and `isEcho` drops any transcript that is her own reply.
- **Step 9.** `background.js`: pass `stt` and `sttModel` on `mic-start`; handle `stt-status` (shown as a `note`, which the overlay already renders) and `stt-fallback`.
- **Step 10.** Options: a "Listening (speech to text)" fieldset with engine select, model select, Download/Remove buttons, progress bar and status line; the handlers in `voice.js` reuse the existing `setStatus`, `busy` and `progressTracker` helpers and request `MODEL_HOSTS` permission before downloading.

**Test.**

- **Step 11.** Unit tests for `whisperLanguage` and `cleanTranscript`; `npm test`.
- **Step 12.** Load unpacked, open options, download **Base**, save, then Ctrl/Cmd+Shift+E, microphone, say "scroll down", wait a second.
- **Step 13.** Quality gates: under 2 s from silence to text is good and over 4 s feels broken; the first command after 10 idle minutes is slow by design (model unloaded); say ten real commands and count errors; confirm she does not transcribe herself with speakers on; test the download on the office network, not only at home.

**Finish.** **Step 14** rewrite the README "Deviations" line to describe the two engines and the new build step, and update the "Current implementation" line so it mentions `npm run build` for both bundles rather than only the voice. **Step 15** commit, including the generated `extension/vendor/whisper/`.

## Three things that are easy to get wrong

- `env.backends.onnx.wasm.wasmPaths`, not `env.wasmPaths`. `kokoro-js` exports its own `env` shim whose `wasmPaths` setter forwards to the long path, which is why `browser-tts.js` can use the short form. Your bundle re-exports the real transformers `env`, which has no such shim.
- **Setting the path is mandatory, not an optimisation.** Unset, ONNX Runtime fetches its WASM from `cdn.jsdelivr.net`, which Manifest V3 forbids, and Whisper fails with a confusing error.
- **Threads are off by default.** `numThreads = 1` because multi-threaded WASM needs `SharedArrayBuffer`, which needs cross-origin isolation. You can opt in by adding `cross_origin_embedder_policy: { value: 'require-corp' }` and `cross_origin_opener_policy: { value: 'same-origin' }` to the manifest for a 2-4x speed-up, but it applies to every extension page; do it only after the single-thread version works, and retest options and the voice download.

Also: the guide uses `q8` for encoder and decoder. Whisper's encoder suffers most from quantisation, so if accuracy disappoints try `{ encoder_model: 'fp32', decoder_model_merged: 'q8' }` - noticeably better, roughly double the download.

## Trade-offs you are accepting

No live words while you speak (only "Transcribing..."); no voice barge-in, because the microphone pauses while she talks - use Stop; a first-use download of roughly 45 MB (Tiny), 90 MB (Base), 250 MB (Small); speed depends on the CPU, since WebGPU is not used.

## Troubleshooting, in one line each

"Not bundled" = you skipped `npm run build:stt`. Download stalls or shows a proxy message = `huggingface.co` / `*.hf.co` blocked. "Not downloaded" = engine set to Whisper but the download never finished. Microphone does nothing = read the service worker and `offscreen/host.html` consoles. No permission prompt = use `permissions/mic.html`. She transcribes herself = use headphones or turn off spoken replies. Cuts you off = raise `SILENCE_MS` to ~1800. Never stops = raise `SILENCE_RMS` to ~0.02.

---

# Part 2 of TEF.md - Analysis of the project

## What it is today

```mermaid
flowchart TB
    subgraph page [Each web page]
        Overlay["overlay.js<br/>avatar, chat, mic"]
        PageAgent["page-agent.js<br/>snapshot + act"]
    end
    subgraph sw [Service worker]
        BG["background.js<br/>state, ports"]
        Agent["agent.js<br/>observe, decide, act"]
        Rest["workflow.js, skills.js<br/>llm.js, router.js"]
    end
    Offscreen["offscreen/host.js<br/>speech + Chrome built-in model"]
    Overlay <--> BG
    BG --> Agent
    Agent --> Rest
    Agent --> PageAgent
    BG <--> Offscreen
```

The brain is `agent.js`'s `#run` loop (line 813): snapshot the page, ask the model for one JSON action, execute, repeat up to `maxSteps` (25). The service worker holds the state, the content scripts do the seeing and the clicking, the offscreen document does speech and hosts Chrome's built-in model.

**Genuinely good, keep it:** the brain in the service worker, so tasks survive navigation; `protocol.js` being pure with 54 test cases defined (count of what exists - they were not run here); and the hard-won details - `#keyboardFallback`, `#alreadyDone`, `#recoverFromUnexpectedNavigation`, and `pressElement`'s full pointer sequence instead of a bare `click()`. The debug panel already times every model call, which is a real demo asset.

---

# Approach 1 (Current)

Fixes inside the present design. No rewrite, no new language.

## A. Correctness

- **A1. Memory and notes can push the page out of the prompt.** `buildPrompt` (`protocol.js` 330-340) prints every memory and note with no cap: 50 memories x 500 chars is ~27,000 characters, plus ~10,000 of notes, while only the snapshot is budgeted at 6,000. A week-old profile squeezes the page out and the agent clicks blind. Budget memory and notes (~1,500 / ~1,000 chars, 400 / 300 compact), select by word overlap with the user's message, and append "+N more". **2 hours. High.**
- **A2. Element ids go stale.** `snapshot()` numbers elements 1..150 by position into a module-level array (`page-agent.js` 223) and `resolve(id)` returns `elements[id-1]`. The only guard is `isConnected`, which React and Angular happily satisfy by reusing a node with new content, so the agent clicks the right position with the wrong meaning. Send the expected role+name signature with the action and re-check it in `resolve()` before acting; `lib/browser.js` can attach it from the snapshot it already holds, so the model never needs to know. This is the "95% grounding precision" headline claim. **Half a day. High.**
- **A3. The snapshot writes `data-agent-id` onto up to 150 of the user's page elements** (`page-agent.js` 223) and only clears them on the next snapshot, never at task end or when the user stops. Sites with attribute selectors or MutationObservers can misbehave. Nothing reads the attribute back - the lookup uses the array - so delete it or use a non-enumerable Symbol. **1 hour. Low risk.**
- **A4. "Do you like Gmail?" is treated as a command.** `classifyIntent` (`protocol.js` 412) calls `matchSkill` before deciding a message is chat, so any sentence containing a skill word plus a verb hijacks the browser. Delete the line; `#begin` (`agent.js` 137-143) already does the skill check where it belongs. **30 minutes. High.**
- **A5. Confirmation only reads the clicked button's name.** A "Continue" that completes a payment is not caught, `type {submit:true}` is never confirmed, and `navigate` / `open_tab` anywhere is never confirmed. Add two rules: leaving the task's starting registrable domain, and submitting on a checkout/payment/transfer/delete page. **2-3 hours. Safety, demos well.**
- **A6. A bad prompt is retried against every model, slowly.** `withFallback` retries on any non-abort error (`router.js` 60). Against the hosted API that is fifteen 429 retries at 8 s plus up to 8 minutes of polling, and if the real fault is an over-long prompt all three models in the route fail identically, so **one agent step can take well over twenty minutes.** Fall back only on 5xx, timeouts and model-specific failures; fail fast on 400-class errors that will repeat, and lower the polling deadline for interactive use. **2 hours. Removes the worst demo-day risk.**
- **A7. The agent can see and click its own interface.** Verified, not inferred. `collect()` recurses into any open shadow root, and the overlay's shadow root is `mode: 'open'` (`overlay.js` 28), so the snapshot walks into Extenxia's own panel. The proof is committed: [test1.html](test1.html) contains `<button id="send" ... data-agent-id="27">` and the mic and Settings buttons with ids. The model is routinely offered Send, Stop, Settings, the microphone and X as things to click, and pays for them in prompt space every turn. Some of the loops the dedupe logic defends against may be this. The fix is one line in `collect()` (`if (el.id === 'extenxia-overlay') continue;`), better still a property check so a rename cannot reintroduce it. Note the overlay already guards itself elsewhere - `probe()` goes pointer-transparent, `roamToPointer` checks `el === host` - the snapshot path just never got the same treatment. **30 minutes. The highest value-per-minute item here.**
- **A8. `agent.history` is never trimmed** (unlike `state.transcript`, capped at 200) and `persist()` reserialises the whole array after every message. `buildPrompt` only reads the last eight, so answers are unaffected; it is pure waste. Cap at 100. **15 minutes.**
- **A9. Smaller items.** `recordDebug` writes all 300 debug events to session storage per event - debounce it like `persist()`. `normalizeSettings` does not check the `baseUrl` scheme, so an `http://` endpoint would send the API key in clear text. `downscaleImage` caps screenshots at 512 px, too small to read page text, so the vision path can confirm layout but not content.

## B. Latency (README targets 150-450 ms TTFT and sub-500 ms interruption)

- **B1. The Chrome built-in model is rebuilt every step.** `chromeBuiltIn` calls `LanguageModel.create` with the ~2,500-character system prompt and destroys the session in a `finally`, every step of every task. Keep one session per task. **Half a day. The largest single TTFT win available without touching the architecture.**
- **B2. Nothing streams.** `generate()` resolves only on the complete JSON, then speech waits for the whole text. Set `stream: true` on the OpenAI-compatible provider, watch for the `say` field closing, and start speaking then; `splitForSpeech` already chunks by sentence. **1 day. Perceived latency, which is what a judge experiences.**
- **B3. Fixed sleeps everywhere.** `settle()` always adds 400 ms, `#openElement` 800 ms, the Azure skills 1,500-5,000 ms. Add `waitForQuiet(tabId, ms)` using a MutationObserver that resolves after 250 ms of stillness, with today's timeout as the ceiling; keep Azure's pacing as a configurable fallback because the portal genuinely needs it. **Half a day.**
- **B4. One model call per micro-action.** Type-then-Enter is two calls; a four-field form is eight. Add an optional `then` array to `DECISION_SCHEMA` for safe follow-ups (`type`, `press`, `wait`, `scroll`), rejecting anything consequential. **1 day.**
- **B5. Two full-document walks per step** (both in `page-agent.js`). `collect()` runs `querySelectorAll('*')` over the whole document hunting shadow roots, on top of the `querySelectorAll(INTERACTIVE)` query - tens of thousands of nodes on a long feed. `scroller()` is subtler than it looks: it returns early on any normally scrolling page, so most sites cost nothing - but when the document itself does not scroll, which is exactly how Gmail, Outlook and the Azure portal are built, it reads `scrollHeight` / `clientHeight` on every element and each read forces layout. The expensive case lands precisely on the apps the skills target. Cache the scroller per URL, re-detect on navigation or resize, and limit the shadow-root walk to the viewport. **3-4 hours.**

## C. Nothing is measured - the biggest gap for a judged submission

The README lists six accuracy KPIs and five service-level targets and says none have been measured. A judge will ask. It is cheaper than it sounds, because `extension.test.mjs` already has a `harness()` that runs the real `Agent` against a stubbed browser.

- **C1. An offline evaluation harness.** `eval/cases/*.json` (a recorded snapshot, a request, an expected action or outcome - record them with a one-line dump in `#observe` while using the extension normally), `eval/run.mjs` to replay them, output of task success, grounding accuracy, average steps, tokens and wall time per model. Twenty to thirty cases across three or four sites is enough to quote a real number, and it lets you compare Qwen 2.5-7B against Llama 3.1-8B against gpt-4.1-mini on your own tasks, which is exactly the evidence that wins a GenAI submission. **2-3 days. Highest impact overall.**
- **C2. Per-task metrics in the debug panel.** `recordDebug` already stores `durationMs`; aggregate per task and show steps, seconds, model, tokens. **Half a day, makes the demo self-evidencing.**
- **C3. A 20-command speech test.** Both engines, count word errors. The only way to defend "under 5% WER", and it justifies Part 1. **Half a day.**

## D. Code health (no KPI moved; decides how fast the team moves)

- **D1. No lint, no types, no CI.** No `.github/`, so `npm test` runs when someone remembers. The JSDoc is already good, so `tsc --noEmit --checkJs --allowJs` is nearly free. Add ESLint, Prettier and a GitHub Actions workflow. **Half a day. Insurance.**
- **D2. `agent.js` is 1203 lines with eleven jobs,** roughly 400 of them company-specific (`#runCostSkill`, `#azureList`, `#frames`, `#azureOpen`, `#runAzureOpen`, `#runFabricSkill`, `#resumeCapacity`, `#runApp`, `#routeToWatched`, `#scanWatchedTab`). Move them to a registry of `{ id, matches, run(ctx) }` modules; the core loop drops to ~600 readable lines. Mechanical and low risk, because the tests cover the loop rather than the skills. **1-2 days.**
- **D3. Split the 869-line test file** to mirror the modules. **Half a day.**

## E. Honesty of the submission

The README's model table promises Qwen 3-Omni, Whisper Large-v3 Turbo, Chatterbox and SDXL on OpenVINO and WebNN. None are in the code: reasoning is Chrome's built-in model, an OpenAI-compatible endpoint or the hosted participant API; speech recognition is the Web Speech API; the voice is Kokoro; the avatar frames are procedural image edits. The README's "Deviations" section is already honest, to the team's credit. Either **close one gap for real** (Part 1 converts the Whisper row into a fact with a measurable WER) or **restate the table** as planned versus implemented in the submission itself. Do not present the planned table as the architecture. Related: `manifest.json` line 14 hard-codes an AWS Lambda URL for the hosted API (fine for a hackathon, but say so), and line 10 requests `history` and `tabs` at install time, so Chrome shows "Read your browsing history" before the user has done anything - move both to `optional_permissions`. **Half a day.**

## Priority, roughly by value per hour

A7 (30 min) - A4 (30 min) - A1 (2 h) - A2 (half day) - B1 (half day) - **C1 (2-3 days, highest impact overall)** - A6 (2 h) - A5 (2-3 h) - B3 (half day) - B5 (3 h) - B2 (1 day) - D1 (half day) - A8 + A9 (1 h together) - A3 (1 h) - B4 (1 day) - D2 (1-2 days) - E (half day).

**Week 1 - make it right and measurable.** A7, A4, A1, A3, A8, A9 on day one (under a day together, several are one-liners). Then A2 and A6. Then C1 and record a baseline before changing anything else. Finish with D1 so the baseline cannot silently regress, and B1 if there is room. **Do A7 before the baseline, not after** - otherwise the baseline measures a bug and your reported improvement is mostly that one line.

**Week 2 - make it fast and safe.** B3 and B5 for wall-clock, B2 for perceived speed, A5 for safety, C2 so the demo shows its own numbers. Re-run the harness and quote before-and-after. Keep two days clear for the demo script and write-up.

---

# Approach 2 (Current 2.0)

Free to change anything except that it stays a Chrome extension.

**The core problem.** The agent asks a small model to do the thing it is worst at repeatedly: pick one integer out of 150, twenty-five times in a row. One wrong pick derails the task and each pick costs a round trip. Every other weakness follows - latency from the call count, unreliability from compounding error, cost from re-sending the page, and no learning because nothing persists. The cure is already in the codebase: the Azure and Gmail skills work because a human wrote the procedure down once. Approach 2 generalises that from a hard-coded list to something the model writes and the system remembers.

- **2.1 Plan and verify instead of step and guess.** Three phases: the model writes a 3-8 step procedure, a deterministic runner executes and verifies it, and the model is called again only when a check fails. Each step is semantic and carries its own success condition, e.g. `{ action: 'click', target: { role: 'button', name: 'Easy Apply' }, expect: { textAppears: 'Contact info' }, onFail: 'ask' }`. Targets resolve against the live page at act time, so there is no stale-id problem, and silent failures are caught immediately rather than three steps later. Eight to twelve model calls become one or two. Practical because `ACTIONS`, the executor and the skills pattern all exist; only the schema, resolver and verifier are new.
- **2.2 Remember the procedure per site.** Store a successful procedure in `chrome.storage.local` keyed by origin plus normalised intent; replay it with no model call, falling back the moment a check fails. This is the honest version of the README's "adapts to UI changes" claim and the best thing to show a judge: the first run takes twelve seconds and thinks out loud, the second takes two and calls no model. Give the user a page listing and deleting learned procedures, which turns a black box into something they trust.
- **2.3 Semantic element addressing.** Drop positional integers for role + accessible name + nearest landmark, resolved at act time, reporting ambiguity ("three buttons named Apply") instead of guessing. Removes a whole failure class, survives layout changes, shrinks the prompt.
- **2.4 Real tool calling where supported.** `extractJson`, `normalizeAction`, `TYPE_ALIASES`, numeric coercion and the three-attempt correction loop are ~100 lines that exist only to repair malformed output. Use native `tools` for OpenAI and Azure and keep the JSON path as a fallback for Chrome's built-in model and the hosted API.
- **2.5 A real trust boundary around page content.** Today the defence is one sentence in the system prompt while page text sits in the same prompt as the user's words, and the agent can navigate, type, open tabs and read history. Four changes, in value order: put page content in its own fenced message; scope each task to a set of origins and actions derived from the user's request, so a LinkedIn task cannot quietly become a bank task; quarantine pages whose text contains assistant-directed imperatives to read-only; and never use `history` or `memorize` unless the user's own message asked. This is a differentiator, not hygiene - it is increasingly the first question a technical judge asks.
- **2.6 Full-duplex voice.** The three stages run strictly in sequence and none stream, so the sub-500 ms interruption target is unreachable by shape alone, regardless of model speed. The 2.0 shape is continuous Whisper with VAD (Part 1), tokens streamed sentence by sentence into speech, and user speech cancelling playback within ~200 ms. `cancelSpeech` and the echo filter are already most of the barge-in logic.
- **2.7 Retrieve memories, do not inject them all.** Select three or four per request by a BM25-style keyword score, which needs no embedding model and runs in under a millisecond. This is the proper fix for A1 and it scales past fifty entries.
- **2.8 An honest provider strategy.** The hosted API submits a job, polls every 8 s with an 8-minute deadline, allows one outstanding job per token, and the client asks for 128 new tokens and trims to 5,000 characters because the worker fails above ~2,000 tokens of input (comment at `llm.js` 220). That is a batch service; it cannot drive an interactive agent, and the priority queue in `router.js` is a workaround for the mismatch, not a feature. Use it as one of several models in the C1 harness - exactly the comparison the submission wants - and demo on a fast streaming endpoint with Chrome's built-in model as the offline option. Say so openly rather than implying every call is local.
- **2.9 Structure.** `packages/core` (agent, procedure schema, resolver, protocol - no Chrome APIs, testable under Node), `extension/*` as the MV3 shell, `eval/*` for the harness. The boundary already exists informally, since `Agent` takes `browser`, `ui`, `llm` and `settings` as arguments; the file layout just does not reflect it. esbuild to `extension/dist`, JSDoc and `checkJs` before TypeScript.
- **2.10 Cut the demo's scope.** Two recommendations that are hard to hear. **Make the roaming avatar opt-in and default off:** it adds a capture-phase `pointermove` listener and a 1 s interval to every page, and each cursor pause runs `bestPerch` over up to four sides, each calling `fitScale` across about six scales, each calling `coverage` with fifteen `elementFromPoint` / `caretPositionFromPoint` hit tests. Early exits keep the typical case lower, but the worst case is a few hundred hit tests per pause. Keep the avatar and the perch, make the roaming a setting - on a judge's laptop with thirty tabs this is what makes the product feel slow. **Drop `play_song` and the LinkedIn "like" machinery from the judged build:** real surface area in `browser.js` and `page-agent.js`, and automatically interacting with a social network during a demo is a risk. Put them behind a flag.

**What stays** (2.0 is not a rewrite): the service worker as the brain; the content-script snapshot and executor including `pressElement`, the keyboard fallback and `iconName`'s heuristics, which encode a lot of hard experience; the overlay, chat, confirmation cards and debug panel; the permission flow, password-field refusal and consequential-action confirmation; `protocol.js`'s formatting helpers and the whole test suite.

**Migration without stopping.** Put the procedure runner behind a setting. `#begin` tries it first and falls through to today's loop if the model cannot produce a usable procedure or one fails twice. With C1 in place you can measure both on the same cases and switch the default only when the numbers say so - the safest way to attempt a structural change against a deadline.

**What not to attempt before the deadline:** a full TypeScript migration (do `checkJs`); splitting into packages (do D2 and stop); rewriting the avatar system or generating frames with a diffusion model; native tool calling across every provider (Azure only, if at all); WebGPU or WebNN acceleration, which is interesting and a reliable way to lose a week.

---

## The one-sentence version

Approach 1: the loop is sound, so stop showing the model your own buttons, cap the prompt, verify the elements, stop sleeping, and above all measure what you are claiming. Approach 2: stop asking the model to pick a number 25 times - have it write a short verified procedure once and remember it per site. The second is the better system, the first is what gets the submission finished, and C1 is what tells you whether either worked.

**If you only have one afternoon:** A7, A4, A1, A8. About three hours, all small contained changes to code that is already tested.
