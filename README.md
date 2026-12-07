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
  <a href="#how-tea-works">How It Works</a> ·
  <a href="#framework-design">Framework Design</a> ·
  <a href="#a-real-turn-in-action">Live Turn</a> ·
  <a href="#quick-start">Quick Start</a>
</p>

**TEA (Test Engineer Anything)** turns any MCP-compatible AI agent (Claude Code, Cursor, Codex, Antigravity, VS Code, OpenCode) into a stateful mobile test engineer — recalling known app structure before touching a device, confirming scope, running full flows in one TypeScript turn, and feeding every verified finding back into an evolving App Map.

---

## How TEA Works

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/workflow-en-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/workflow-en-light.svg" />
    <img src="docs/assets/workflow-en-light.svg" alt="The TEA Test Engineer Loop: Task, Recall, Align, Execute, Archive" width="100%" />
  </picture>
</p>

Execution and archiving are two halves of one closed loop: **single-turn execution** keeps every run fast, while **evidence-backed archiving** makes every future run start from real app knowledge instead of blind exploration.

<details>
<summary>Deep dive: Single-turn execution (<code>tea_run_code</code>) &amp; runtime guarantees</summary>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/run-code-en-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/run-code-en-light.svg" />
    <img src="docs/assets/run-code-en-light.svg" alt="Traditional Tool-per-Step MCP vs TEA tea_run_code" width="100%" />
  </picture>
</p>

- **Zero-secret persistent sandbox**: Type-erased via the TypeScript Compiler API and executed in a dedicated `node:vm` child process spawned with `env: {}` (no access to `JEV_API_KEY`, `fs`, `process`, `eval`, or `new Function`). Top-level bindings persist across turns; hard timeouts `SIGKILL` the worker.
- **Zero-waste image pipeline**: `tea.screenshot()` writes to disk and returns a frozen `ScreenshotHandle` backed by a `WeakMap` + `issuedShots` whitelist. Pixels are read and inlined only when explicitly passed to `inspect(...)`.
- **Clock-synced `timeline:`**: Calibrates host vs. device timestamps (`clockOffsetMs`) to interleave script calls, `inspect` output, and asynchronous device events (`page_changed`, `toast`, `notification`, `crash`, `anr`).
- **Honest single-path primitives**: No silent fallbacks (`inputText` never touches the clipboard; `paste` is explicit), actions return `{ dispatched: true }`, coordinate/vision clicks guard against `screen_geometry_changed`, and `uiTree()` enforces a 1s throttle.

</details>

<details>
<summary>Deep dive: Evidence trail (<code>runs/</code>), self-compounding App Map (<code>projects/</code>) &amp; offline Dreaming</summary>

Every run keeps immutable execution evidence strictly separated from cross-run app knowledge, connected by bidirectional `source_run` provenance:

<table>
<tr>
<td width="50%" valign="top">

**`runs/<run_id>/`** — *Immutable per-run audit*
- `trace.jsonl` — full tool call &amp; device event log
- `shots/` &amp; `trees/` — raw captures &amp; compact trees
- `logs/` — Crash / ANR diagnostics
- `result.md` — fact-checked test report

</td>
<td width="50%" valign="top">

**`projects/<app>-<platform>/`** — *Cross-run App Map*
- `pages/**` — `Page → Page` hierarchy &amp; per-page gotchas
- `features/*.md` — flat `Page → Feature` panels &amp; overlays
- `notes/general.md` — strictly cross-page app-wide rules
- `screenshots/` — curated reference copies

</td>
</tr>
</table>

1. **Offline recall (`tea.map.*`)**: Before `preflight`, `tea.map.overview({ workspaceRoot, includeAudit: true })` and `tea.map.route({ from, to })` load known routes, `unexplored` frontiers, and page gotchas with zero device calls.
2. **Incremental archiving (`skills/tea-archive`)**: Every 2–3 newly discovered pages (and at wrap-up), stable UI structure is written into `pages/**` and `features/*.md` with `updated_at` / `source_run` YAML metadata — never mixing dynamic run data or credentials.
3. **Scoped single-source notes**: Page-specific quirks stay inside that page's `## 测试注意` section; only cross-page rules go into `notes/general.md`.
4. **Offline Dreaming &amp; zero-error audit**: Offline at any time, `tea-archive` consolidates scattered notes back to their proper scope, prunes orphan screenshots, moves pages atomically via `check_notes.py --move`, and enforces `0 Error` via [`check_notes.py`](skills/tea-archive/scripts/check_notes.py).

</details>

---

## Framework Design

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-en-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/architecture-en-light.svg" />
    <img src="docs/assets/architecture-en-light.svg" alt="TEA Unified Framework Design" width="100%" />
  </picture>
</p>

