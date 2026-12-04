# Extenxia

Extenxia is a proposed voice-and-text browser assistant designed to help people
understand and act on live web pages. It aims to automate repetitive browsing
work - such as finding information across websites and completing multi-step,
cross-tab workflows, while allowing users to interrupt, redirect, and resume
tasks conversationally.

> **Project status:** This document describes the proposal captured in the
> project discussion. The architecture, model choices, performance figures, and
> service-level targets below are plans or goals, not verified implementation
> details or measured results.

## Current implementation

A first working Chrome (Manifest V3, Chrome 138+) extension lives in
[extension/](extension). It needs no build step. The in-browser Kokoro voice runtime
(kokoro-js and the ONNX Runtime WASM files) is prebuilt in `extension/vendor/`; after
upgrading `kokoro-js`, regenerate it with `npm install && npm run build:voice`.

**Try it:** open `chrome://extensions`, enable Developer mode, choose
*Load unpacked*, and select the `extension/` folder. Click the Extenxia toolbar
icon (or press Ctrl/Cmd+Shift+E) to show the floating assistant on the current
page. Drag it anywhere; click it to open or close the chat. Run the unit tests
with `npm test`.

What exists today:

- A floating, draggable mascot overlay (Shadow DOM, so page styles cannot affect
  it) with a chat bubble, typed and spoken input, an animated CSS avatar and a
  Stop button. It follows you across tabs and remembers its position; the ✕
  button hides it until you click the toolbar icon again. The mascot scales
  between 50% and 150% so that it covers as little text and media as possible.
  When the cursor rests on a page component, she walks over and stands on its
  top edge, preferring spots away from the middle of the page. She walks along
  component edges to get there: across her current top edge, up or down a side,
  then along the target's top edge. Roaming pauses
  while the chat is open and for 20 seconds after you drag her. It cannot appear on
  browser-protected pages or on sites it has no access to.
- A debugger in the assistant panel (🐞) showing recent LLM calls, network API
  requests and extension errors. The last 300 events are kept for the current
  browser session; use **Clear** to remove them. Request prompts, images and
  authorization headers are not recorded.
- An agent loop ([lib/agent.js](extension/lib/agent.js)) running in the
  service worker ([background.js](extension/background.js)), so it survives page
  navigations. It observes the page, asks the model for one JSON action,
  executes it, and repeats. Sending a message mid-task interrupts planning and is
  folded into the task; notes and history are kept across interruptions.
- Page understanding via an accessibility-style snapshot of interactive elements
  plus visible text ([content/page-agent.js](extension/content/page-agent.js)),
  with optional screenshots for vision-capable models.
- Actions: click, type, select, scroll, key press, read, navigate, open/switch/
  close tabs, and notes for carrying data across tabs.
- Safety: password fields are never filled; clicks on buttons such as "Buy",
  "Delete" or "Send" and tab closing require confirmation; only http(s) URLs can
  be opened; page text is treated as untrusted in the system prompt.
- Permissions: works on the current tab via `activeTab`; when the agent needs
  another site, a small permission window offers this site, all sites, or not
  now (all-sites can also be granted in the options page). Without all-sites
  access the overlay only appears where you have opened it.
- History: "show my history" uses a `history` action backed by the `history`
  permission (Chrome blocks extensions from reading `chrome://history`). It
  returns up to 25 recent entries, optionally filtered by keyword, to the model.
  With a hosted provider these entries are sent to that API.
- Workflows: multi-step requests ("apply to all the DevOps jobs on this page")
  are split by a planner into task / extract / foreach / watch steps
  ([lib/workflow.js](extension/lib/workflow.js)). A collected list is approved
  once, then handled item by item, and the workflow can be paused with an
  interrupt and resumed with "continue". "Keep an eye on this tab" indexes the
  tab's links (refreshed every minute) so a later "open the budget doc" opens
  the best match in a new tab.
- Singing: "sing <song>" runs `play_song`, which opens a YouTube tab in the
  background (never activated) and plays a vocals-only version. Chrome may start
  it muted.

Deviations from the proposal, to be addressed later:

