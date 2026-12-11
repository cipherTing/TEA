<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/banner-zh-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/banner-zh-light.svg" />
    <img src="docs/assets/banner-zh-light.svg" alt="TEA — Test Engineer Anything" width="100%" />
  </picture>
</p>

<p align="center">
  <strong>简体中文</strong> &nbsp;|&nbsp; <a href="README_EN.md">English</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js >= 22" />
  <img src="https://img.shields.io/badge/MCP_SDK-v2-0EA5E9?style=flat-square" alt="MCP SDK v2" />
  <img src="https://img.shields.io/badge/Android-已可用-10B981?style=flat-square&logo=android&logoColor=white" alt="Android 已可用" />
  <img src="https://img.shields.io/badge/iOS-已可用_(macOS)-10B981?style=flat-square&logo=apple&logoColor=white" alt="iOS 已可用 (macOS)" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-blue?style=flat-square" alt="License: Apache-2.0" /></a>
</p>

<p align="center">
  <a href="#tea-如何工作">工作流程</a> ·
  <a href="#为什么-tea-这么快">为什么这么快</a> ·
  <a href="#越测越懂你的-app-档案">App 档案</a> ·
  <a href="#安装与上手">安装与上手</a> ·
  <a href="#日常使用与工作区">日常使用</a>
</p>

**TEA（Test Engineer Anything）** 让任意支持 MCP 的 AI Agent（Claude Code、Cursor、Codex、Antigravity、VS Code、OpenCode）像真实移动端测试工程师一样工作——开测前先查阅已有应用档案、与你对齐测试方案后再动手，执行中遇阻主动暂停沟通，测完后输出带实证的测试报告并把新认识持续沉淀成可视化 App 档案。

---

## TEA 如何工作

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/workflow-zh-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/workflow-zh-light.svg" />
    <img src="docs/assets/workflow-zh-light.svg" alt="TEA 如何工作：下达任务、查阅档案、确认方案、执行测试、输出归档" width="100%" />
  </picture>
</p>

- **先查档案，确认才动手**：动手前先查已有页面地图与避坑笔记，按统一 5 要素格式输出本轮测试方案（目标、涉及页面与入口、执行与核对、完成标准、范围与禁区），获得你明确确认前绝不操作设备。
- **遇阻暂停，不盲试不擅停**：运行中碰到权限、账号、环境、动态验证码或未放行的敏感操作，立即停下来同步现场，由你决定补充接管继续还是终止本轮，不死循环盲试也不擅自判阻塞收场。
- **实证交付，顺手沉淀档案**：全程保留时间线、截图、界面树与崩溃日志，交付基于实测事实的报告，并把本轮新页面、路由变化与注意点同步更新进应用档案。

---

## 为什么 TEA 这么快

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/run-code-zh-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/run-code-zh-light.svg" />
    <img src="docs/assets/run-code-zh-light.svg" alt="为什么 TEA 这么快 — tea_run_code 执行架构" width="100%" />
  </picture>
</p>

<table>
<tr>
<td width="52%" valign="top">

**1. Agent 在 `tea_run_code` 中编排一段连贯操作**

```ts
await tea.openApp("com.example.shop");
await tea.click({ matchText: "保存", timeoutMs: 2500 });
const toast = await tea.waitTransient({ matchText: "已保存" });

const snap = await tea.uiTree();
const badges = parseTree(snap)
  .filter((n) => n.id?.includes("badge"))
  .map((n) => n.text);

const shot = await tea.screenshot();
inspect({ toast, badges }, shot);
```

</td>
<td width="48%" valign="top">

**2. TEA 返回清晰时间线与按需选中的截图**

