<p align="center">
  <img src="docs/assets/banner-en.png" alt="TEA — Mobile AI Testing MCP" width="100%" />
</p>

<p align="center">
  <a href="README.md">简体中文</a> &nbsp;|&nbsp; <strong>English</strong>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22-2E2B27?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js >= 22" />
  <img src="https://img.shields.io/badge/MCP_SDK-v2-2E2B27?style=flat-square" alt="MCP SDK v2" />
  <img src="https://img.shields.io/badge/Android-Ready-24B463?style=flat-square&logo=android&logoColor=white" alt="Android Ready" />
  <img src="https://img.shields.io/badge/iOS-Simulator_Only_(macOS)-D97706?style=flat-square&logo=apple&logoColor=white" alt="iOS Simulator Only (macOS)" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-475569?style=flat-square" alt="License: Apache-2.0" /></a>
</p>

<p align="center">
  <a href="#why-tea-is-fast">Why It's Fast</a> ·
  <a href="#how-tea-works">How It Works</a> ·
  <a href="#app-archiving">App Archiving</a> ·
  <a href="#platform-support">Platform Support</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#workspace-and-reference">Workspace &amp; Reference</a>
</p>

**TEA (Test Engineer Anything)** is a **mobile AI testing MCP** for Android and iOS that lets Claude Code, Cursor, Codex, Antigravity, VS Code, and OpenCode break out of slow tap-screenshot-wait loops — executing multi-step flows and assertions in a single batched script turn, aligning on a test plan upfront, delivering evidence-backed reports, and archiving every verified screen into a reusable **App Map**.

---

## Why TEA Is Fast

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/run-code-en-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/run-code-en-light.svg" />
    <img src="docs/assets/run-code-en-light.svg" alt="Why TEA Is Fast: tea_run_code multi-step batching vs single-action MCP loops" width="100%" />
  </picture>
</p>

<table>
<tr>
<td width="52%" valign="top">

**1. Agent batches actions and assertions in `tea_run_code`**

```ts
await tea.openApp("com.example.shop");
await tea.click({ matchText: "Save" });
const toast = await tea.waitTransient({ matchText: "Saved" });

await tea.scroll({ direction: "down", distance: 45 });
await new Promise((r) => setTimeout(r, 300));
const snap = await tea.uiTree();
const badges = parseTree(snap)
  .filter((n) => n.id?.includes("badge"))
  .map((n) => n.text);

const shot = await tea.screenshot();
inspect({ toast, badges }, shot);
```

</td>
<td width="48%" valign="top">

**2. TEA returns one crisp `timeline:` + selected shots**

```text
status: ok (2.6s)

timeline:
   +0.0s  >>> openApp(com.example.shop)  ok 0.5s
   +0.5s  >>> click(text="Save")         ok 0.2s
   +0.8s  toast                          "Saved"
   +0.8s  waitTransient                  matched toast "Saved"  0.2s
   +0.9s  page_changed                   .Edit -> .Home
   +1.1s  >>> scroll(down)               ok 0.4s
   +1.8s  uiTree                         runs/.../trees/0001-uitree.txt (48 lines)  0.3s
   +2.2s  screenshot                     runs/.../shots/0001-screenshot.jpg (1080x2400)  0.2s
   +2.4s  inspect                        { toast, badges: [ '3' ] } [image 1: runs/.../shots/0001-screenshot.jpg]
```

</td>
</tr>
</table>

---

## How TEA Works

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/workflow-en-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/workflow-en-light.svg" />
    <img src="docs/assets/workflow-en-light.svg" alt="How TEA Works: Task, Recall Archive, Confirm Plan, Batch Execute, Report & Archive" width="100%" />
  </picture>
</p>