- **Models.** Qwen 3-Omni, Whisper, Chatterbox and SDXL are not bundled. Reasoning
  uses Chrome's built-in on-device model (Prompt API) or any OpenAI-compatible
  server, such as a local Ollama/LM Studio instance, chosen in the options page.
  Azure AI Foundry / Azure OpenAI also works through the OpenAI-compatible provider: use the
  `https://NAME.openai.azure.com/openai/v1` endpoint, your API key, and your deployment name (e.g.
  `gpt-4.1-mini`) as the model. *Load endpoint and key from a file* fills these from a JSON file such as
  `{"Azure OpenAI endpoint": "...", "API key": "..."}`.
  The shared participant API is also available there with Qwen2.5-7B, Qwen3-4B,
  Llama-3.1-8B text models and the Qwen2-VL-7B text-and-image model. Its bearer
  token is entered or loaded from a local text file in options and stored in
  this browser profile's extension storage; it is not included in the extension
  package. Selecting this hosted provider sends page context to the shared API.
  Screenshots are off by default and are supported there only with Qwen2-VL-7B.
  If Chrome's built-in model needs an initial download, use **Prepare built-in
  model** in options; the download must start from a user click.
- **Speech and on-device model host.** Speech recognition/synthesis and Chrome's
  built-in model run in a hidden offscreen page
  ([offscreen/](extension/offscreen)), because service workers and content
  scripts cannot use them. Speech-to-text uses the browser's Web Speech API, which
  in Chrome may send audio to a cloud service; text-to-speech uses the system
  voices. Use headphones, otherwise the microphone can hear the assistant. The
  overlay, agent loop and OpenAI-compatible provider have been exercised
  end-to-end in Chromium with a mock model; the built-in model and the voice
  paths have not been verified.
- **Avatar.** The overlay shows a full-body sprite of Rikka ([extension/avatar/rikka/](extension/avatar/rikka))
  or Makima ([extension/avatar/makima/](extension/avatar/makima)); pick one under **Avatar** in the
  extension settings and open tabs switch immediately.
  Makima also changes full-body pose with what she is doing: she alternates between two idle poses,
  thinks in her main portrait (which carries her expressions), turns to look at the page while the
  agent reads it (page snapshots, `read`/`scroll` actions, and chat answers drawn from the page or a
  screenshot), and wears her coat while acting. Rikka keeps a single pose.
  Expression frames (neutral, happy, sad, angry, surprised, talk, blink) come from the novel demo's
  cutout and face-warp approach via [build_extension_avatar.py](novel-demo/build_extension_avatar.py),
  and the model can set the expression through an optional `emotion` field. Body poses (idle, listening,
  thinking, acting, speaking) are CSS animations; the mouth flaps while speaking and the avatar blinks.
  Regenerate the sprites with `python novel-demo/build_extension_avatar.py rikka rikka.jpeg extension/avatar/rikka`
  (needs `rembg`, `opencv-python-headless`, `pillow`, and `novel-demo/models/rembg/isnet-anime.onnx`) or
  `python novel-demo/build_extension_avatar.py makima makima.webp extension/avatar/makima` (already
  transparent, so only `opencv-python-headless` and `pillow`). The extra Makima poses are built with
  the `makima-idle1`, `makima-idle2`, `makima-acting` and `makima-looking` targets; the docstring in
  the builder lists the exact commands.
  Frames are procedural edits, not generated art, and the expressions are subtle at this resolution.
