<p align="center">
  <img src="docs/assets/banner-en.png" alt="TEA — Mobile AI Testing MCP" width="100%" />
</p>

<p align="center">
  <a href="README.md">简体中文</a> &nbsp;|&nbsp; <strong>English</strong>
</p>

<p align="center">
  <a href="https://github.com/cipherTing/TEA/releases"><img src="https://img.shields.io/badge/TEA-v0.2.0-2563EB?style=flat-square" alt="TEA v0.2.0" /></a>
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22-2E2B27?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js >= 22" />
  <img src="https://img.shields.io/badge/MCP_SDK-v2-2E2B27?style=flat-square" alt="MCP SDK v2" />
  <img src="https://img.shields.io/badge/Android-Ready-24B463?style=flat-square&logo=android&logoColor=white" alt="Android Ready" />
  <img src="https://img.shields.io/badge/iOS-Simulator_Only_(macOS)-D97706?style=flat-square&logo=apple&logoColor=white" alt="iOS Simulator Only (macOS)" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MITNC--1.0-475569?style=flat-square" alt="License: MITNC-1.0" /></a>
</p>

<p align="center">
  <a href="#how-it-works">How It Works</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#optional-tea-skills-suite">Optional Skills Suite</a> ·
  <a href="#platform-support">Platform Support</a> ·
  <a href="#workspace-and-reference">Workspace &amp; Reference</a>
</p>

**TEA (Test Engineer Anything)** lets AI agents observe and drive Android and iOS apps through a persistent script runtime across Claude Code, Cursor, Codex, Antigravity, VS Code, OpenCode, and any standard MCP client.

- **Core `tea-mcp` (standalone)**: Exposes mobile observation and control inside a persistent TypeScript/JS runtime — read UI trees, wait for state transitions, dispatch interactions, retain state across calls, selectively return values and screenshots via `inspect(...)`, and preserve full `runs/` evidence.
- **Optional `TEA Skills` suite (`tea` + `tea-archive`)**: Layers a QA workflow and cross-session project memory on top of device control — recall existing archives and align scope and risk boundaries before touching a device, deliver traceable reports after the run, and accumulate verified screens, routes, interaction constraints, and domain rules into reusable App Archives.

---

## How It Works

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/run-code-en-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/run-code-en-light.svg" />
    <img src="docs/assets/run-code-en-light.svg" alt="How TEA works: persistent tea_run_code programs vs single-action tool loops" width="100%" />
  </picture>
</p>

Instead of repeating single-action screenshot-think-tap loops across turns, TEA executes observation, waits, branching, and interaction inside a persistent `tea_run_code` program. Intermediate trees and state remain in script memory across calls, and only values or screenshots passed to `inspect(...)` enter the conversation.

<table>
<tr>
<td width="54%" valign="top">

**1. Open an item, wait for its detail page, and read its price**

```ts
const snap = await tea.uiTree();
const item = snap.find(n => n.visible && n.text === "Blue mug" && !n.disabled);
if (!item) {
  inspect("Target item not found", await tea.screenshot());
} else {
  await item.click();
  const res = await tea.waitFor(
    s => s.find(n => n.visible && n.id === "detail_title" && n.text === "Blue mug"),
    { timeoutMs: 3000, includeSnapshot: true },
  );
  if (!res.node || !res.snapshot) {
    inspect("Detail page did not load", await tea.screenshot());
  } else {
    const price = res.snapshot.find(n => n.visible && n.id === "detail_price")?.text;
    inspect({ title: res.node.text, price });
  }
}
```

</td>
<td width="46%" valign="top">

**2. Timeline returned by a single call**

```text
status: ok (0.9s)

timeline:
   +0.0s  uiTree     runs/.../trees/0001-uitree.txt (32 lines)  0.2s
   +0.2s  >>> click("@7k2mpq")  ok 0.3s
   +0.5s  waitFor    matched (polls=2)  0.4s
   +0.9s  inspect    { title: 'Blue mug', price: '$12' }
```

