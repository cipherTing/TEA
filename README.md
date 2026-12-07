<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/banner-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/banner-light.svg" />
    <img src="docs/assets/banner-light.svg" alt="TEA — Test Engineer Anything" width="100%" />
  </picture>
</p>

<p align="center">
  <strong>Fast, agent-native mobile automation and testing engine over MCP.</strong><br />
  Write one TypeScript cell in <code>tea_run_code</code> instead of burning one LLM round-trip per tap.
</p>

<p align="center">
  <strong>English</strong> ·
  <a href="docs/zh-CN/README.md">简体中文</a> ·
  <a href="#why-tea-is-fast-the-tea_run_code-mechanism">How It Works</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#architecture">Architecture</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js >= 22" />
  <img src="https://img.shields.io/badge/MCP_SDK-v2-0EA5E9?style=flat-square" alt="MCP SDK v2" />
  <img src="https://img.shields.io/badge/Android-Ready-10B981?style=flat-square&logo=android&logoColor=white" alt="Android Ready" />
  <img src="https://img.shields.io/badge/iOS-In_Development-F59E0B?style=flat-square&logo=apple&logoColor=white" alt="iOS In Development" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-blue?style=flat-square" alt="License: Apache-2.0" /></a>
</p>

<br />

```text
  ● task: "verify checkout saves the shipping address"
  │
  ● agent writes one TS cell     openApp() → click() → waitTransient() → parseTree()
  │
  ● isolated REPL runs on device → clock-aligned timeline: + selective inspect(shot)
  │
  ✓ audited under runs/<id>/ (trace.jsonl, shots/, trees/, logs/)
```

**5 MCP tools, a persistent TypeScript REPL, and a headless native Helper. That's the whole engine.**

Works with **Claude Code, Cursor, Codex, Antigravity, VS Code, OpenCode** — or any MCP-compatible client.

---

## Why TEA is fast: the `tea_run_code` mechanism

Conventional mobile MCP servers expose dozens of single-action tools. Every tap, swipe, wait, or UI dump forces a full LLM round-trip and floods the context window with raw XML trees and full-resolution screenshots.

TEA replaces step-by-step tool churn with **`tea_run_code`** — a persistent, isolated TypeScript/JavaScript REPL directly coupled to the host device kernel:

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/run-code-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/run-code-light.svg" />
    <img src="docs/assets/run-code-light.svg" alt="Traditional Tool-per-Step MCP vs TEA tea_run_code Comparison" width="100%" />
  </picture>
</p>

| Dimension | Traditional tool-per-step MCP | TEA (`tea_run_code`) |
|---|---|---|
| **Multi-step latency** | 1 LLM round-trip per tap/wait/dump | Batched in 1 turn with device-side `timeoutMs` & event-driven `waitTransient()` |
| **UI tree token cost** | Full raw XML returned to model every turn | Compact tree archived to `runs/<id>/trees/`; filtered locally via `parseTree()` |
| **Screenshot token cost** | Raw pixels sent on every capture | `screenshot()` saves to disk & returns a handle; pixels inline **only** on `inspect(shot)` |
| **Failure & fallback behavior** | Silent fallbacks & blind retries mask bugs | Single-path honest primitives (`dispatched !== completed`), screen geometry guard |
| **Device overhead** | Heavy Appium / WebDriverAgent stacks | Headless pure-Framework Android Helper APK (zero AndroidX/Compose) over loopback HTTP |

### How one `tea_run_code` turn actually looks

<table>
<tr>
<td width="52%" valign="top">

**1. Agent sends one TypeScript cell**

```ts
await tea.openApp("com.example.shop");
await tea.click({ matchText: "Save", timeoutMs: 5000 });

// Event-driven Toast wait (zero UI-tree polling)
const toast = await tea.waitTransient({ matchText: "Saved" });

// Filter compact UI tree locally before returning to LLM
const snap = await tea.uiTree();
const badges = parseTree(snap)
  .filter(n => n.id?.includes("badge"))
  .map(n => n.text);

// Archive screenshot; pixels attach only via inspect()
const shot = await tea.screenshot();
inspect({ toast, badges }, shot);
```

</td>
<td width="48%" valign="top">

**2. TEA returns one clock-aligned `timeline:`**

```text
status: ok (2.4s)

timeline:
   +0.0s  >>> openApp("com.example.shop")  ok 0.5s
   +0.5s  >>> click(text="Save")           ok 0.2s
   +0.8s  toast                            "Saved"
   +0.8s  waitTransient                    matched toast "Saved"
   +0.9s  page_changed                     .Edit -> .Home
   +1.1s  uiTree                           runs/.../trees/0001-uitree.txt (64 lines)
   +1.7s  screenshot                       runs/.../shots/0001-screenshot.jpg (1080x2400)
   +1.8s  inspect                          { toast: { matched: true }, badges: ["3"] }
                                           [image 1: runs/.../shots/0001-screenshot.jpg]
```

