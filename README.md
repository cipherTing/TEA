<p align="center">
  <img src="docs/assets/banner-zh.png" alt="TEA — 移动端 AI 测试 MCP" width="100%" />
</p>

<p align="center">
  <strong>简体中文</strong> &nbsp;|&nbsp; <a href="README_EN.md">English</a>
</p>

<p align="center">
  <a href="https://github.com/cipherTing/TEA/releases"><img src="https://img.shields.io/badge/TEA-v0.2.0-2563EB?style=flat-square" alt="TEA v0.2.0" /></a>
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22-2E2B27?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js >= 22" />
  <img src="https://img.shields.io/badge/MCP_SDK-v2-2E2B27?style=flat-square" alt="MCP SDK v2" />
  <img src="https://img.shields.io/badge/Android-已可用-24B463?style=flat-square&logo=android&logoColor=white" alt="Android 已可用" />
  <img src="https://img.shields.io/badge/iOS-暂只支持模拟器_(macOS)-D97706?style=flat-square&logo=apple&logoColor=white" alt="iOS 暂只支持模拟器 (macOS)" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MITNC--1.0-475569?style=flat-square" alt="License: MITNC-1.0" /></a>
</p>

<p align="center">
  <a href="#为什么-tea-这么快">为什么这么快</a> ·
  <a href="#快速上手">快速上手</a> ·
  <a href="#进阶闭环qa-协作与-app-档案">进阶闭环</a> ·
  <a href="#平台支持">平台支持</a> ·
  <a href="#工作区与参考">工作区与参考</a>
</p>

**TEA（Test Engineer Anything）** 是一个**可独立运行**的移动端 AI 测试 MCP（Android 与 iOS）。它让 Claude Code、Cursor、Codex、Antigravity、VS Code、OpenCode 等 AI Agent 告别“点一下、截一张图、等一轮思考”的慢循环——只需单轮下发一段连贯脚本，就能快速完成操作、等待、校验与取证。

- **只装 `tea-mcp`**：零额外依赖，直接驱动真机/模拟器、运行批量脚本并完整留存 `runs/` 证据。
- **按需叠加 Skills（可选）**：加上 `tea` 可获得标准 QA 协作流程与报告规范；加上 `tea-archive` 可离线查询、维护并校验长期复用的 App 档案。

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

**1. 从列表点开商品，等待并核对详情标题**

```ts
const snap = await tea.uiTree();
const items = snap.filter(n => n.text === "蓝色马克杯");
if (items.length !== 1 || !items[0].ref || items[0].disabled) {
  inspect(items.map(n => [n.tag, n.bounds?.center]));
} else {
  await items[0].click();
  const heading = await tea.waitFor(s => {
    const hits = s.filter(n =>
      n.id === "detail_title" && n.text === "蓝色马克杯"
    );
    return hits.length === 1 ? hits[0] : null;
  }, { timeoutMs: 3000 });
  if (heading) inspect(heading.text);
  else inspect("未见详情标题", await tea.screenshot());
}
```

</td>
<td width="48%" valign="top">

**2. 一次成功运行的时间线**

```text
status: ok (0.9s)

timeline:
   +0.0s  uiTree     runs/.../trees/0001-uitree.txt (32 lines)  0.2s
   +0.2s  >>> click("@7k2mpq")  ok 0.3s
   +0.5s  waitFor    matched (polls=2)  0.4s
   +0.9s  inspect    蓝色马克杯
```

</td>
</tr>
</table>

---

## 快速上手

### 基础：只装 `tea-mcp`（即可独立测 App）

**准备环境**：

- **Node.js** `>= 22`（无需安装 Python）
- **Android**：已安装 `adb`（Android Platform Tools），连接开启 USB 调试的真机或运行中的模拟器（无需 JDK 或完整 Android SDK）
- **iOS**（暂只支持模拟器）：macOS + Xcode 与 iOS Simulator 运行时，保持目标模拟器处于运行状态*（真机支持开发中）*

> [!NOTE]
> `tea-mcp` 内置了 Android 与 iOS 模拟器的 Helper。首次连接或需要升级时，若 `preflight` 返回 `helper_setup_required`，按提示运行内置 `setup` 命令即可，例如 `npx -y tea-mcp@0.2.0 setup --platform android`（iOS 模拟器用 `--platform ios-simulator`，多台设备时加 `--device <id>`），完成后重试 `preflight`。

**注册 MCP 服务**（Cursor / Antigravity / 标准 MCP 客户端）：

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

测试 **Android** 时，如果客户端未自动找到 `adb`（或你想显式指定路径），在 `"tea"` 下补充 `"env"` 即可；如需启用视觉定位（`tea.fastFindByImage`），再按需追加 4 个 `JEV_*` 字段：

```json
"env": {
  "TEA_ADB": "/path/to/adb"
}
```