</td>
</tr>
</table>

---

## Quick Start

Installing `tea-mcp` alone is enough to observe, drive, and test mobile apps.

### Prerequisites

- **Node.js** `>= 22`
- **Android**: `adb` (Android Platform Tools); a physical device with USB Debugging enabled, or a running emulator *(no JDK or full Android SDK required)*
- **iOS** *(Simulator only for now)*: macOS + Xcode &amp; iOS Simulator runtime, with a simulator booted *(physical device support is in development)*

> [!NOTE]
> `tea-mcp` bundles the Android and iOS Simulator helpers. On first run or upgrade, if `preflight` returns `helper_setup_required`, run the built-in `setup` command — e.g. `npx -y tea-mcp@0.2.0 setup --platform android` (or `--platform ios-simulator`; add `--device <id>` when multiple devices are connected) — then retry `preflight`.

### Register the MCP Server

Cursor / Antigravity / standard MCP clients:

```json
{
  "mcpServers": {
    "tea": {
      "command": "npx",
      "args": ["-y", "tea-mcp@0.2.0"]
    }
  }
}
```

When testing **Android**, if your client does not detect `adb` automatically (or you want to set a path explicitly), add `"env"` under `"tea"`. To enable visual locate (`tea.fastFindByImage`), add the 4 optional `JEV_*` keys too:

```json
"env": {
  "TEA_ADB": "/path/to/adb"
}
```

| Variable | Scope | Description |
|---|---|---|
| `TEA_ADB` | Android only (optional) | Path to local `adb` binary (e.g. macOS `/Users/<you>/Library/Android/sdk/platform-tools/adb`); auto-detected from default SDK paths &amp; `PATH` if omitted; not needed for iOS Simulator |
| `JEV_PROVIDER` | Optional | Visual locate provider (`typesafe` for System One format; `openrouter` also supported) — omit all 4 `JEV_*` keys if you don't need `tea.fastFindByImage` |
| `JEV_API_KEY` | Optional | Visual locate API key (provide together with the other 3 `JEV_*` keys when enabling `tea.fastFindByImage`) |
| `JEV_BASE_URL` | Optional | Endpoint URL (`https://api.typesafe.ai` for System One; `https://openrouter.ai` for OpenRouter) |
| `JEV_MODEL` | Optional | Model name (`jev-latest` for System One; `typesafe/jev-latest` for OpenRouter) |

<details>
<summary>Other MCP clients (Claude Code, VS Code, Codex CLI, OpenCode)</summary>

- **Claude Code**:
  ```bash
  claude mcp add tea -- npx -y tea-mcp@0.2.0
  ```
  *(Place `-e` flags before `--`: for explicit Android `adb`, run `claude mcp add tea -e TEA_ADB=/path/to/adb -- npx -y tea-mcp@0.2.0`; for optional visual locate, also pass `-e JEV_PROVIDER=typesafe -e JEV_API_KEY=your-api-key -e JEV_BASE_URL=https://api.typesafe.ai -e JEV_MODEL=jev-latest` before `--`)*
- **VS Code**:
  ```bash
  code --add-mcp '{"name":"tea","command":"npx","args":["-y","tea-mcp@0.2.0"]}'
  ```
  *(Android with explicit `adb`: add `"env":{"TEA_ADB":"/path/to/adb"}` to the JSON object)*
- **Codex CLI** (`~/.codex/config.toml`):
  ```toml
  [mcp_servers.tea]
  command = "npx"
  args = ["-y", "tea-mcp@0.2.0"]

  # Optional environment variables:
  # [mcp_servers.tea.env]
  # TEA_ADB = "/path/to/adb"          # Android only: explicit path to adb
  # JEV_PROVIDER = "typesafe"         # Optional visual locate (System One format)
  # JEV_API_KEY = "your-api-key"
  # JEV_BASE_URL = "https://api.typesafe.ai"
  # JEV_MODEL = "jev-latest"
  ```