*(Inline MCP `image` block is emitted right below the `inspect` line.)*

</td>
</tr>
</table>

Four design guarantees make `tea_run_code` safe and predictable in real QA loops:

- **Zero-secret persistent sandbox**: Scripts are validated and type-erased via the TypeScript Compiler API and run in a dedicated `node:vm` child process spawned with `env: {}` (no access to host secrets like `JEV_API_KEY`, `fs`, `process`, `eval`, or `new Function`). Top-level variables persist across turns (including same-name `const` re-declaration), and hard timeouts cleanly `SIGKILL` the worker.
- **Zero-waste image pipeline**: `tea.screenshot()` returns a frozen `ScreenshotHandle` tracked internally by a `WeakMap` and session-level `issuedShots` whitelist. Images are read from disk and inlined (deduplicated per turn) only when passed — directly or nested inside objects/arrays/`Map`/`Set` — to `inspect(...)`.
- **Clock-synced unified timeline**: At run end, host calls, `inspect`/`console.*` logs, and device events (`page_changed`, `window_changed`, `toast`, `notification`, `keyboard_shown`, `crash`, `anr`, `watchdog`) are aligned via calibrated `clockOffsetMs` and merged into one chronological `timeline:`.
- **Honest single-path primitives**: `inputText` never secretly touches the clipboard (`paste` is explicit); coordinate and visual clicks carry screen dimensions and abort with `screen_geometry_changed` if the screen rotates mid-tap; `uiTree` enforces a 1-second throttle against blind polling loops.

---

## Platform support

