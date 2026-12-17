<p align="center">
  <img src="docs/assets/banner-zh.png" alt="TEA — 移动端 AI 测试 MCP" width="100%" />
</p>

<p align="center">
  <strong>简体中文</strong> &nbsp;|&nbsp; <a href="README_EN.md">English</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22-2E2B27?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js >= 22" />
  <img src="https://img.shields.io/badge/MCP_SDK-v2-2E2B27?style=flat-square" alt="MCP SDK v2" />
  <img src="https://img.shields.io/badge/Android-已可用-24B463?style=flat-square&logo=android&logoColor=white" alt="Android 已可用" />
  <img src="https://img.shields.io/badge/iOS-暂只支持模拟器_(macOS)-D97706?style=flat-square&logo=apple&logoColor=white" alt="iOS 暂只支持模拟器 (macOS)" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-475569?style=flat-square" alt="License: Apache-2.0" /></a>
</p>

<p align="center">
  <a href="#为什么-tea-这么快">为什么这么快</a> ·
  <a href="#核心工作流">核心工作流</a> ·
  <a href="#app-档案归档">App 档案归档</a> ·
  <a href="#平台支持">平台支持</a> ·
  <a href="#快速上手">快速上手</a> ·
  <a href="#工作区与参考">工作区与参考</a>
</p>

**TEA（Test Engineer Anything）** 是面向 Android 与 iOS 的**移动端 AI 测试 MCP**，让 Claude Code、Cursor、Codex、Antigravity、VS Code、OpenCode 等 AI Agent 告别传统“一步一截图一等待”的慢回合——通过单轮多步脚本编排快速完成复杂业务测试，开测前对齐方案、测完后交付带实证的测试报告，并将验证过的页面结构与交互经验持续归档为可复用的 **App 档案（App Map）**。

---

## 为什么 TEA 这么快

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/run-code-zh-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/run-code-zh-light.svg" />
    <img src="docs/assets/run-code-zh-light.svg" alt="为什么 TEA 这么快：tea_run_code 多步批量编排 vs 传统单步工具 MCP" width="100%" />
  </picture>
</p>

<table>
<tr>
<td width="52%" valign="top">

**1. Agent 在 `tea_run_code` 中编排连贯操作与校验**

```ts
await tea.openApp("com.example.shop");
await tea.click({ matchText: "保存" });
const toast = await tea.waitTransient({ matchText: "已保存" });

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

**2. TEA 返回单条时间线与按需选中的截图**

```text
status: ok (2.6s)

timeline:
   +0.0s  >>> openApp(com.example.shop)  ok 0.5s
   +0.5s  >>> click(text="保存")         ok 0.2s
   +0.8s  toast                          "已保存"
   +0.8s  waitTransient                  matched toast "已保存"  0.2s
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

## 核心工作流

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/workflow-zh-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/workflow-zh-light.svg" />
    <img src="docs/assets/workflow-zh-light.svg" alt="TEA 核心工作流：下达任务、查阅档案、确认方案、批量执行、实证归档" width="100%" />
  </picture>
</p>

- **先查档案，一次问清再动手**：开测前先检索已有页面路由、领域契约与 `credentials.yaml`，一次性对齐测试范围、账号、前置条件与不可逆操作禁区；拍板前绝不操作设备。
- **自主批量跑完，尽量不中途打扰**：方案确认后按约定全自动推进；遇到不可逆硬阻塞或崩溃时如实留证，继续推进其余可测项或基于实测事实收尾。
- **实证交付，测后增量归档**：全程保留时间线、截图、界面树与崩溃日志，输出可溯源的测试报告，并将新验证的页面与约束增量写入 App 档案；新发现的领域术语或规则冲突在交付末尾一次性汇总确认。

---

## App 档案归档

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/archive-zh-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/archive-zh-light.svg" />
    <img src="docs/assets/archive-zh-light.svg" alt="App 档案归档（App Map）：Markdown 知识图谱、空间线框与增量复用闭环" width="100%" />
  </picture>
</p>