- **OpenCode** (`opencode.json`):
  ```json
  {
    "mcp": {
      "tea": {
        "type": "local",
        "command": ["npx", "-y", "tea-mcp@0.2.0"]
      }
    }
  }
  ```
  *(Android with explicit `adb`: add `"environment": { "TEA_ADB": "/path/to/adb" }` under `"tea"`)*

</details>

### Try Your First Prompt

- **Android**:
  ```text
  Test the Settings app on my Android device: open "About phone" and verify that device information loads properly.
  ```
- **iOS Simulator**:
  ```text
  Test the Settings app on my iOS Simulator: open "General -> About" and verify that device information loads properly.
  ```

---

## Optional TEA Skills Suite

`tea-mcp` owns device execution and run evidence and works completely on its own. When you want the agent to go beyond driving a device — collaborating like a QA engineer, delivering traceable reports, and accumulating reusable project knowledge across sessions — install the companion **`TEA Skills` suite** (`tea` + `tea-archive` packaged together).

| Setup | What You Get | Best For |
|---|---|---|
| **`tea-mcp` alone** | Mobile execution runtime and raw `runs/` evidence | Ad-hoc repros, quick automation scripts, or plugging into your own test workflow |
| **`tea-mcp` + `TEA Skills` suite** | Device execution + QA collaboration workflow + reusable App Archives | Formal verification, traceable test reports, and recurring regression on the same app |

### Why Install the Skills Suite

1. **Align boundaries before touching a device**: Before running anything, the agent checks existing project context and confirms scope, accounts, preconditions, and off-limits / irreversible actions in a single round.
2. **Steady execution with traceable reports**: Runs autonomously within agreed boundaries, preserves evidence on crashes or hard blockers while continuing remaining independent checks, and delivers a structured `result.md` linked directly to raw screenshots and logs rather than a chat-only summary.
3. **Cross-session App Archives**: Saves verified screen layouts, routes, interaction constraints, and domain terms/rules as plain Markdown and Wikilinks under `projects/` (ready to browse in Obsidian). Future runs reuse what has already been verified instead of exploring from scratch, and archives can also be audited or maintained without a device attached.

### QA Collaboration Workflow

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/workflow-en-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/workflow-en-light.svg" />
    <img src="docs/assets/workflow-en-light.svg" alt="TEA Collaboration Workflow: Task, Recall Archive, Confirm Plan, Batch Execute, Report & Archive" width="100%" />
  </picture>
</p>

### App Archiving

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/archive-en-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/archive-en-light.svg" />
    <img src="docs/assets/archive-en-light.svg" alt="App Archiving: Markdown Wikilink graph, spatial wireframes, and reuse loop" width="100%" />
  </picture>
</p>

> [!TIP]
> **First-Run Note**: On an unfamiliar app or screen without an archive yet, the agent spends a few extra turns exploring layout and entry paths. Once a run finishes, verified screens, routes, and gotchas are captured under `projects/` so later runs reuse them and move much faster.

### Install & Use