| Platform | Status | Device Layer |
|---|---|---|
| **Android** | ![Ready](https://img.shields.io/badge/Ready-10B981?style=flat-square) | `apps/android-helper/` (API 26+, headless pure-Framework APK over ADB forward) |
| **iOS** | ![In Development](https://img.shields.io/badge/In_Development-F59E0B?style=flat-square) | `apps/ios-helper/` — in development |

<details>
<summary>5 MCP tools &amp; 18 runtime <code>tea.*</code> APIs</summary>

**Top-Level MCP Tools**: `preflight` (session &amp; helper init) · `tea_get_api_reference` (platform API sheet) · `tea_run_code` (isolated TS/JS REPL) · `tea_reset` (restart REPL worker) · `landing` (close session &amp; preserve `runs/`)

| Category | Methods inside `tea_run_code` |
|---|---|
| **Introspection** | `tea.getCapabilities()` |
| **App Lifecycle** | `tea.listApps()`, `tea.openApp()`, `tea.openUrl()`, `tea.closeApp()` |
| **Observation &amp; Wait** | `tea.uiTree()`, `tea.findElements()`, `tea.screenshot()`, `tea.waitTransient()` |
| **Actions** | `tea.click()`, `tea.inputText()`, `tea.paste()`, `tea.swipe()`, `tea.pressKey()` |
| **Visual Locate** | `tea.fastFindByImage()` *(optional, `JEV_*`)* |
| **App Map (Offline)** | `tea.map.overview()`, `tea.map.inspect()`, `tea.map.route()` |
| **Global Helpers** | `parseTree(snap)`, `inspect(...values)`, `console.*`, `setTimeout` / `clearTimeout` |

</details>

---

## A Real Turn in Action

<table>
<tr>
<td width="52%" valign="top">

**1. Agent runs one TypeScript cell (`tea_run_code`)**

```ts
await tea.openApp("com.example.shop");
await tea.click({ matchText: "Save", timeoutMs: 2500 });
const toast = await tea.waitTransient({ matchText: "Saved" });

const snap = await tea.uiTree();
const badges = parseTree(snap)
  .filter((n) => n.id?.includes("badge"))
  .map((n) => n.text);

const shot = await tea.screenshot();
inspect({ toast, badges }, shot);
```

</td>
<td width="48%" valign="top">

**2. TEA returns a synced `timeline:` &amp; archives artifacts**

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

Every call and capture automatically lands in `runs/<run_id>/`; newly observed pages and UI quirks flow straight into `projects/<app>-<platform>/` via `skills/tea-archive` so the next session skips cold-start probing.

---

## Quick Start

**Prerequisites**: Node.js `>= 22` · Android `adb` · JDK 17 + Android SDK *(optional: Python 3 for archive checks)*

```bash
git clone https://github.com/cipherTing/TEA.git && cd TEA
npm install && npm run build
cd apps/android-helper && ./gradlew assembleRelease && cd ../..
```

> [!NOTE]
> `adb` and the built APK are auto-detected; `preflight` installs and verifies the helper on your device automatically.

**1. Register the MCP server** (Cursor / Antigravity / standard MCP clients):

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
<summary>Other MCP clients (Claude Code, VS Code, Codex CLI, OpenCode)</summary>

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

Tree automation works with zero vision keys. For unlabeled icons or custom canvases, add to `tea` server `env`:

| Variable | Required | Value |
|---|---|---|
| `JEV_PROVIDER` | Yes | `typesafe` or `openrouter` |
| `JEV_API_KEY` | Yes | Provider API key (isolated from REPL) |
| `JEV_BASE_URL` | Yes | `https://api.typesafe.ai` or `https://openrouter.ai` |
| `JEV_MODEL` | Yes | `jev-latest` or `typesafe/jev-latest` |
| `JEV_TIMEOUT_MS` / `JEV_LONG_CONTEXT` | No | Default `10000` / `true` |

</details>

**2. Install the companion skills** (enables the plan confirmation gate, reporting &amp; auto-archiving loop):

```bash
cp -R skills/tea skills/tea-archive ~/.claude/skills/
```

See [`skills/tea`](skills/tea/SKILL.md) (test orchestration &amp; reports) and [`skills/tea-archive`](skills/tea-archive/SKILL.md) (App Map archiving, offline Dreaming &amp; `check_notes.py`).

**3. Send your first prompt** (with an Android device connected via `adb`):

```text
Use TEA to check if we have an existing App Map for Settings, propose a short plan to open About phone and verify it loads cleanly, run it after I confirm, and summarize the archived findings.
```

---

**Verify**: `npm run verify` · **Docs**: [Overview](docs/development/README.md) · [Architecture](docs/development/architecture.md) · [MCP Contract](docs/development/mcp.md) · [Helper Protocol](docs/development/helper-protocol.md) · [Storage &amp; Env](docs/development/storage.md) · [Decisions](docs/development/decisions.md)

**Acknowledgments**: Special thanks to **DSH's CUA (Computer Use Agent)** for inspiring TEA's `run_code` REPL orchestration, selective `inspect(...)` pipeline, and honest single-primitive engineering philosophy.

**License**: [Apache License 2.0](LICENSE)
