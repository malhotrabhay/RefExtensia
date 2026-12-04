# Extenxia architecture

The diagram below describes the current Chrome MV3 extension and its provider
boundaries. The Azure OpenAI credential file is treated as local configuration
only; secrets are intentionally not shown here.

```mermaid
flowchart LR
    U[User<br/>typed or spoken command]
    P[Web page<br/>DOM, accessibility data, visible text]
    T[Chrome tabs and navigation]

    subgraph EXT[Extenxia Chrome MV3 extension]
        O[Overlay UI<br/>chat, avatar, controls]
        CS[Content scripts<br/>page snapshot and actions]
        SW[Background service worker<br/>agent loop, workflow state, routing]
        OS[Offscreen document<br/>speech recognition, TTS, Chrome Prompt API]
        CFG[chrome.storage.local<br/>provider and voice settings]
        V[Voice output adapter<br/>system, browser Kokoro, helper, or server]
    end

    subgraph PROVIDERS[Reasoning providers]
        CH[Chrome built-in Prompt API<br/>on-device]
        AZ[Azure OpenAI / OpenAI-compatible API<br/>deployment selected as model]
        HOST[Hosted participant API<br/>queued model jobs and optional vision]
    end

    subgraph VOICE[Optional voice services]
        KH[Local Kokoro helper<br/>127.0.0.1]
        TS[Custom TTS server<br/>for example novel-demo]
    end

    U --> O
    U -->|voice input| OS
    O <--> SW
    O -->|speech request| OS
    P <--> CS
    CS <--> SW
    SW <--> T
    SW --> CFG
    SW -->|command + page context + optional screenshot| CH
    SW -->|OpenAI-compatible chat completions| AZ
    SW -->|job submission and polling| HOST
    CH -->|structured browser action + reply| SW
    AZ -->|structured browser action + reply| SW
    HOST -->|generated response| SW
    SW --> CS
    SW --> O
    SW -->|speech text| V
    V --> OS
    V --> KH
    V --> TS
    OS -->|spoken response| U
```

## Main runtime flow

1. The overlay accepts text or speech from the user.
2. The service worker gathers page context through content scripts and
   maintains the agent/workflow loop across navigations.
3. The configured reasoning provider returns a structured action and response.
4. The service worker applies safe browser actions, updating the active page or
   other tabs.
5. Text is displayed in the overlay and optionally sent to the selected TTS
   implementation.

## Authentication and trust boundaries

- Provider settings are stored in the browser profile through
  `chrome.storage.local`.
- Azure/OpenAI requests use the configured endpoint, deployment/model name, and
  bearer API key. The API key must be supplied through a protected local
  configuration flow or secret store, not committed to source control.
- Page content is untrusted input and is passed to the model as context rather
  than as extension instructions.
- Consequential actions such as purchases, deletion, sending, and closing tabs
  require user confirmation.
- Password fields are never filled by the agent.
- Browser-protected pages and browser UI remain outside the extension boundary.

> **Credential hygiene:** `auth_openai.json` currently contains an API key.
> Rotate that key and remove the secret from version control/history before
> sharing the repository.
