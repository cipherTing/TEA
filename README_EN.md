<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/banner-en-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/banner-en-light.svg" />
    <img src="docs/assets/banner-en-light.svg" alt="TEA — Test Engineer Anything" width="100%" />
  </picture>
</p>

<p align="center">
  <a href="README.md">简体中文</a> &nbsp;|&nbsp; <strong>English</strong>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js >= 22" />
  <img src="https://img.shields.io/badge/MCP_SDK-v2-0EA5E9?style=flat-square" alt="MCP SDK v2" />
  <img src="https://img.shields.io/badge/Android-Ready-10B981?style=flat-square&logo=android&logoColor=white" alt="Android Ready" />
  <img src="https://img.shields.io/badge/iOS-Ready_(macOS)-10B981?style=flat-square&logo=apple&logoColor=white" alt="iOS Ready (macOS)" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-blue?style=flat-square" alt="License: Apache-2.0" /></a>
</p>

<p align="center">
  <a href="#how-tea-works">How It Works</a> ·
  <a href="#why-tea-is-fast">Why TEA Is Fast</a> ·
  <a href="#living-app-map">App Map</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#usage-and-workspace">Usage</a>
</p>

**TEA (Test Engineer Anything)** turns any MCP-compatible AI agent (Claude Code, Cursor, Codex, Antigravity, VS Code, OpenCode) into a disciplined mobile test engineer — consulting your existing App Map first, confirming a structured test plan before touching a device, pausing to ask when blocked, delivering evidence-backed reports, and compounding every run's discoveries into a living visual App Map.

---

## How TEA Works

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/workflow-en-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/workflow-en-light.svg" />
    <img src="docs/assets/workflow-en-light.svg" alt="How TEA Works: Task, Recall, Confirm, Test, Archive" width="100%" />
  </picture>
</p>

- **Recall first, confirm before touching a device**: Before running anything, TEA checks existing App Map docs and presents a fixed 5-section test plan (goal, screens &amp; entry paths, execution &amp; checks, completion criteria, scope &amp; boundaries) and waits for your explicit approval.
- **Pause and ask on blockers**: When hitting missing permissions, wrong environment/login, dynamic OTP/CAPTCHA, or unapproved sensitive actions, TEA stops to report the exact state and asks whether you want to supplement/take over and continue or stop the run — never spinning blindly or unilaterally aborting.
- **Evidence-first delivery &amp; archive sync**: Full timelines, screenshots, UI trees, and crash logs stay preserved in `runs/`, while verified pages, routes, and lessons are synced into your reusable App Map.

---

## Why TEA Is Fast

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/run-code-en-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/run-code-en-light.svg" />
    <img src="docs/assets/run-code-en-light.svg" alt="Why TEA Is Fast — The tea_run_code Architecture" width="100%" />
  </picture>
</p>

<table>
<tr>
<td width="52%" valign="top">

**1. Agent runs a multi-step TypeScript flow (`tea_run_code`)**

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

**2. TEA returns one clear `timeline:` + selected shots**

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

---

## Living App Map

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/archive-en-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/archive-en-light.svg" />
    <img src="docs/assets/archive-en-light.svg" alt="TEA Living App Map — Principles and Architecture" width="100%" />
  </picture>
</p>

Every App Map is stored as plain Markdown and Wikilinks that open directly in Obsidian's graph view with zero vendor lock-in. Screen routing (`pages/`) and attached local feature panels (`features/`) stay cleanly orthogonal; each page carries a visual HTML spatial wireframe, verified anchors, and an unexplored frontier, while per-page tips, app-wide notes, and per-run evidence (`runs/`) each stay in their own scope so knowledge compounds without bloat.

---

## Quick Start

**Prerequisites**: Node.js `>= 22` · Android requires `adb` (no JDK or Android SDK needed); iOS (Simulator and physical devices) requires macOS + Xcode (first-time iOS Helper builds automatically fetch and cache pinned `appium/WebDriverAgent`, or use `TEA_WDA_DIR` offline; real devices also require a local signing certificate and `.mobileprovision`; optional: Python 3 for archive validation)

> [!NOTE]
> `tea-mcp` bundles the signed Android Helper APK. Run `node <tea_skill_dir>/scripts/setup-helper.mjs --platform <platform>` (`skills/tea/scripts/setup-helper.mjs` in a repo checkout) whenever installing, building, re-signing, or upgrading the helper with live progress; `preflight` stays lightweight and only verifies readiness and attaches.

**1. Register the MCP server** (Cursor / Antigravity / standard MCP clients):

```json
{
  "mcpServers": {
    "tea": {
      "command": "npx",
      "args": ["-y", "tea-mcp@0.1.1"],
      "env": {
        "TEA_ADB": "/path/to/adb",
        "JEV_PROVIDER": "typesafe",
        "JEV_API_KEY": "your-api-key",
        "JEV_BASE_URL": "https://api.typesafe.ai",
        "JEV_MODEL": "jev-latest"
      }
    }
  }
}
```