Download the matching `tea-skills-v0.2.0.zip` from [GitHub Releases](https://github.com/cipherTing/TEA/releases) and extract it into your agent's skills directory (for example global `~/.claude/skills/` or workspace `.agents/skills/`):

```bash
unzip tea-skills-v0.2.0.zip -d ~/.claude/skills/
```

Once installed, ask your agent to run tests or maintain archives directly:

```text
# Run a regression test (automatically handles recall, upfront alignment, execution, report, and archive updates)
Run a regression check on the login and profile flows of this app, and deliver a test report.

# Organize existing archives without a device connected
Audit and organize the App Archive in this workspace: fix misplaced routes and reconcile domain terms and rules.
```

---

## Platform Support

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/platforms-en-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/platforms-en-light.svg" />
    <img src="docs/assets/platforms-en-light.svg" alt="TEA Platform Support: Android Ready, iOS Ready (Simulator only for now)" width="100%" />
  </picture>
</p>

---

## Workspace and Reference

<table>
<tr>
<td width="50%" valign="top">

**`runs/<run_id>/`** — *Per-run evidence*
- Automatically recorded by **`tea-mcp`**:
  - `trace.jsonl` — action, throttle &amp; device event log
  - `shots/` &amp; `trees/` — raw screenshots &amp; UI tree snapshots
  - `logs/` — Crash / ANR / Watchdog diagnostic logs
- Written when the **`TEA Skills` suite** is installed:
  - `result.md` — structured test report with metadata

</td>
<td width="50%" valign="top">

**`projects/<app>-<platform>/`** — *Reusable App Archive*<br />
*Maintained by the **`TEA Skills` suite** (OS family suffix `-android` / `-ios`)*
- `index.md` — app identity, launch entries &amp; global interaction constraints
- `domain/` — lazily-created glossary (`glossary.md`) &amp; business rules (`rules.md`)
- `pages/**` — route hierarchy, HTML wireframes &amp; page interaction constraints
- `features/*.md` &amp; `screenshots/` — attached panels, sections, overlays &amp; reference shots

</td>
</tr>
</table>

> [!NOTE]
> Test accounts can be stored in workspace-root `credentials.yaml` and passed by field reference from scripts without exposing plaintext secrets in chat or run logs; reference screenshots are kept unmodified.

<details>
<summary>Reference: 4 MCP tools &amp; <code>tea.*</code> script APIs</summary>

**MCP Tools**: `preflight` (start a fresh runtime &amp; attach device) · `tea_get_api_reference` (platform API signatures &amp; execution model) · `tea_run_code` (run TS/JS inside the persistent runtime) · `landing` (end session &amp; preserve `runs/`)

| Category | Available inside `tea_run_code` |
|---|---|
| **Session Info** | `tea.getCapabilities()` |
| **Apps &amp; Links** | `tea.listApps()`, `tea.openApp()`, `tea.openUrl()`, `tea.closeApp()` |
| **Observe &amp; Wait** | `tea.uiTree()`, `tea.screenshot()`, `tea.waitFor()`, `tea.waitForPage()` *(Android only)*, `tea.waitTransient()`, `tea.sleep()`, `tea.isAccessibilityReady()` *(iOS only)* |
| **Nodes &amp; Positions** | Locate targets with `snap.find(...)` / `snap.filter(...)` and click with `await node.click()`; use `snap.filter(n => n.bounds?.contains([x, y]))` to list nodes covering a point |
| **Interactions** | `tea.click(point)`, `tea.typeText()` *(text or credential reference)*, `tea.setClipboard()` *(text or credential reference)*, `tea.scroll()`, `tea.swipe()`, `tea.drag()`, `tea.pressKey()` |
| **Visual Locate** | `tea.fastFindByImage()` *(optional, requires `JEV_*`)* |
| **Helpers** | `inspect(...values)`, `console.*`, `setTimeout` / `clearTimeout` |

</details>

<details>
<summary>System Overview</summary>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-en-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/architecture-en-light.svg" />
    <img src="docs/assets/architecture-en-light.svg" alt="TEA System Overview" width="100%" />
  </picture>
</p>

</details>

---

**Acknowledgments**: Special thanks to **DSH's CUA (Computer Use Agent)** for inspiring TEA's `run_code` script orchestration and selective `inspect(...)` workflow.

**License** · [MIT + NO CLAUDE (MITNC-1.0)](LICENSE)

The third-party `WebDriverAgentLib` embedded in the iOS Helper is licensed under the [BSD-3-Clause License](https://github.com/appium/WebDriverAgent/blob/master/LICENSE), Copyright © 2015-present Facebook, Inc.