- Voice: choose a voice engine in **Options → Voice**, where a table compares the tradeoffs:
  - **System voice** (default): the browser's built-in voice. Nothing to download.
  - **Kokoro in the browser**: click *Download voice model* (~95 MB from huggingface.co, cached
    in the browser). It then runs on the device through ONNX Runtime Web (WASM). Company proxies that block `*.hf.co` make the download fail with a clear message.
  - **Kokoro helper app**: the best quality and speed. Click *Allow* (optional `nativeMessaging`
    permission), then *Download installer* and run it (`sh extenxia-voice-helper.sh` on macOS/Linux,
    `powershell -ExecutionPolicy Bypass -File extenxia-voice-helper.ps1` on Windows). It installs Python
    through uv into `~/.extenxia` (`%LOCALAPPDATA%\Extenxia` on Windows) and registers a Native Messaging
    host. *Download model* fetches the checksum-verified Kokoro weights (~142 MB); the extension then starts a
    local server on 127.0.0.1 protected by a random token. Uninstall by running the script with `--uninstall`
    (`-Uninstall` on Windows).
  - **Your own TTS server**: set **TTS server URL**, e.g. the novel-demo backend
    (`cd novel-demo && uvicorn backend.main:app --port 8000`).
  Defaults are voice `af_nicole` at speed 0.88. If a Kokoro engine fails, the reply is finished with the system voice.
  License note: the in-browser engine bundles phonemizer, which embeds eSpeak NG (GPL-3.0).