```text
status: ok (2.4s)

timeline:
   +0.0s  >>> openApp("com.example.shop")  ok 0.5s
   +0.5s  >>> click(text="保存")           ok 0.2s
   +0.8s  toast                            "已保存"
   +0.8s  waitTransient                    matched toast "已保存"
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

## 越测越懂你的 App 档案

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/archive-zh-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/archive-zh-light.svg" />
    <img src="docs/assets/archive-zh-light.svg" alt="越测越懂你的 App 档案（App Map）原理与理念" width="100%" />
  </picture>
</p>

App 档案以纯 Markdown 与 Wikilink 保存，可直接用 Obsidian 打开成可交互的知识图谱，零私有格式锁定。页面路由主干（`pages/`）与局部功能叶子（`features/`）两层正交，每页自带可渲染的 HTML 空间线框、定位锚点与未探索前沿；单页坑留在页内、全应用规律归入通用笔记，并与单次运行的动态记录（`runs/`）严格隔离，让每一轮测试都成为下一轮的起点。

---

## 安装与上手

**环境要求**：Node.js `>= 22` · Android 需 `adb`（无需安装 JDK 或 Android SDK）；iOS（模拟器与真机）需 macOS + Xcode（首次源码构建 iOS Helper 会自动拉取并缓存固定版本 `appium/WebDriverAgent`，离线可通过 `TEA_WDA_DIR` 指定本地副本；真机另需本机签名证书与 `.mobileprovision`；可选：Python 3，用于运行档案校验脚本）

> [!NOTE]
> `tea-mcp` 已内置签名后的 Android Helper APK；首次为设备准备或升级三端 Helper（Android / iOS 模拟器 / iOS 真机）时，运行 `node <tea_skill_dir>/scripts/setup-helper.mjs --platform <platform>`（源码仓库内路径为 `skills/tea/scripts/setup-helper.mjs`）即可查看实时进度并完成构建/重签/安装，`preflight` 保持轻量化校验与连接。

**1. 注册 MCP 服务**（Cursor / Antigravity / 标准 MCP 客户端）：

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

| 环境变量 | 必填 | 说明 |
|---|---|---|
| `TEA_ADB` | Android 必填 | 本机 `adb` 可执行文件路径（如 macOS `/Users/<用户名>/Library/Android/sdk/platform-tools/adb`）；仅测试 iOS 时可省略 |
| `JEV_PROVIDER` | 否 | 视觉定位服务商（按 System One 格式填 `typesafe`，亦支持 `openrouter`）；不用 `tea.fastFindByImage` 时可删除 4 个 `JEV_*` 字段 |
| `JEV_API_KEY` | 否 | 视觉定位服务 API 密钥（启用 `tea.fastFindByImage` 时与其余 3 项一起填写） |
| `JEV_BASE_URL` | 否 | 服务地址（System One 格式填 `https://api.typesafe.ai`；OpenRouter 填 `https://openrouter.ai`） |
| `JEV_MODEL` | 否 | 模型名称（System One 格式填 `jev-latest`；OpenRouter 填 `typesafe/jev-latest`） |

*iOS 模拟器与真机可选环境变量（`TEA_IOS_HELPER_CACHE_DIR`、`TEA_IOS_HELPER_DIR`、`TEA_WDA_CACHE_DIR`、`TEA_WDA_DIR`、`TEA_IOS_HELPER_IPA`、`TEA_IOS_PROVISIONING_PROFILE`、`TEA_IOS_DEVICE_LAUNCH_MODE`）及自动探测规则见 [工作目录与运行配置](docs/development/storage.md)。*

<details>
<summary>其他客户端配置（Claude Code、VS Code、Codex CLI、OpenCode）</summary>

- **Claude Code**：
  ```bash
  claude mcp add tea -e TEA_ADB=/path/to/adb -- npx -y tea-mcp@0.1.1
  ```
  *（可选：如需启用视觉定位，追加 `-e JEV_PROVIDER=typesafe -e JEV_API_KEY=your-api-key -e JEV_BASE_URL=https://api.typesafe.ai -e JEV_MODEL=jev-latest`）*
- **VS Code**：
  ```bash
  code --add-mcp '{"name":"tea","command":"npx","args":["-y","tea-mcp@0.1.1"],"env":{"TEA_ADB":"/path/to/adb"}}'
  ```
- **Codex CLI**（`~/.codex/config.toml`）：
  ```toml
  [mcp_servers.tea]
  command = "npx"
  args = ["-y", "tea-mcp@0.1.1"]

  [mcp_servers.tea.env]
  TEA_ADB = "/path/to/adb"
  # 以下为可选视觉定位配置（System One 格式）：
  # JEV_PROVIDER = "typesafe"
  # JEV_API_KEY = "your-api-key"
  # JEV_BASE_URL = "https://api.typesafe.ai"
  # JEV_MODEL = "jev-latest"
  ```