| 环境变量 | 适用范围 | 说明 |
|---|---|---|
| `TEA_ADB` | 仅 Android（可选） | 本机 `adb` 路径（如 macOS `/Users/<用户名>/Library/Android/sdk/platform-tools/adb`）；不填时自动探测默认 SDK 目录与 `PATH`，仅测 iOS 模拟器无需配置 |
| `JEV_PROVIDER` | 可选 | 视觉定位服务商（System One 填 `typesafe`，也支持 `openrouter`）；不用 `tea.fastFindByImage` 可省略全部 4 个 `JEV_*` 字段 |
| `JEV_API_KEY` | 可选 | 视觉定位 API 密钥（启用时与其余 3 项一起填写） |
| `JEV_BASE_URL` | 可选 | 服务地址（System One：`https://api.typesafe.ai`；OpenRouter：`https://openrouter.ai`） |
| `JEV_MODEL` | 可选 | 模型名（System One：`jev-latest`；OpenRouter：`typesafe/jev-latest`） |

<details>
<summary>其他客户端配置（Claude Code、VS Code、Codex CLI、OpenCode）</summary>

- **Claude Code**：
  ```bash
  claude mcp add tea -- npx -y tea-mcp@0.2.0
  ```
  *（`-e` 需放在 `--` 之前：显式指定 Android `adb` 用 `claude mcp add tea -e TEA_ADB=/path/to/adb -- npx -y tea-mcp@0.2.0`；启用视觉定位再在 `--` 前追加 `-e JEV_PROVIDER=typesafe -e JEV_API_KEY=your-api-key -e JEV_BASE_URL=https://api.typesafe.ai -e JEV_MODEL=jev-latest`）*
- **VS Code**：
  ```bash
  code --add-mcp '{"name":"tea","command":"npx","args":["-y","tea-mcp@0.2.0"]}'
  ```
  *（显式指定 Android `adb` 时，在 JSON 对象内加上 `"env":{"TEA_ADB":"/path/to/adb"}`）*
- **Codex CLI**（`~/.codex/config.toml`）：
  ```toml
  [mcp_servers.tea]
  command = "npx"
  args = ["-y", "tea-mcp@0.2.0"]

  # 按需启用：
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
        "command": ["npx", "-y", "tea-mcp@0.2.0"]
      }
    }
  }
  ```
  *（显式指定 Android `adb` 时，在 `"tea"` 内加上 `"environment": { "TEA_ADB": "/path/to/adb" }`）*

</details>

**发出第一条指令**：

- **Android**：
  ```text
  帮我测一下 Android 手机系统设置里的「关于手机」页面，确认能正常打开并显示设备信息。
  ```
- **iOS 模拟器**：
  ```text
  帮我测一下 iOS 模拟器「设置」里的「通用 → 关于本机」页面，确认能正常打开并显示设备信息。
  ```

### 进阶（可选）：叠加配套 Skills

两个 Skill **彼此独立、按需选装**，不装也完全不影响 `tea-mcp` 单独运行：

- **`tea`** — 轻量 QA 协作规范：开场一次性对齐范围与风险边界、留基线查邻近控件、收尾交付结构化 `result.md` 报告。
- **`tea-archive`** — App 档案工具箱：用零依赖 Python 3.9+ 脚本离线查询、维护与校验 `projects/` 知识图谱（无需连接设备，也无需启动 MCP）。