| Variable | Required | Description |
|---|---|---|
| `TEA_ADB` | Android only | Path to local `adb` binary (e.g. macOS `/Users/<you>/Library/Android/sdk/platform-tools/adb`); omit for iOS-only setups |
| `JEV_PROVIDER` | No | Visual locate provider (`typesafe` for System One format; `openrouter` also supported) — omit all 4 `JEV_*` keys if you don't need `tea.fastFindByImage` |
| `JEV_API_KEY` | No | Visual locate API key (provide together with the other 3 `JEV_*` keys when enabling `tea.fastFindByImage`) |
| `JEV_BASE_URL` | No | Endpoint URL (`https://api.typesafe.ai` for System One; `https://openrouter.ai` for OpenRouter) |
| `JEV_MODEL` | No | Model name (`jev-latest` for System One; `typesafe/jev-latest` for OpenRouter) |

*See [storage &amp; configuration](docs/development/storage.md) for optional iOS Simulator and real-device environment variables (`TEA_IOS_HELPER_CACHE_DIR`, `TEA_IOS_HELPER_DIR`, `TEA_WDA_CACHE_DIR`, `TEA_WDA_DIR`, `TEA_IOS_HELPER_IPA`, `TEA_IOS_PROVISIONING_PROFILE`, `TEA_IOS_DEVICE_LAUNCH_MODE`).*

<details>
<summary>Other MCP clients (Claude Code, VS Code, Codex CLI, OpenCode)</summary>

- **Claude Code**:
  ```bash
  claude mcp add tea -e TEA_ADB=/path/to/adb -- npx -y tea-mcp@0.1.1
  ```
  *(Optional: to enable visual locate, append `-e JEV_PROVIDER=typesafe -e JEV_API_KEY=your-api-key -e JEV_BASE_URL=https://api.typesafe.ai -e JEV_MODEL=jev-latest`)*
- **VS Code**:
  ```bash
  code --add-mcp '{"name":"tea","command":"npx","args":["-y","tea-mcp@0.1.1"],"env":{"TEA_ADB":"/path/to/adb"}}'
  ```
- **Codex CLI** (`~/.codex/config.toml`):
  ```toml
  [mcp_servers.tea]
  command = "npx"
  args = ["-y", "tea-mcp@0.1.1"]

  [mcp_servers.tea.env]
  TEA_ADB = "/path/to/adb"
  # Optional visual locate (System One format):
  # JEV_PROVIDER = "typesafe"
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
        "command": ["npx", "-y", "tea-mcp@0.1.1"],
        "environment": {
          "TEA_ADB": "/path/to/adb"
        }
      }
    }
  }
  ```

</details>

**2. Install the matching companion skills** (plan confirmation gate, blocker handoff, test reports &amp; App Map maintenance):

