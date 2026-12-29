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
  <a href="#why-tea-is-fast">Why It's Fast</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#optional-qa-workflow--app-archiving">QA &amp; Archiving</a> ·
  <a href="#platform-support">Platform Support</a> ·
  <a href="#workspace-and-reference">Workspace &amp; Reference</a>
</p>

**TEA (Test Engineer Anything)** is a **standalone** mobile AI testing MCP for Android and iOS. It frees Claude Code, Cursor, Codex, Antigravity, VS Code, and OpenCode from slow tap-screenshot-wait loops — run multi-step flows, waits, assertions, and evidence capture inside a single batched script turn.

- **Use `tea-mcp` on its own**: Zero extra dependencies to drive devices, execute batched scripts, and preserve full `runs/` evidence.
- **Layer Skills when you need them (optional)**: Add `tea` for a guided QA collaboration workflow and structured reports; add `tea-archive` to query, maintain, and validate reusable App Archives offline.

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

**1. Open a product from the list and verify its detail heading**

```ts
const snap = await tea.uiTree();
const items = snap.filter(n => n.text === "Blue mug");
if (items.length !== 1 || !items[0].ref || items[0].disabled) {
  inspect(items.map(n => [n.tag, n.bounds?.center]));
} else {
  await items[0].click();
  const heading = await tea.waitFor(s => {
    const hits = s.filter(n =>
      n.id === "detail_title" && n.text === "Blue mug"
    );
    return hits.length === 1 ? hits[0] : null;
  }, { timeoutMs: 3000 });
  if (heading) inspect(heading.text);
  else inspect("Detail title missing", await tea.screenshot());
}
```

</td>
<td width="48%" valign="top">

**2. Example timeline for a successful run**

```text
status: ok (0.9s)

timeline:
   +0.0s  uiTree     runs/.../trees/0001-uitree.txt (32 lines)  0.2s
   +0.2s  >>> click("@7k2mpq")  ok 0.3s
   +0.5s  waitFor    matched (polls=2)  0.4s
   +0.9s  inspect    Blue mug
```

</td>
</tr>
</table>

---

## Quick Start

### Core: `tea-mcp` alone (ready to test apps)

**Prerequisites**:

- **Node.js** `>= 22` *(no Python required)*
- **Android**: `adb` (Android Platform Tools); a physical device with USB Debugging enabled, or a running emulator *(no JDK or full Android SDK required)*
- **iOS** *(Simulator only for now)*: macOS + Xcode &amp; iOS Simulator runtime, with a simulator booted *(physical device support is in development)*

> [!NOTE]
> `tea-mcp` bundles the Android and iOS Simulator helpers. On first run or upgrade, if `preflight` returns `helper_setup_required`, run the built-in `setup` command — e.g. `npx -y tea-mcp@0.2.0 setup --platform android` (or `--platform ios-simulator`; add `--device <id>` when multiple devices are connected) — then retry `preflight`.

**Register the MCP server** (Cursor / Antigravity / standard MCP clients):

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

**Try your first prompt**:

- **Android**:
  ```text
  Test the Settings app on my Android device: open "About phone" and verify that device information loads properly.
  ```
- **iOS Simulator**:
  ```text
  Test the Settings app on my iOS Simulator: open "General -> About" and verify that device information loads properly.
  ```

### Optional: Companion Skills

Both skills are **decoupled and optional** — `tea-mcp` runs cleanly with neither installed:

- **`tea`** — Lightweight QA collaboration guide: upfront scope &amp; risk alignment, baseline/neighbor checks, and structured `result.md` reports.
- **`tea-archive`** — App Archive toolkit: zero-dependency Python 3.9+ CLI to query, maintain, and validate `projects/` knowledge graphs offline (no device or MCP server needed).

