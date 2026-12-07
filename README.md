<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/banner-en-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/banner-en-light.svg" />
    <img src="docs/assets/banner-en-light.svg" alt="TEA — Test Engineer Anything" width="100%" />
  </picture>
</p>

<p align="center">
  <strong>English</strong> &nbsp;|&nbsp; <a href="docs/zh-CN/README.md">简体中文</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js >= 22" />
  <img src="https://img.shields.io/badge/MCP_SDK-v2-0EA5E9?style=flat-square" alt="MCP SDK v2" />
  <img src="https://img.shields.io/badge/Android-Ready-10B981?style=flat-square&logo=android&logoColor=white" alt="Android Ready" />
  <img src="https://img.shields.io/badge/iOS-In_Development-F59E0B?style=flat-square&logo=apple&logoColor=white" alt="iOS In Development" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-blue?style=flat-square" alt="License: Apache-2.0" /></a>
</p>

<p align="center">
  <a href="#tea_run_code">tea_run_code</a> ·
  <a href="#auto-archiving--app-map">Auto-Archiving</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#architecture">Architecture</a>
</p>

```text
  ● before run   tea.map.overview() / route()   → reuse App Map & known gotchas (offline)
  ● during run   tea_run_code (1 TS cell)       → isolated REPL → clock-aligned timeline: + inspect(shot)
  ● after run    runs/<id>/ + projects/<app>/   → immutable audit trail + incremental App Map
```

**Single-turn execution makes every run fast. Auto-archiving makes every next run faster.** Works with Claude Code, Cursor, Codex, Antigravity, VS Code, and OpenCode.

---

## `tea_run_code`

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/run-code-en-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/run-code-en-light.svg" />
    <img src="docs/assets/run-code-en-light.svg" alt="Traditional Tool-per-Step MCP vs TEA tea_run_code" width="100%" />
  </picture>
</p>

<table>
<tr>
<td width="52%" valign="top">

**1. Agent sends one TypeScript cell**

```ts
await tea.openApp("com.example.shop");
await tea.click({ matchText: "Save", timeoutMs: 5000 });
const toast = await tea.waitTransient({ matchText: "Saved" });

const snap = await tea.uiTree();
const badges = parseTree(snap)
  .filter(n => n.id?.includes("badge"))
  .map(n => n.text);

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
   +1.1s  uiTree                           runs/.../0001-uitree.txt
   +1.7s  screenshot                       runs/.../0001-screenshot.jpg
   +1.8s  inspect                          { toast, badges: ["3"] }
                                           [image 1: inline MCP image]
```

</td>
</tr>
</table>

<details>
<summary>Design guarantees: sandbox isolation, image pipeline, timeline &amp; honest primitives</summary>

- **Zero-secret persistent sandbox**: Type-erased via TypeScript Compiler API and executed in a dedicated `node:vm` child process spawned with `env: {}` (no access to `JEV_API_KEY`, `fs`, `process`, `eval`, or `new Function`). Top-level variables persist across turns; hard timeouts `SIGKILL` the worker.
- **Zero-waste image pipeline**: `tea.screenshot()` writes to disk and returns a frozen `ScreenshotHandle` backed by a `WeakMap` + `issuedShots` whitelist. Pixels are read and inlined only when passed (directly or nested) to `inspect(...)`.
- **Clock-synced `timeline:`**: Calibrates host vs. device timestamps (`clockOffsetMs`) to interleave script calls, `inspect` logs, and device events (`page_changed`, `toast`, `notification`, `crash`, `anr`, `watchdog`).
- **Honest single-path primitives**: No silent fallbacks (`inputText` never touches clipboard; `paste` is explicit), actions return `{ dispatched: true }`, coordinate/vision clicks guard against `screen_geometry_changed`, and `uiTree` enforces a 1s throttle.

</details>

---

## Auto-archiving & App Map

Every run keeps immutable evidence separate from cross-run app knowledge, linked by `source_run` provenance:

<table>
<tr>
<td width="50%" valign="top">

**`runs/<run_id>/`** — *Per-run immutable audit*
- `trace.jsonl` — full call + device event trace
- `shots/` & `trees/` — raw captures & compact trees
- `logs/` — Crash / ANR / Watchdog logs
- `result.md` — validated test report

</td>
<td width="50%" valign="top">

**`projects/<app>-<platform>/`** — *Cross-run App Map*
- `pages/**` — `Page → Page` tree + per-page `## 测试注意`
- `features/*.md` — flat `Page → Feature` panels & overlays
- `notes/general.md` — strictly cross-page app-wide rules
- `screenshots/` — curated reference copies

</td>
</tr>
</table>

<details>
<summary>How incremental archiving, offline routing &amp; Dreaming work</summary>

1. **Offline pre-read (`tea.map.*`)**: Before `preflight`, the agent runs `tea.map.overview({ workspaceRoot, includeAudit: true })` and `tea.map.route({ from, to })` to reuse known routes, `unexplored` frontiers, and page gotchas with zero device calls.
2. **Incremental archiving (`tea-archive`)**: Every 2–3 newly discovered pages (and at wrap-up), stable UI structures are written to the two-tier map (`pages/**` + flat `features/*.md`) with `updated_at` / `source_run` YAML provenance — never mixing dynamic run data or credentials.
3. **Scoped single-source notes**: Page-only quirks stay in that page's `## 测试注意`; only cross-page rules enter `notes/general.md`.
4. **Offline Dreaming & validation**: Anytime offline, `tea-archive` consolidates scattered notes back to their proper scope, prunes orphan screenshot copies, moves pages atomically via `check_notes.py --move`, and enforces `0 Error` with [`check_notes.py`](skills/tea-archive/scripts/check_notes.py).