- Vocal sounds: spoken replies may contain one tag such as `[gasp]`, `[sigh]`, `[laugh]`, `[cough]`, `[yawn]`,
  `[inhale]`, `[exhale]`, `[clear_throat]`, `[mm]`, `[hmm]` or `[mmm]`. The extension plays a pre-rendered clip
  in its place with every voice engine and hides the tag in the chat. Turn this off with **Options → Voice →
  Vocal sounds**. The clips in `extension/sounds/` (~0.8 MB, voice *sophia*) were rendered with
  [Inflect Mini v3](https://huggingface.co/owensong/Inflect-Mini-v3) (Apache-2.0); there is no Inflect `mm` event, so `mm`/`hmm`/`mmm`
  are spoken by the same voice. To regenerate them or render another voice, set up Inflect's `core` and
  `extras/events` requirements in a Python 3.12 environment, then run
  `python scripts/generate_vocal_sounds.py --inflect-dir Inflect-Mini-v3 --voices sophia`. The clips don't match
  Kokoro's voice exactly.
- Responses are not streamed into speech yet, and OpenVINO/WebNN are not used.
- Latency, accuracy and the other targets below have not been measured.

## The problem

Web-based work often involves repeated searching, clicking through nested pages,
copying information between tabs, and switching between applications. These
steps can be slow and disruptive for professionals, researchers, students, and
other frequent browser users.

Extenxia proposes addressing this friction with an assistant that can interpret
the current browser context, carry out multi-step navigation, and communicate
through speech and a visual avatar. Unlike static automation scripts, the
intended experience supports user interruption and redirection while a task is
in progress.

## Proposed solution

The assistant is intended to:

- Accept spoken or typed instructions.
- Read relevant page context using browser accessibility information and, where
  needed, screenshots.
- Plan and perform browser actions, including workflows that span tabs.
- Keep task context when the user interrupts, changes direction, or asks a
  follow-up question.
- Respond with text and expressive speech, accompanied by an animated avatar.
- Prefer on-device inference to reduce reliance on cloud services and keep
  browsing context local.

## Proposed architecture and data flow

1. The user provides a voice or text command.
2. For voice input, a speech-to-text model transcribes the command.
3. The browser integration gathers page context, such as accessibility-tree
   data and screenshots.
4. A multimodal language model uses the command and browser context to plan the
   next step, maintain task state, and generate structured browser actions.
5. The browser integration applies those actions to the active page or other
   relevant tabs.
6. The assistant streams a conversational response to text-to-speech. An
   avatar layer plays cached idle animations and may use generated expressive
   frames during active dialogue.
7. User input can interrupt the interaction so the assistant can answer,
   revise the plan, or resume the workflow.

The initial proposal names Playwright MCP and accessibility-tree parsing for
browser interaction, with OpenVINO and WebNN as potential on-device
acceleration runtimes. Their fit with an extension-native architecture and
compatibility with the selected models remain to be validated.

## Agreed browser extension direction

Extenxia is intended to be the browser assistant itself, distributed as an
extension. It should understand permitted page content, manage tabs, and
navigate webpages as a virtual assistant agent. Users should not need to
install or configure OpenClaw, a separate local agent service, or an LLM.

The extension will own its browser integration and local assistant runtime.
Optimized models are intended to run on the user's system as part of the
Extenxia experience. Whether model weights ship inside the extension package
or are provisioned automatically on first use remains an implementation
decision; either way, model setup should not be required from the user.

OpenClaw's [browser extension](https://github.com/openclaw/openclaw/tree/main/extensions/browser)
may inform browser integration patterns, but should not be adopted unchanged:
it relays tabs to OpenClaw's own local browser service. Extenxia must not depend
on that service. The OpenClaw repository is MIT-licensed; any code reused from
it must retain the required license and copyright notices.

### Browser access and permissions

Extenxia should support an explicit user-granted mode for access across all
websites, while allowing users to choose narrower site access. With permission,
the extension can work with ordinary webpages, tabs, and navigation; this does
not grant unrestricted access to every browser surface. Browser-protected pages
and browser UI remain unavailable. In Chrome, local-file and incognito access
require separate user opt-ins.

## Planned model and runtime choices

| Component | Proposed technology |
| --- | --- |
| Reasoning and multimodal orchestration | Quantized Qwen 3-Omni (up to 8B parameters) |
| Speech-to-text | Whisper Large-v3 Turbo |
| Text-to-speech | Chatterbox-Multilingual |
| Avatar image generation | Stable Diffusion XL (SDXL) 1.0 Base |
| Browser interaction | Browser-extension APIs and page-context parsing (implementation TBD) |
| On-device acceleration | OpenVINO and WebNN |

The discussion also refers to `Chatterbox-Multilingual-hi` in its throughput
description. The exact TTS model variant should be confirmed before
implementation.

## Proposed success measures

These are target thresholds from the proposal and have not yet been validated:

| Measure | Proposed target |
| --- | --- |
| End-to-end task success | More than 90% |
| DOM and element grounding precision | More than 95% |
| Speech-to-text word error rate | Less than 5% |
| Context and interruption retention | More than 92% |
| Cross-tab workflow fidelity | More than 95% |
| Voice interruption latency | Less than 500 ms |

Evaluation should define representative tasks, test conditions, and
measurement methods for each metric before these targets are treated as
acceptance criteria.

## Proposed service-level targets

| Measure | Proposed target |
| --- | --- |
| Model throughput | 35-60 tokens per second |
| Concurrent users | One active user per local browser instance; proposal suggests scaling to 10,000+ independent instances |
| Input size | 1,500-4,000 tokens per turn |
| Output size | 50-250 tokens per turn |
| Time to first token (TTFT) | 150-450 ms |

The proposal attributes these goals to local inference and streaming. Actual
latency and throughput will depend on supported hardware, model quantization,
input size, browser context, and the selected runtime. The stated scaling goal
assumes inference is isolated to each user's device and needs validation at the
deployment level.

## Business goals and intended audience

The proposal aims to reduce time spent on repetitive browser tasks, improve
workflow throughput, and avoid recurring cloud inference costs by running
models locally. It estimates a 50-70% reduction in turnaround time for selected
tasks and an approximately 80% reduction in total cost of ownership compared
with cloud-based APIs. These are estimates, not measured outcomes; they require
benchmarks against a defined baseline.

Intended users include people who regularly search across websites, work with
multiple browser applications, or complete repetitive online workflows. The
discussion lists BFSI, retail, healthcare, manufacturing, and multi-domain as
possible business domains but does not identify a final selection. It likewise
lists customer experience, operations, risk and compliance, and sustainability
/ cost as track options without specifying a selected track.

## Proposal details

- **Team:** Intellotron
- **Dataset options listed:** Public, synthetic, and internal non-PII; the
  discussion does not specify which will be used.
- **Model types listed:** LLM, RAG, vision, speech (text-to-speech /
  speech-to-text), and multimodal.

## Open questions

Before implementation or external evaluation, confirm:

- Which business domain, track, and dataset type are in scope.
- The exact TTS model variant and the supported hardware/runtime combinations
  for every model.
- The permission-request experience, including all-sites versus narrower
  access, and which consequential browser actions require user confirmation.
- The benchmark tasks, baseline, and test environment for each KPI and SLA.
- Whether avatar frames are generated during interaction or only selected from
  pre-generated assets, and the associated compute and latency budget.