前往 [GitHub Releases](https://github.com/cipherTing/TEA/releases) 下载对应版本的 `tea-skills-v0.2.0.zip`，解压到你的 Agent Skills 目录（例如 `~/.claude/skills/`）：

```bash
unzip tea-skills-v0.2.0.zip -d ~/.claude/skills/
```

离线查询已有档案（在测试工作区运行，只依赖 Python 3.9+ 标准库）：

```bash
python3 ~/.claude/skills/tea-archive/scripts/check_archive.py --overview
# 检索节点：--inspect --query 设置
# 规划路径：--route --from 主页 --to 设置
# 多项目时补充：--project <项目目录名>
```

也可以直接交给 Agent 整理档案：

```text
帮我巡检并整理当前工作区的 App 档案，修正错挂路由、梳理领域术语与规则并跑完格式校验。
```

---

## 进阶闭环：QA 协作与 App 档案

*本节能力在搭配可选的 `tea` 与 `tea-archive` Skills 时自动启用。*

### QA 协作工作流（`tea`）

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/workflow-zh-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/workflow-zh-light.svg" />
    <img src="docs/assets/workflow-zh-light.svg" alt="TEA 协作工作流：下达任务、查阅档案、确认方案、批量执行、实证归档" width="100%" />
  </picture>
</p>

- **先查档案，一次问清再动手**：开测前先离线检索已有页面路由、领域规则与 `credentials.yaml`，一次对齐测试范围、账号、前置条件与高风险操作边界；拍板前不动设备。
- **稳步跑完，少打断你**：执行中留对比基线、核查相邻控件防误触；遇到硬阻塞或崩溃时如实留证，继续其余可测项或基于事实收尾。
- **实证报告，测后集中确认**：对照 `runs/` 事实输出 `result.md` 测试报告，并衔接 `tea-archive` 增量归档；新术语或规则冲突在交付末尾一次性汇总确认。

### App 档案归档（`tea-archive`）

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/archive-zh-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/archive-zh-light.svg" />
    <img src="docs/assets/archive-zh-light.svg" alt="App 档案归档（App Map）：Markdown 知识图谱、空间线框与增量复用闭环" width="100%" />
  </picture>
</p>

App 档案以纯 Markdown 与 Wikilink 保存，可直接用 Obsidian 打开为交互式知识图谱，零私有格式锁定。页面路由树（`pages/`）、局部功能页（`features/`）与按需创建的领域层（`domain/`）各自独立；每页自带 HTML 空间线框、定位锚点、可选 `## Interaction Constraints` 与未探索入口，并与单次运行记录（`runs/`）严格隔离。

> [!TIP]
> **首次测试提示**：首次接触陌生 App 或新页面时，还没有对应档案，Agent 需要多花几轮摸清结构与入口。跑完一轮后，验证过的页面、路由和避坑经验会自动沉淀进档案，下次再测同一项目直接查档复用，速度会明显加快。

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

## 工作区与参考

<table>
<tr>
<td width="50%" valign="top">

**`runs/<run_id>/`** — *单次运行证据*
- 由 **`tea-mcp` 自动记录**：
  - `trace.jsonl` — 全链路操作、节流与设备事件日志
  - `shots/` 与 `trees/` — 实拍截图与界面树快照
  - `logs/` — Crash / ANR / Watchdog 诊断日志
- 搭配 **`tea` Skill** 时生成：
  - `result.md` — 带 YAML 元数据的结构化测试报告

</td>
<td width="50%" valign="top">

**`projects/<app>-<platform>/`** — *长期复用的 App 档案*<br />
*由 **`tea-archive` Skill** 离线查询、维护与校验（按 OS 家族使用 `-android` / `-ios`）*
- `index.md` — 应用身份、启动入口与可选 `## Global Interaction Constraints`
- `domain/` — 按需创建的领域词表（`glossary.md`）与业务规则/红线（`rules.md`）
- `pages/**` — 页面路由树、HTML 空间线框与可选 `## Interaction Constraints`
- `features/*.md` 与 `screenshots/` — 局部面板/分区/浮层与参考截图

</td>
</tr>
</table>

> [!NOTE]
> 测试账号与密码统一存放在工作区根目录的 `credentials.yaml` 中；档案与报告里只写 `credentials.yaml#/...` 字段引用，参考截图保留原图，并由 `check_archive.py` 自动反查明文凭据防线。

<details>
<summary>速查手册：4 个 MCP 工具与 <code>tea.*</code> 脚本 API</summary>

**MCP 工具**：`preflight`（创建全新运行环境并绑定设备）· `tea_get_api_reference`（获取平台 API 签名与编排范例）· `tea_run_code`（运行 TS/JS，会话内复用变量）· `landing`（结束会话并完整保留 `runs/`）

| 分类 | `tea_run_code` 内部可用方法 |
|---|---|
| **会话信息** | `tea.getCapabilities()` |
| **应用与链接** | `tea.listApps()`、`tea.openApp()`、`tea.openUrl()`、`tea.closeApp()` |
| **观察与等待** | `tea.uiTree()`、`tea.screenshot()`、`tea.waitFor()`、`tea.waitForPage()` *（仅 Android）*、`tea.waitTransient()`、`tea.sleep()`、`tea.isAccessibilityReady()` *（仅 iOS）* |
| **节点与位置** | 在快照中用 `snap.filter(n => n.bounds?.contains([x, y]))` 列出覆盖某点的节点，确认目标后用 `await node.click()` 点击 |
| **交互操作** | `tea.click(point)`、`tea.typeText()`、`tea.setClipboard()`、`tea.scroll()`、`tea.swipe()`、`tea.drag()`、`tea.pressKey()` |
| **视觉定位** | `tea.fastFindByImage()` *（可选，需配置 `JEV_*`）* |
| **辅助函数** | `inspect(...values)`、`console.*`、`setTimeout` / `clearTimeout` |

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

**许可证** · [MIT + NO CLAUDE (MITNC-1.0)](LICENSE)

iOS Helper 内嵌的第三方组件 `WebDriverAgentLib` 采用 [BSD-3-Clause](https://github.com/appium/WebDriverAgent/blob/master/LICENSE) 协议，Copyright © 2015-present Facebook, Inc.