</details>

---

## Quick start

**Prerequisites**: Node.js `>= 22` · Android `adb` · JDK 17 + Android SDK *(optional: Python 3 for archive checks)*

```bash
git clone https://github.com/cipherTing/TEA.git && cd TEA
npm install && npm run build
cd apps/android-helper && ./gradlew assembleRelease && cd ../..
```

> [!NOTE]
> `adb` and the built APK are auto-detected; `preflight` installs and verifies the helper on your device automatically.

**Standard MCP config** (Cursor / Antigravity / generic clients):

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
<summary>Other clients (Claude Code, VS Code, Codex CLI, OpenCode)</summary>

- **Claude Code**: `claude mcp add tea -- node /path/to/TEA/mcp_server/dist/main.js`
- **VS Code**: `code --add-mcp '{"name":"tea","command":"node","args":["/path/to/TEA/mcp_server/dist/main.js"]}'`
- **Codex CLI** (`~/.codex/config.toml`):
  ```toml
  [mcp_servers.tea]
  command = "node"
  args = ["/path/to/TEA/mcp_server/dist/main.js"]
  ```
- **OpenCode** (`opencode.json`):
  ```json
  { "mcp": { "tea": { "type": "local", "command": ["node", "/path/to/TEA/mcp_server/dist/main.js"] } } }
  ```

</details>

<details>
<summary>Optional: enable sub-second visual locate (<code>tea.fastFindByImage</code>)</summary>

Tree automation works with zero vision keys. For unlabeled icons or WebViews, add to `tea` server `env`:

| Variable | Required | Value |
|---|---|---|
| `JEV_PROVIDER` | Yes | `typesafe` or `openrouter` |
| `JEV_API_KEY` | Yes | Provider API key (isolated from REPL) |
| `JEV_BASE_URL` | Yes | `https://api.typesafe.ai` or `https://openrouter.ai` |
| `JEV_MODEL` | Yes | `jev-latest` or `typesafe/jev-latest` |
| `JEV_TIMEOUT_MS` / `JEV_LONG_CONTEXT` | No | Default `10000` / `true` |

</details>

**Your first prompt** (with an Android device connected via `adb`):

```text
Use TEA to connect to my Android device, open Settings, navigate into About phone, verify it loads cleanly, and end the session with a short summary.
```

**Companion skills** (`cp -R skills/tea skills/tea-archive ~/.claude/skills/`):
[`skills/tea`](skills/tea/SKILL.md) (plan confirmation gate, `tea_run_code` discipline & reports) · [`skills/tea-archive`](skills/tea-archive/SKILL.md) (App Map archiving, offline Dreaming & `check_notes.py`).

---

## Architecture

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-en-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/architecture-en-light.svg" />
    <img src="docs/assets/architecture-en-light.svg" alt="TEA Three-Layer Architecture" width="100%" />
  </picture>
</p>

| Platform | Status | Device Layer |
|---|---|---|
| **Android** | ![Ready](https://img.shields.io/badge/Ready-10B981?style=flat-square) | `apps/android-helper/` (API 26+, headless pure-Framework APK over ADB forward) |
| **iOS** | ![In Development](https://img.shields.io/badge/In_Development-F59E0B?style=flat-square) | `apps/ios-helper/` — in development |

<details>
<summary>MCP tools (5) &amp; runtime <code>tea.*</code> API reference (18)</summary>

**5 Top-Level MCP Tools**: `preflight` (session & helper init) · `tea_get_api_reference` (platform API sheet) · `tea_run_code` (isolated TS/JS REPL) · `tea_reset` (restart REPL worker) · `landing` (close session & preserve `runs/`)

| Category | Methods inside `tea_run_code` |
|---|---|
| **Introspection** | `tea.getCapabilities()` |
| **App Lifecycle** | `tea.listApps()`, `tea.openApp()`, `tea.openUrl()`, `tea.closeApp()` |
| **Observation & Wait** | `tea.uiTree()`, `tea.findElements()`, `tea.screenshot()`, `tea.waitTransient()` |
| **Actions** | `tea.click()`, `tea.inputText()`, `tea.paste()`, `tea.swipe()`, `tea.pressKey()` |
| **Visual Locate** | `tea.fastFindByImage()` *(optional, `JEV_*`)* |
| **App Map (Offline)** | `tea.map.overview()`, `tea.map.inspect()`, `tea.map.route()` |
| **Global Helpers** | `parseTree(snap)`, `inspect(...values)`, `console.*`, `setTimeout` / `clearTimeout` |

</details>

---

**Verify**: `npm run verify` · **Docs**: [Overview](docs/development/README.md) · [Architecture](docs/development/architecture.md) · [MCP Contract](docs/development/mcp.md) · [Helper Protocol](docs/development/helper-protocol.md) · [Storage & Env](docs/development/storage.md) · [Decisions](docs/development/decisions.md)

**Acknowledgments**: Special thanks to **DSH's CUA (Computer Use Agent)** for inspiring TEA's `run_code` REPL orchestration, selective `inspect(...)` pipeline, and honest single-primitive engineering philosophy.

**License**: [Apache License 2.0](LICENSE)