App 档案以纯 Markdown 与 Wikilink 保存，可直接用 Obsidian 打开为可交互的知识图谱，零私有格式锁定。页面路由主干（`pages/`）、局部功能叶子（`features/`）与懒创建的领域契约层（`domain/`）清晰分层；每页自带可渲染的 HTML 空间线框、定位锚点、可选 `## Interaction Constraints` 与未探索前沿，并与单次运行记录（`runs/`）严格隔离。

> [!TIP]
> **首次测试提示**：首次接触陌生项目、页面或功能时，由于尚无对应的 App 档案，Agent 需要先探索界面结构与入口路径，可能会经历几轮尝试；本轮测试结束后，AI 会自动将验证过的页面结构、路由与避坑经验总结归档，下一轮再测同一项目时会直接查阅档案、显著提速。

---

## 平台支持

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/platforms-zh-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/platforms-zh-light.svg" />
    <img src="docs/assets/platforms-zh-light.svg" alt="TEA 平台支持矩阵：Android 已可用、iOS 已可用（暂只支持模拟器）" width="100%" />
  </picture>
</p>

---

## 快速上手

**开始前准备**：

- **通用**：Node.js `>= 22`（可选：Python 3，用于运行 App 档案格式校验）
- **Android**：已安装 `adb`（Android Platform Tools）；连接一台开启 USB 调试的 Android 真机或启动一台 Android 模拟器（无需安装 JDK 或完整 Android SDK）
- **iOS**（暂只支持模拟器）：macOS + Xcode 及 iOS Simulator 运行时，并保持目标模拟器处于运行状态*（iOS 真机支持开发中）*

> [!NOTE]
> 设备端 Helper 的下载与安装会在首次测试时由 Agent 自动完成，无需手动安装 App、拉取源码或提前启动后台服务。

**1. 注册 MCP 服务**（Cursor / Antigravity / 标准 MCP 客户端）：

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

测试 **Android** 时，若客户端未自动探测到本机 `adb`（或希望显式指定路径），在 `"tea"` 下补充 `"env"` 即可；如需启用亚秒级视觉定位（`tea.fastFindByImage`），再按需追加 4 个 `JEV_*` 字段：

```json
"env": {
  "TEA_ADB": "/path/to/adb"
}
```

| 环境变量 | 适用范围 | 说明 |
|---|---|---|
| `TEA_ADB` | 仅 Android（可选） | 本机 `adb` 可执行文件路径（如 macOS `/Users/<用户名>/Library/Android/sdk/platform-tools/adb`）；未设置时自动探测默认 SDK 目录与 `PATH`，仅测试 iOS 模拟器时无需配置 |
| `JEV_PROVIDER` | 可选 | 视觉定位服务商（System One 格式填 `typesafe`，亦支持 `openrouter`）；不用 `tea.fastFindByImage` 时可省略全部 4 个 `JEV_*` 字段 |
| `JEV_API_KEY` | 可选 | 视觉定位服务 API 密钥（启用 `tea.fastFindByImage` 时与其余 3 项一起填写） |
| `JEV_BASE_URL` | 可选 | 服务地址（System One 填 `https://api.typesafe.ai`；OpenRouter 填 `https://openrouter.ai`） |
| `JEV_MODEL` | 可选 | 模型名称（System One 填 `jev-latest`；OpenRouter 填 `typesafe/jev-latest`） |

<details>
<summary>其他客户端配置（Claude Code、VS Code、Codex CLI、OpenCode）</summary>

- **Claude Code**：
  ```bash
  claude mcp add tea -- npx -y tea-mcp@0.1.3
  ```
  *（`-e` 需放在 `--` 之前：Android 显式指定 `adb` 用 `claude mcp add tea -e TEA_ADB=/path/to/adb -- npx -y tea-mcp@0.1.3`；启用视觉定位再在 `--` 前追加 `-e JEV_PROVIDER=typesafe -e JEV_API_KEY=your-api-key -e JEV_BASE_URL=https://api.typesafe.ai -e JEV_MODEL=jev-latest`）*
- **VS Code**：
  ```bash
  code --add-mcp '{"name":"tea","command":"npx","args":["-y","tea-mcp@0.1.3"]}'
  ```
  *（Android 如需显式指定 `adb`，在对象内添加 `"env":{"TEA_ADB":"/path/to/adb"}`）*