- **Recall first, align once upfront**: Before touching any device, TEA checks existing App Archives, domain contracts, and `credentials.yaml`, then aligns scope, accounts, preconditions, and off-limits actions in a single upfront round.
- **Run autonomously end-to-end**: Once confirmed, execution runs cleanly without constant pop-up interruptions; on irreversible blockers or crashes, TEA preserves factual evidence and continues remaining testable items or closes cleanly.
- **Evidence-first delivery &amp; incremental archiving**: Timelines, screenshots, UI trees, and crash logs stay preserved in `runs/`, verified pages and constraints sync into the App Archive, and newly discovered domain terms or rule conflicts are batched once at delivery for sign-off.

---

## App Archiving

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/archive-en-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/archive-en-light.svg" />
    <img src="docs/assets/archive-en-light.svg" alt="App Archiving (App Map): Markdown Wikilink graph, spatial wireframes, and reuse loop" width="100%" />
  </picture>
</p>

Every App Archive is stored as plain Markdown and Wikilinks that open directly in Obsidian's graph view with zero vendor lock-in. Screen routing (`pages/`), attached local feature panels (`features/`), and the lazily-created domain contract layer (`domain/`) stay cleanly separated; each page carries a renderable HTML spatial wireframe, verified anchors, optional `## Interaction Constraints`, and an unexplored frontier, isolated from single-run records (`runs/`).

> [!TIP]
> **First-Run Note**: When testing an unfamiliar app, screen, or feature for the first time, the Agent has no prior App Archive yet and may spend a few extra turns exploring UI layouts and navigation paths. Once the run finishes, TEA automatically summarizes and archives verified screens, routes, and interaction constraints so subsequent runs reuse that archive and execute significantly faster.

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

## Quick Start

**Prerequisites**:

- **Common**: Node.js `>= 22` (optional: Python 3 for App Archive format validation)
- **Android**: `adb` (Android Platform Tools); a physical Android device with USB Debugging enabled, or a running Android emulator (no JDK or full Android SDK required)
- **iOS** *(Simulator only for now)*: macOS + Xcode &amp; iOS Simulator runtime, with a simulator running *(iOS physical device support is in development)*

> [!NOTE]
> On-device helper download and installation are handled automatically by the Agent on first run — no manual app installation, source checkout, or extra background service is required.

**1. Register the MCP server** (Cursor / Antigravity / standard MCP clients):

```json
{
  "mcpServers": {
    "tea": {
      "command": "npx",
      "args": ["-y", "tea-mcp@0.1.3"]
    }
  }
}
```

When testing **Android**, if your MCP client does not auto-detect `adb` from `PATH` or default SDK paths (or you want to specify a path explicitly), add `"env"` under `"tea"`. To enable sub-second visual locate (`tea.fastFindByImage`), add the 4 optional `JEV_*` keys as well:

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
  claude mcp add tea -- npx -y tea-mcp@0.1.3
  ```
  *(Place `-e` flags before `--`: for explicit Android `adb`, run `claude mcp add tea -e TEA_ADB=/path/to/adb -- npx -y tea-mcp@0.1.3`; for optional visual locate, also pass `-e JEV_PROVIDER=typesafe -e JEV_API_KEY=your-api-key -e JEV_BASE_URL=https://api.typesafe.ai -e JEV_MODEL=jev-latest` before `--`)*
- **VS Code**:
  ```bash
  code --add-mcp '{"name":"tea","command":"npx","args":["-y","tea-mcp@0.1.3"]}'
  ```
  *(Android with explicit `adb`: add `"env":{"TEA_ADB":"/path/to/adb"}` to the JSON object)*
- **Codex CLI** (`~/.codex/config.toml`):
  ```toml
  [mcp_servers.tea]
  command = "npx"
  args = ["-y", "tea-mcp@0.1.3"]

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
        "command": ["npx", "-y", "tea-mcp@0.1.3"]
      }
    }
  }
  ```
  *(Android with explicit `adb`: add `"environment": { "TEA_ADB": "/path/to/adb" }` under `"tea"`)*

</details>

**2. Install the matching companion skills** (upfront alignment, autonomous execution, evidence reports &amp; App Archive maintenance):