Download the matching `tea-skills-v0.2.0.zip` from [GitHub Releases](https://github.com/cipherTing/TEA/releases) and extract it into your agent's skills directory (for example `~/.claude/skills/`):

```bash
unzip tea-skills-v0.2.0.zip -d ~/.claude/skills/
```

Query existing archives offline from your test workspace (Python 3.9+ stdlib only):

```bash
python3 ~/.claude/skills/tea-archive/scripts/check_archive.py --overview
# Search nodes: --inspect --query Settings
# Plan a route: --route --from Home --to Settings
# Multiple projects: --project <directory-name>
```

Or ask your agent to tidy an archive:

```text
Audit and organize the App Archive in this workspace: fix misplaced routes, reconcile domain terms & rules, and run validation.
```

---

## Optional: QA Workflow & App Archiving

*The loop below kicks in when you install the optional `tea` and `tea-archive` skills.*

### QA Collaboration Workflow (`tea`)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/workflow-en-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/workflow-en-light.svg" />
    <img src="docs/assets/workflow-en-light.svg" alt="TEA Collaboration Workflow: Task, Recall Archive, Confirm Plan, Batch Execute, Report & Archive" width="100%" />
  </picture>
</p>

- **Recall first, align once upfront**: Before touching a device, TEA reads existing App Archives, domain rules, and `credentials.yaml`, then confirms scope, accounts, preconditions, and off-limits actions in a single round.
- **Stay steady with minimal interruptions**: Keeps baselines and checks neighboring controls; on hard blockers or crashes, preserves evidence and finishes remaining testable items or closes cleanly.
- **Evidence-backed reports &amp; batched sign-off**: Writes `result.md` strictly from `runs/` facts, hands verified updates to `tea-archive`, and batches any new domain terms or rule conflicts at delivery.

### App Archiving (`tea-archive`)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/archive-en-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/archive-en-light.svg" />
    <img src="docs/assets/archive-en-light.svg" alt="App Archiving (App Map): Markdown Wikilink graph, spatial wireframes, and reuse loop" width="100%" />
  </picture>
</p>

Every App Archive is plain Markdown and Wikilinks that open directly in Obsidian's graph view with zero vendor lock-in. Route trees (`pages/`), attached local panels (`features/`), and the lazily-created domain layer (`domain/`) stay cleanly separated; each page carries an HTML spatial wireframe, verified anchors, optional `## Interaction Constraints`, and an unexplored frontier, isolated from single-run records (`runs/`).

> [!TIP]
> **First-Run Note**: On an unfamiliar app or screen without an archive yet, the agent spends a few extra turns exploring layout and entry paths. Once the run completes, verified screens, routes, and gotchas are saved to the archive so future runs reuse them and finish much faster.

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
- Written when using the **`tea` skill**:
  - `result.md` — structured test report with YAML metadata

</td>
<td width="50%" valign="top">

**`projects/<app>-<platform>/`** — *Reusable App Archive*<br />
*Queried, maintained &amp; validated offline by **`tea-archive`** (OS suffix `-android` / `-ios`)*
- `index.md` — app identity, launch entries &amp; optional `## Global Interaction Constraints`
- `domain/` — lazily-created glossary (`glossary.md`) &amp; business rules (`rules.md`)
- `pages/**` — route hierarchy, HTML wireframes &amp; optional `## Interaction Constraints`
- `features/*.md` &amp; `screenshots/` — attached panels, sections, overlays &amp; reference shots

</td>
</tr>
</table>

> [!NOTE]
> Store test accounts in workspace-root `credentials.yaml`. Archives and reports only reference field paths (`credentials.yaml#/...`), reference shots are kept as-is, and `check_archive.py` automatically scans for plaintext credential leaks.

<details>
<summary>Reference: 4 MCP tools &amp; <code>tea.*</code> script APIs</summary>

**MCP Tools**: `preflight` (start a fresh runtime &amp; attach device) · `tea_get_api_reference` (platform API signatures &amp; orchestration patterns) · `tea_run_code` (run TS/JS with session-scoped bindings) · `landing` (end session &amp; preserve `runs/`)

| Category | Available inside `tea_run_code` |
|---|---|
| **Session Info** | `tea.getCapabilities()` |
| **Apps &amp; Links** | `tea.listApps()`, `tea.openApp()`, `tea.openUrl()`, `tea.closeApp()` |
| **Observe &amp; Wait** | `tea.uiTree()`, `tea.screenshot()`, `tea.waitFor()`, `tea.waitForPage()` *(Android only)*, `tea.waitTransient()`, `tea.sleep()`, `tea.isAccessibilityReady()` *(iOS only)* |
| **Nodes &amp; positions** | Use `snap.filter(n => n.bounds?.contains([x, y]))` to list nodes covering a point in the snapshot. Once you identify the target, use `await node.click()`. |
| **Interactions** | `tea.click(point)`, `tea.typeText()`, `tea.setClipboard()`, `tea.scroll()`, `tea.swipe()`, `tea.drag()`, `tea.pressKey()` |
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