| Platform | Status | Device Layer | Details |
|---|---|---|---|
| **Android** | ![Ready](https://img.shields.io/badge/Ready-10B981?style=flat-square) | `apps/android-helper/` (API 26+) | Production-ready: headless pure-Framework APK + Ktor CIO over ADB forward, multi-window Z-order tree, gestures, Toast/Notification stream, Crash/ANR logs |
| **iOS** | ![In Development](https://img.shields.io/badge/In_Development-F59E0B?style=flat-square) | `apps/ios-helper/` | In development |

---

## Quick start

### Requirements

- **Node.js `>= 22`**
- **Android Platform Tools (`adb`)** with USB Debugging enabled
- **JDK 17 + Android SDK** (to build the headless Android Helper APK)

### 1. Build TEA and the Android Helper

```bash
git clone https://github.com/cipherTing/TEA.git && cd TEA
npm install && npm run build
cd apps/android-helper && ./gradlew assembleRelease && cd ../..
```

> [!NOTE]
> TEA auto-detects `adb` (`TEA_ADB` → `ANDROID_HOME` → `PATH`) and the compiled APK under `apps/android-helper/app/build/outputs/apk/{debug,release}/`. Calling `preflight` installs and verifies the helper on your device automatically.

### 2. Connect your MCP client

**Standard config** works in most MCP clients:

```json
{
  "mcpServers": {
    "tea": {
      "command": "node",
      "args": ["/path/to/TEA/mcp_server/dist/main.js"]
    }
  }
}
```

<details>
<summary>Claude Code</summary>

```bash
claude mcp add tea -- node /path/to/TEA/mcp_server/dist/main.js
```

</details>

<details>
<summary>Cursor</summary>

Add to `.cursor/mcp.json` (project) or `~/.cursor/mcp.json` (global):

```json
{
  "mcpServers": {
    "tea": {
      "command": "node",
      "args": ["/path/to/TEA/mcp_server/dist/main.js"]
    }
  }
}
```

</details>

<details>
<summary>Codex CLI</summary>

Add to `~/.codex/config.toml`:

```toml
[mcp_servers.tea]
command = "node"
args = ["/path/to/TEA/mcp_server/dist/main.js"]
```

</details>

<details>
<summary>Antigravity</summary>

Add to your Antigravity MCP configuration (`mcp_config.json`):

```json
{
  "mcpServers": {
    "tea": {
      "command": "node",
      "args": ["/path/to/TEA/mcp_server/dist/main.js"]
    }
  }
}
```

</details>

<details>
<summary>VS Code</summary>

```bash
code --add-mcp '{"name":"tea","command":"node","args":["/path/to/TEA/mcp_server/dist/main.js"]}'
```

</details>

<details>
<summary>OpenCode</summary>

Add to `opencode.json`:

```json
{
  "mcp": {
    "tea": {
      "type": "local",
      "command": ["node", "/path/to/TEA/mcp_server/dist/main.js"]
    }
  }
}
```

</details>

<details>
<summary>Optional: enable sub-second visual locate (<code>tea.fastFindByImage</code>)</summary>

Semantic UI-tree automation requires zero vision keys. For unlabeled icons, canvases, or WebViews, add these variables to the `tea` server `env` block to locate **1–8 concurrent targets in under a second** on a reused `ScreenshotHandle`:

| Variable | Required | Description |
|---|---|---|
| `JEV_PROVIDER` | Yes | Upstream SDK adapter: `typesafe` or `openrouter` |
| `JEV_API_KEY` | Yes | Provider API key (isolated from REPL scripts) |
| `JEV_BASE_URL` | Yes | Base URL (`https://api.typesafe.ai` or `https://openrouter.ai`) |
| `JEV_MODEL` | Yes | Model name (`jev-latest` or `typesafe/jev-latest`) |
| `JEV_TIMEOUT_MS` | No | Per-request timeout in ms (`500..120000`, default `10000`) |
| `JEV_LONG_CONTEXT` | No | Preview long-context header toggle (default `true`) |

</details>

### 3. Your first prompt

Connect an Android device (`adb devices`), then send this prompt in your MCP client:

```text
Use TEA to connect to my Android device, open Settings, navigate into About phone, verify the page loads cleanly, and end the session with a short summary.
```

Your agent will call `preflight`, read `tea_get_api_reference`, run the flow in `tea_run_code`, close cleanly via `landing`, and leave full artifacts under `runs/<run_id>/`.

---

## Skills

TEA ships two agent skills under [`skills/`](skills/) that encode structured QA discipline and self-compounding app knowledge:

| Skill | Use it to |
|---|---|
| [`skills/tea`](skills/tea/SKILL.md) | Confirm a test plan before touching devices, batch flows in `tea_run_code`, follow the three-tier observation ladder, and write validated reports (`runs/<run_id>/result.md`) |
| [`skills/tea-archive`](skills/tea-archive/SKILL.md) | Build and maintain a two-tier Page/Feature App Map (`projects/<app>-<platform>/`), run offline note consolidation, and validate schemas with `check_notes.py` |

Install into your agent's skills directory (example for Claude Code):

```bash
mkdir -p ~/.claude/skills
cp -R skills/tea skills/tea-archive ~/.claude/skills/
```

---

## Architecture

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/architecture-light.svg" />
    <img src="docs/assets/architecture-light.svg" alt="TEA Three-Layer System Architecture" width="100%" />
  </picture>
</p>

---

## Tools & runtime API

| MCP Tool | Purpose |
|---|---|
| `preflight` | Anchors device, verifies helper & permissions, initializes `runs/<run_id>/` and active session |
| `tea_get_api_reference` | Returns compact, platform-aware `tea.*` TS signatures, capabilities, and error recovery guide |
| `tea_run_code` | Executes TypeScript/JavaScript in the persistent isolated REPL and returns unified `timeline:` |
| `tea_reset` | Aborts running code and restarts the REPL worker without closing the device session |
| `landing` | Ends session, collects trailing events, and preserves all `runs/<run_id>/` audit artifacts |

<details>
<summary>All 18 async <code>tea.*</code> primitives &amp; global helpers inside <code>tea_run_code</code></summary>

| Category | Methods |
|---|---|
| **Introspection** | `tea.getCapabilities()` |
| **App Lifecycle** | `tea.listApps()`, `tea.openApp()`, `tea.openUrl()`, `tea.closeApp()` |
| **Observation & Wait** | `tea.uiTree()`, `tea.findElements()`, `tea.screenshot()`, `tea.waitTransient()` |
| **Actions** | `tea.click()`, `tea.inputText()`, `tea.paste()`, `tea.swipe()`, `tea.pressKey()` |
| **Visual Locate** | `tea.fastFindByImage()` *(optional, requires `JEV_*`)* |
| **App Map (Offline)** | `tea.map.overview()`, `tea.map.inspect()`, `tea.map.route()` |
| **Global Helpers** | `parseTree(snap)`, `inspect(...values)`, `console.*`, `setTimeout` / `clearTimeout` |

</details>

---

## Verification & documentation

Run the full workspace verification suite (TypeScript typecheck + build + Vitest + archive checks + Python unit tests):

```bash
npm run verify
```

Technical specifications in [`docs/development/`](docs/development/README.md):
[Overview](docs/development/README.md) · [Architecture](docs/development/architecture.md) · [MCP Contract](docs/development/mcp.md) · [Helper Protocol](docs/development/helper-protocol.md) · [Storage & Env](docs/development/storage.md) · [Repo Layout](docs/development/repo-layout.md) · [Decisions](docs/development/decisions.md)

---

## Acknowledgments

Special thanks to **DSH's CUA (Computer Use Agent)** for inspiring TEA's core architecture — in particular the single-turn `run_code` REPL orchestration model, selective `inspect(...)` value and image inspection pipeline, and honest single-primitive engineering philosophy.

---

## License

Licensed under the [Apache License 2.0](LICENSE).