Download the matching `tea-skills-v0.1.3.zip` from [GitHub Releases](https://github.com/cipherTing/TEA/releases) and extract it into your agent's skills directory (for example `~/.claude/skills/`):

```bash
unzip tea-skills-v0.1.3.zip -d ~/.claude/skills/
```

**3. Try your first prompt** (with an Android device/emulator connected via `adb`, or an iOS Simulator running):

- **Android**:
  ```text
  Test the Settings app on my Android device: open "About phone" and verify that device information loads properly.
  ```
- **iOS**:
  ```text
  Test the Settings app on my iOS Simulator: open "General -> About" and verify that device information loads properly.
  ```
- **Audit an existing archive**:
  ```text
  Audit and organize the App Archive in this workspace: fix misplaced routes, reconcile domain terms & rules, and run validation.
  ```

*Building from source or contributing? See the [development guide](docs/development/README.md).*

---

## Workspace and Reference

<table>
<tr>
<td width="50%" valign="top">

**`runs/<run_id>/`** — *Per-run facts &amp; evidence*
- `trace.jsonl` — complete action, throttle &amp; device event log
- `shots/` &amp; `trees/` — raw screenshots &amp; UI tree snapshots
- `logs/` — Crash / ANR / Watchdog diagnostic logs
- `result.md` — structured test report with YAML metadata

</td>
<td width="50%" valign="top">

**`projects/<app>-<platform>/`** — *Reusable App Archive (OS family suffix `-android` / `-ios`)*
- `index.md` — app identity, real launch entry points &amp; optional `## Global Interaction Constraints`
- `domain/` — lazily-created domain glossary (`glossary.md`) &amp; declarative business rules (`rules.md`)
- `pages/**` — route hierarchy, HTML wireframes &amp; optional `## Interaction Constraints`
- `features/*.md` &amp; `screenshots/` — attached local panels, sections, overlays &amp; reference shots

</td>
</tr>
</table>

> [!NOTE]
> Keep test accounts in workspace-root `credentials.yaml`. Archives and reports only cite field paths (`credentials.yaml#/...`), reference shots are kept as-is, and `check_archive.py` automatically scans for accidental plaintext leaks.

<details>
<summary>Reference: 5 MCP tools &amp; <code>tea.*</code> script APIs</summary>

**MCP Tools**: `preflight` (verify helper readiness &amp; attach device) · `tea_get_api_reference` (platform API signatures &amp; orchestration patterns) · `tea_run_code` (run isolated persistent TS/JS flow) · `tea_reset` (reset script session) · `landing` (end session &amp; preserve `runs/`)

| Category | Available inside `tea_run_code` |
|---|---|
| **Session Info** | `tea.getCapabilities()` |
| **Apps &amp; Links** | `tea.listApps()`, `tea.openApp()`, `tea.openUrl()`, `tea.closeApp()` |
| **Observe &amp; Wait** | `tea.uiTree()`, `tea.findElements()`, `tea.screenshot()`, `tea.waitTransient()`, `tea.isAccessibilityReady()` *(iOS only)* |
| **Interactions** | `tea.click()`, `tea.typeText()`, `tea.setClipboard()`, `tea.scroll()`, `tea.swipe()`, `tea.pressKey()` |
| **Visual Locate** | `tea.fastFindByImage()` *(optional, requires `JEV_*`)* |
| **App Archive** | `tea.map.overview()`, `tea.map.inspect()`, `tea.map.route()` |
| **Helpers** | `parseTree(snap)`, `inspect(...values)`, `console.*`, `setTimeout` / `clearTimeout` |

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

**License**: [Apache License 2.0](LICENSE) (the third-party `WebDriverAgentLib` embedded in the iOS Helper is licensed under the [BSD-3-Clause License](https://github.com/appium/WebDriverAgent/blob/master/LICENSE), Copyright © 2015-present Facebook, Inc.)