Download the matching `tea-skills-v0.1.1.zip` from [GitHub Releases](https://github.com/cipherTing/TEA/releases) and extract `tea/` and `tea-archive/` into your agent's skills directory (for example `~/.claude/skills/`):

```bash
unzip tea-skills-v0.1.1.zip -d ~/.claude/skills/
```

<details>
<summary>Build from source (for contributors)</summary>

Requires Node.js `>= 22`, JDK 17, and Android SDK (iOS requires macOS + Xcode; iOS build scripts automatically run `ensure-wda.sh` to fetch and cache pinned `appium/WebDriverAgent` `v16.15.3` under `~/.TEA/cache/WebDriverAgent/v16.15.3`, or set `TEA_WDA_DIR=/path/to/WebDriverAgent` for offline builds):

```bash
git clone https://github.com/cipherTing/TEA.git && cd TEA
npm install && npm run build
cd apps/android-helper && ./gradlew assembleRelease && cd ../..
# Optional (macOS, for iOS Simulator): build the simulator Helper (runs ensure-wda.sh automatically)
# bash apps/ios-helper/scripts/build-simulator.sh
# Optional (macOS, for iOS real devices): build the unsigned arm64 Helper .ipa (runs ensure-wda.sh automatically)
# bash apps/ios-helper/scripts/build-device-unsigned.sh
npm link --workspace=tea-mcp
cp -R skills/tea skills/tea-archive ~/.claude/skills/
```

Once linked, set `"command": "tea-mcp"` (and omit `"args"`) in your MCP config to run your local build.

</details>

**3. Try your first prompt** (with an Android device or emulator connected via `adb`):

```text
Test the Settings app on my Android phone: open "About phone" and verify that device information loads properly.
```

To audit or tidy an existing App Map directly, just ask in plain language:

```text
Audit and organize the App Map in this workspace: fix misplaced routes, group notes by scope, and run validation.
```

---

## Usage and Workspace

### Companion Skills

| Skill | Responsibility |
|---|---|
| [`skills/tea`](skills/tea/SKILL.md) | Drives devices for test execution, bug reproduction, and exploration: queries the App Map first, confirms a fixed 5-section plan, pauses to ask on blockers, captures zero-cost milestone shots, delivers factual reports, and triggers post-run archive updates |
| [`skills/tea-archive`](skills/tea-archive/SKILL.md) | Builds and maintains the App Map: two-layer routing, visual HTML wireframes, per-page vs app-wide note scoping, atomic `--move` refactors, and `check_notes.py` validation |

### Workspace Outputs &amp; Credential Safety

<table>
<tr>
<td width="50%" valign="top">

**`runs/<run_id>/`** — *Per-run test records*
- `trace.jsonl` — complete action, throttle &amp; event timeline
- `shots/` &amp; `trees/` — raw screenshots &amp; UI tree snapshots
- `logs/` — Crash / ANR / Watchdog diagnostic logs
- `result.md` — structured test report with YAML metadata

</td>
<td width="50%" valign="top">

**`projects/<app>-<platform>/`** — *Reusable App Map (OS family suffix `-android` / `-ios`; iOS Simulator &amp; Device share `-ios`)*
- `index.md` — app identity &amp; real launch entry points
- `pages/**` — route hierarchy, HTML wireframes &amp; per-page tips
- `features/*.md` — attached local panels, sections &amp; overlays
- `notes/general.md` &amp; `screenshots/` — app-wide rules &amp; masked shots

</td>
</tr>
</table>

> [!NOTE]
> Keep test accounts in workspace-root `credentials.yaml`. Archives, notes, and reports only cite field paths (`credentials.yaml#/...`), mask sensitive regions in reference shots, and are checked automatically by `check_notes.py` for accidental plaintext leaks.

### Platform Support

| Platform | Runtime `platform` | Status | Notes |
|---|---|---|---|
| **Android** | `android` | ![Ready](https://img.shields.io/badge/Ready-10B981?style=flat-square) | API 26+, bundled signed Helper APK installed/upgraded via `setup-helper.mjs` and attached by lightweight `preflight` |
| **iOS Simulator** | `ios-simulator` | ![Ready](https://img.shields.io/badge/Ready-10B981?style=flat-square) | macOS + Xcode, built &amp; pre-installed via `setup-helper.mjs` (auto-fetches cached `WebDriverAgentLib`, source-hash cached) and launched by lightweight `preflight` (shares `-ios` App Maps with real devices) |
| **iOS Device** | `ios-device` | ![Ready](https://img.shields.io/badge/Ready-10B981?style=flat-square) | macOS + Xcode, bottom-up in-place re-signed &amp; installed via `setup-helper.mjs` from unsigned `arm64` `.ipa` (embedding `WebDriverAgentLib`) + `.mobileprovision`, then attached by read-only `preflight` over pure Node.js `usbmuxd` and `xcrun devicectl` (shares `-ios` App Maps with simulators) |

<details>
<summary>Reference: 5 MCP tools &amp; <code>tea.*</code> script APIs</summary>

**MCP Tools**: `preflight` (verify helper readiness &amp; attach device) · `tea_get_api_reference` (platform API signatures &amp; idiomatic orchestration patterns) · `tea_run_code` (run TS/JS test flow) · `tea_reset` (reset script session) · `landing` (end session &amp; preserve `runs/`)

| Category | Available inside `tea_run_code` |
|---|---|
| **Session Info** | `tea.getCapabilities()` |
| **Apps &amp; Links** | `tea.listApps()`, `tea.openApp()`, `tea.openUrl()`, `tea.closeApp()` |
| **Observe &amp; Wait** | `tea.uiTree()`, `tea.findElements()`, `tea.screenshot()`, `tea.waitTransient()`, `tea.isAccessibilityReady()` *(iOS only)* |
| **Interactions** | `tea.click()`, `tea.typeText()`, `tea.setClipboard()`, `tea.swipe()`, `tea.pressKey()` |
| **Visual Locate** | `tea.fastFindByImage()` *(optional, requires `JEV_*`)* |
| **App Map Queries** | `tea.map.overview()`, `tea.map.inspect()`, `tea.map.route()` |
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

**Acknowledgments**: Special thanks to **DSH's CUA (Computer Use Agent)** for inspiring TEA's `run_code` script orchestration and selective `inspect(...)` workflow, and to **Appium [WebDriverAgent](https://github.com/appium/WebDriverAgent)**, whose `WebDriverAgentLib` is fetched at build time via `ensure-wda.sh` and embedded into the iOS Helper (not vendored in this repository; `FBWebServer` is not started).

**License**: [Apache License 2.0](LICENSE) (the third-party `WebDriverAgentLib` fetched and linked when building the iOS Helper is licensed under the [BSD-3-Clause License](https://github.com/appium/WebDriverAgent/blob/master/LICENSE), Copyright © 2015-present Facebook, Inc.)