- **OpenCode**（`opencode.json`）：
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

**2. 安装同版本配套 Skills**（开启方案确认门、遇阻暂停协商、测试报告模板与 App 档案维护）：

前往 [GitHub Releases](https://github.com/cipherTing/TEA/releases) 下载对应版本的 `tea-skills-v0.1.1.zip`，解压其中的 `tea/` 与 `tea-archive/` 到你的 Agent Skills 目录（例如 `~/.claude/skills/`）：

```bash
unzip tea-skills-v0.1.1.zip -d ~/.claude/skills/
```

<details>
<summary>从源码构建（面向开发者）</summary>

需要 Node.js `>= 22`、JDK 17 与 Android SDK（iOS 需 macOS + Xcode；构建脚本会自动运行 `ensure-wda.sh` 拉取并缓存固定版本 `appium/WebDriverAgent` `v16.15.3` 至 `~/.TEA/cache/WebDriverAgent/v16.15.3`，离线可设 `TEA_WDA_DIR=/path/to/WebDriverAgent`）：

```bash
git clone https://github.com/cipherTing/TEA.git && cd TEA
npm install && npm run build
cd apps/android-helper && ./gradlew assembleRelease && cd ../..
# 可选（macOS，如需 iOS 模拟器）：构建模拟器 Helper（自动执行 ensure-wda.sh）
# bash apps/ios-helper/scripts/build-simulator.sh
# 可选（macOS，如需 iOS 真机）：构建未签名 arm64 Helper .ipa（自动执行 ensure-wda.sh）
# bash apps/ios-helper/scripts/build-device-unsigned.sh
npm link --workspace=tea-mcp
cp -R skills/tea skills/tea-archive ~/.claude/skills/
```

链接完成后，在 MCP 配置中将 `"command"` 改为 `"tea-mcp"`（移除 `"args"`）即可使用本地构建版本。

</details>

**3. 发出第一条指令**（Android 真机或模拟器已通过 `adb` 连接）：

```text
帮我测一下手机系统设置里的「关于手机」页面，确认能正常打开并显示设备信息。
```

如果是已有项目档案想集中整理路由、补厚线框或归类笔记，直接用自然语言让 Agent 调用 `tea-archive` 整理即可：

```text
帮我巡检并整理当前工作区的 App 档案，修正错挂路由、归类笔记并跑完格式校验。
```

---

## 日常使用与工作区

### 配套 Skills 分工

| Skill | 职责 |
|---|---|
| [`skills/tea`](skills/tea/SKILL.md) | 驱动设备执行测试、复现问题与界面探索：先查图谱并输出固定 5 字段方案等你确认、执行中遇阻先停下询问、关键节点零成本留证，收尾交付实测报告并触发档案复盘 |
| [`skills/tea-archive`](skills/tea-archive/SKILL.md) | 维护与整理 App 档案：两层路由拓扑、HTML 空间线框示范、单页 `## 测试注意` 与 `notes/general.md` 作用域分流，以及 `check_notes.py` 原子迁移（`--move`）与格式校验 |

### 工作区产出与凭据边界

<table>
<tr>
<td width="50%" valign="top">

**`runs/<run_id>/`** — *单次测试事实与证据*
- `trace.jsonl` — 全链路操作、节流与设备事件日志
- `shots/` 与 `trees/` — 实拍截图与界面树快照
- `logs/` — Crash / ANR / Watchdog 诊断日志
- `result.md` — 带 YAML 元数据的结构化测试报告

</td>
<td width="50%" valign="top">

**`projects/<app>-<platform>/`** — *长期复用的 App 档案（按 OS 家族使用 `-android` / `-ios`，iOS 模拟器与真机共享 `-ios`）*
- `index.md` — 应用身份与真实启动入口
- `pages/**` — 页面路由树、HTML 空间线框与单页 `## 测试注意`
- `features/*.md` — 依附宿主页的局部面板、分区与浮层
- `notes/general.md` 与 `screenshots/` — 全应用规律与脱敏参考图

</td>
</tr>
</table>

> [!NOTE]
> 测试账号与密码统一存放在工作区根目录的 `credentials.yaml` 中；档案、笔记与报告里只写 `credentials.yaml#/...` 字段引用，截图含敏感信息须先遮盖，并由 `check_notes.py` 自动反查明文凭据防线。

### 平台支持

| 平台 | 运行时 `platform` | 状态 | 说明 |
|---|---|---|---|
| **Android** | `android` | ![已可用](https://img.shields.io/badge/已可用-10B981?style=flat-square) | API 26+，内置签名 Helper APK，通过 `setup-helper.mjs` 安装/升级、`preflight` 轻量校验连接 |
| **iOS 模拟器** | `ios-simulator` | ![已可用](https://img.shields.io/badge/已可用-10B981?style=flat-square) | macOS + Xcode，经 `setup-helper.mjs` 自动拉取缓存 `WebDriverAgentLib` 并按源码哈希构建预装至目标模拟器、`preflight` 轻量拉起 XCTest Runner（与真机共享 `-ios` 档案） |
| **iOS 真机** | `ios-device` | ![已可用](https://img.shields.io/badge/已可用-10B981?style=flat-square) | macOS + Xcode，经 `setup-helper.mjs` 基于内嵌 `WebDriverAgentLib` 的未签名 `arm64` `.ipa` 与 `.mobileprovision` 由内向外原地重签并装机，`preflight` 只读校验后经纯 Node.js `usbmuxd` 转发与 `xcrun devicectl` 拉起（与模拟器共享 `-ios` 档案） |

<details>
<summary>速查手册：5 个 MCP 工具与 <code>tea.*</code> 脚本 API</summary>

**MCP 工具**：`preflight`（校验 Helper 就绪并连接设备）· `tea_get_api_reference`（获取平台 API 手册与通用编排模式）· `tea_run_code`（运行 TS/JS 测试脚本）· `tea_reset`（重置脚本环境）· `landing`（结束会话并完整保留 `runs/`）

| 分类 | `tea_run_code` 内部可用方法 |
|---|---|
| **会话信息** | `tea.getCapabilities()` |
| **应用与链接** | `tea.listApps()`、`tea.openApp()`、`tea.openUrl()`、`tea.closeApp()` |
| **观察与等待** | `tea.uiTree()`、`tea.findElements()`、`tea.screenshot()`、`tea.waitTransient()`、`tea.isAccessibilityReady()` *（仅 iOS）* |
| **交互操作** | `tea.click()`、`tea.typeText()`、`tea.setClipboard()`、`tea.swipe()`、`tea.pressKey()` |
| **视觉定位** | `tea.fastFindByImage()` *（可选，需配置 `JEV_*`）* |
| **档案查询** | `tea.map.overview()`、`tea.map.inspect()`、`tea.map.route()` |
| **辅助函数** | `parseTree(snap)`、`inspect(...values)`、`console.*`、`setTimeout` / `clearTimeout` |

</details>

<details>
<summary>整体结构图</summary>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-zh-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/architecture-zh-light.svg" />
    <img src="docs/assets/architecture-zh-light.svg" alt="TEA 整体结构" width="100%" />
  </picture>
</p>

</details>

---

**致谢**：特别感谢 **DSH 的 CUA（Computer Use Agent）** 项目，TEA 的 `run_code` 脚本编排与按需 `inspect(...)` 工作流深受其启发；同时感谢 **Appium [WebDriverAgent](https://github.com/appium/WebDriverAgent)** 项目，iOS Helper 构建期通过 `ensure-wda.sh` 按固定版本拉取并内嵌其 `WebDriverAgentLib`（不向本仓库提交源码，也不启动 `FBWebServer`）。

**开源协议**：[Apache License 2.0](LICENSE)（iOS Helper 构建期按需拉取链接的第三方组件 `WebDriverAgentLib` 采用 [BSD-3-Clause](https://github.com/appium/WebDriverAgent/blob/master/LICENSE) 协议，Copyright © 2015-present Facebook, Inc.）