- **Codex CLI**（`~/.codex/config.toml`）：
  ```toml
  [mcp_servers.tea]
  command = "npx"
  args = ["-y", "tea-mcp@0.1.3"]

  # 按需启用环境变量：
  # [mcp_servers.tea.env]
  # TEA_ADB = "/path/to/adb"          # 仅 Android：显式指定 adb 路径
  # JEV_PROVIDER = "typesafe"         # 可选视觉定位（System One 格式）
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
        "command": ["npx", "-y", "tea-mcp@0.1.3"]
      }
    }
  }
  ```
  *（Android 如需显式指定 `adb`，在 `"tea"` 内添加 `"environment": { "TEA_ADB": "/path/to/adb" }`）*

</details>

**2. 安装同版本配套 Skills**（开启开场方案确认、自主测试执行、实证报告与 App 档案维护）：

前往 [GitHub Releases](https://github.com/cipherTing/TEA/releases) 下载对应版本的 `tea-skills-v0.1.3.zip`，解压到你的 Agent Skills 目录（例如 `~/.claude/skills/`）：

```bash
unzip tea-skills-v0.1.3.zip -d ~/.claude/skills/
```

**3. 发出第一条指令**（已连接 Android 设备/模拟器，或已启动一台 iOS 模拟器）：

- **Android**：
  ```text
  帮我测一下 Android 手机系统设置里的「关于手机」页面，确认能正常打开并显示设备信息。
  ```
- **iOS**：
  ```text
  帮我测一下 iOS 模拟器「设置」里的「通用 → 关于本机」页面，确认能正常打开并显示设备信息。
  ```
- **整理已有档案**：
  ```text
  帮我巡检并整理当前工作区的 App 档案，修正错挂路由、梳理领域术语与规则并跑完格式校验。
  ```

*如需从源码构建或参与开发，请参阅 [开发文档](docs/development/README.md)。*

---

## 工作区与参考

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

**`projects/<app>-<platform>/`** — *长期复用的 App 档案（按 OS 家族使用 `-android` / `-ios`）*
- `index.md` — 应用身份、真实启动入口与可选 `## Global Interaction Constraints`
- `domain/` — 懒创建的领域词表（`glossary.md`）与声明式业务规则/红线（`rules.md`）
- `pages/**` — 页面路由树、HTML 空间线框与可选 `## Interaction Constraints`
- `features/*.md` 与 `screenshots/` — 依附宿主页的局部面板/分区/浮层与参考截图

</td>
</tr>
</table>

> [!NOTE]
> 测试账号与密码统一存放在工作区根目录的 `credentials.yaml` 中；档案与报告里只写 `credentials.yaml#/...` 字段引用，参考截图保留原图，并由 `check_archive.py` 自动反查明文凭据防线。

<details>
<summary>速查手册：5 个 MCP 工具与 <code>tea.*</code> 脚本 API</summary>

**MCP 工具**：`preflight`（校验 Helper 就绪并绑定设备）· `tea_get_api_reference`（获取平台 API 签名与编排范例）· `tea_run_code`（运行隔离持久 TS/JS 脚本）· `tea_reset`（重置脚本环境）· `landing`（结束会话并完整保留 `runs/`）

| 分类 | `tea_run_code` 内部可用方法 |
|---|---|
| **会话信息** | `tea.getCapabilities()` |
| **应用与链接** | `tea.listApps()`、`tea.openApp()`、`tea.openUrl()`、`tea.closeApp()` |
| **观察与等待** | `tea.uiTree()`、`tea.findElements()`、`tea.screenshot()`、`tea.waitTransient()`、`tea.isAccessibilityReady()` *（仅 iOS）* |
| **交互操作** | `tea.click()`、`tea.typeText()`、`tea.setClipboard()`、`tea.scroll()`、`tea.swipe()`、`tea.pressKey()` |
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

**致谢**：特别感谢 **DSH 的 CUA（Computer Use Agent）** 项目，TEA 的 `run_code` 脚本编排与按需 `inspect(...)` 工作流深受其启发。

**开源协议**：[Apache License 2.0](LICENSE)（iOS Helper 内嵌的第三方组件 `WebDriverAgentLib` 采用 [BSD-3-Clause](https://github.com/appium/WebDriverAgent/blob/master/LICENSE) 协议，Copyright © 2015-present Facebook, Inc.）
