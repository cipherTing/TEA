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
  <a href="#工作原理">工作原理</a> ·
  <a href="#快速上手">快速上手</a> ·
  <a href="#可选的-tea-skills-套装">可选 Skills 套装</a> ·
  <a href="#平台支持">平台支持</a> ·
  <a href="#工作区与参考">工作区与参考</a>
</p>

**TEA（Test Engineer Anything）** 让 AI Agent 通过持久脚本运行时观察并操作 Android 与 iOS 应用，适用于 Claude Code、Cursor、Codex、Antigravity、VS Code、OpenCode 等任意标准 MCP 客户端。

- **核心 `tea-mcp`（独立可用）**：在持久的 TypeScript/JS 运行时中提供移动端观察与控制接口——读取界面树、等待状态变化、派发交互、跨调用保留状态、通过 `inspect(...)` 选择性返回结果与截图，并将完整运行过程留存为 `runs/` 证据。
- **可选 `TEA Skills` 套装（`tea` + `tea-archive`）**：在设备控制之上补齐测试工程闭环与跨会话项目记忆——测前查档并对齐验收口径与风险边界、测后交付可追溯的结构化报告，并将验证过的页面结构、路由、交互约束与业务规则沉淀为长期复用的 App 档案。

---

## 工作原理

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/run-code-zh-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/run-code-zh-light.svg" />
    <img src="docs/assets/run-code-zh-light.svg" alt="TEA 工作原理：tea_run_code 持久脚本推进 vs 传统单步工具循环" width="100%" />
  </picture>
</p>

不同于单步“截图 → 思考 → 操作”的循环，TEA 通过 `tea_run_code` 让 Agent 在持久运行时里用代码直接推进观察、等待、分支判断与交互：中间树和状态留在脚本内存中，跨调用保留上下文，只有传给 `inspect(...)` 的结果与截图会进入对话。

<table>
<tr>
<td width="54%" valign="top">

**1. 打开商品、等待详情页并读取价格**

```ts
const snap = await tea.uiTree();
const item = snap.find(n => n.visible && n.text === "蓝色马克杯" && !n.disabled);
if (!item) {
  inspect("未找到目标商品", await tea.screenshot());
} else {
  await item.click();
  const res = await tea.waitFor(
    s => s.find(n => n.visible && n.id === "detail_title" && n.text === "蓝色马克杯"),
    { timeoutMs: 3000, includeSnapshot: true },
  );
  if (!res.node || !res.snapshot) {
    inspect("未进入详情页", await tea.screenshot());
  } else {
    const price = res.snapshot.find(n => n.visible && n.id === "detail_price")?.text;
    inspect({ title: res.node.text, price });
  }
}
```

</td>
<td width="46%" valign="top">

**2. 单次调用返回的时间线**

```text
status: ok (0.9s)

timeline:
   +0.0s  uiTree     runs/.../trees/0001-uitree.txt (32 lines)  0.2s
   +0.2s  >>> click("@7k2mpq")  ok 0.3s
   +0.5s  waitFor    matched (polls=2)  0.4s
   +0.9s  inspect    { title: '蓝色马克杯', price: '¥68' }
```

</td>
</tr>
</table>

---

## 快速上手

只安装 `tea-mcp` 即可直接开始测试与控制移动应用。

### 环境要求

- **Node.js** `>= 22`
- **Android**：已安装 `adb`（Android Platform Tools），连接开启 USB 调试的真机或运行中的模拟器（无需 JDK 或完整 Android SDK）
- **iOS**（暂只支持模拟器）：macOS + Xcode 与 iOS Simulator 运行时，保持目标模拟器处于运行状态*（真机支持开发中）*

> [!NOTE]
> `tea-mcp` 内置了 Android 与 iOS 模拟器的 Helper。首次连接或需要升级时，若 `preflight` 返回 `helper_setup_required`，按提示运行内置 `setup` 命令即可，例如 `npx -y tea-mcp@0.2.0 setup --platform android`（iOS 模拟器用 `--platform ios-simulator`，多台设备时加 `--device <id>`），完成后重试 `preflight`。

### 注册 MCP 服务

Cursor / Antigravity / 标准 MCP 客户端：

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

### 发出第一条指令

- **Android**：
  ```text
  帮我测一下 Android 手机系统设置里的「关于手机」页面，确认能正常打开并显示设备信息。
  ```
- **iOS 模拟器**：
  ```text
  帮我测一下 iOS 模拟器「设置」里的「通用 → 关于本机」页面，确认能正常打开并显示设备信息。
  ```

---

## 可选的 TEA Skills 套装

`tea-mcp` 负责把设备控制好、把运行证据留全，本身可完全独立运行。如果你希望 Agent 不只停留在“操作手机”，而是以完整的测试工程方式与你协作、交付报告并长期沉淀项目知识，可以安装配套的 **`TEA Skills` 套装**（包含 `tea` 与 `tea-archive`，一包解压即用）。

| 配置方式 | 你得到什么 | 适用场景 |
|---|---|---|
| **仅 `tea-mcp`** | 移动端控制运行时与 `runs/` 原始运行证据 | 临时复现问题、跑自动化脚本、接入已有测试流程 |
| **`tea-mcp` + `TEA Skills` 套装** | 设备执行 + QA 协作规范 + 长期复用的 App 档案 | 正式功能验收、需要可追溯的测试报告、同一 App 的长期回归与知识沉淀 |

### 安装 Skills 套装的好处

1. **动手前对齐边界，避免盲目操作**：开测前先查阅本地已有资料，一次确认验收范围、测试账号、前置条件以及不可逆/高风险操作边界；确认前不动设备。
2. **过程可控，交付可追溯的实证报告**：执行期按既定约定自主推进，遇崩溃或硬阻塞如实留证并继续其余独立可测项；收尾基于真实观测产出带原始证据链接的结构化 `result.md` 报告，而不只是对话总结。
3. **沉淀长期复用的 App 档案**：把验证过的页面结构、路由、交互约束与业务词表/规则以纯 Markdown 和 Wikilink 沉淀到 `projects/`（可直接用 Obsidian 打开为知识图谱）。后续再测同一 App 时先查档复用，减少重复摸索；也支持脱离设备直接整理与巡检档案。

### QA 协作流程

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/workflow-zh-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/workflow-zh-light.svg" />
    <img src="docs/assets/workflow-zh-light.svg" alt="TEA 协作工作流：下达任务、查阅档案、确认方案、批量执行、实证归档" width="100%" />
  </picture>
</p>

### App 档案归档

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/archive-zh-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/archive-zh-light.svg" />
    <img src="docs/assets/archive-zh-light.svg" alt="App 档案归档：Markdown 知识图谱、空间线框与增量复用闭环" width="100%" />
  </picture>
</p>

> [!TIP]
> **首次测试提示**：首次测试陌生 App 或新页面时，尚无历史档案，Agent 会多花几轮摸清页面与入口。首轮结束后，验证过的结构、路由与交互经验会自动沉淀进 `projects/`，后续测试会明显更快。

### 安装与使用

前往 [GitHub Releases](https://github.com/cipherTing/TEA/releases) 下载对应版本的 `tea-skills-v0.2.0.zip`，解压到你的 Agent Skills 目录（例如全局 `~/.claude/skills/` 或测试工作区的 `.agents/skills/`）：

```bash
unzip tea-skills-v0.2.0.zip -d ~/.claude/skills/
```

安装后直接向 Agent 下达测试或档案整理指令即可：

```text
# 发起回归测试（自动走查档、开场确认、执行、报告与归档闭环）
帮我回归测试当前 App 的登录与个人主页流程，并输出测试报告。

# 不连设备整理已有档案
帮我巡检并整理当前工作区的 App 档案，修正错挂路由、梳理领域术语与规则。
```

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
- 安装 **`TEA Skills` 套装**后生成：
  - `result.md` — 带元数据的结构化测试报告

</td>
<td width="50%" valign="top">

**`projects/<app>-<platform>/`** — *长期复用的 App 档案*<br />
*由 **`TEA Skills` 套装**维护（按平台家族使用 `-android` / `-ios` 后缀）*
- `index.md` — 应用身份、启动入口与全局交互约束
- `domain/` — 按需创建的领域词表（`glossary.md`）与业务规则（`rules.md`）
- `pages/**` — 页面路由树、HTML 空间线框与页面交互约束
- `features/*.md` 与 `screenshots/` — 局部面板/分区/浮层与参考截图

</td>
</tr>
</table>

> [!NOTE]
> 测试账号可统一存放在工作区根目录的 `credentials.yaml` 中，脚本通过字段引用自动传入，避免在对话或运行日志中暴露明文凭据；参考截图保留原图。

<details>
<summary>速查手册：4 个 MCP 工具与 <code>tea.*</code> 脚本 API</summary>

**MCP 工具**：`preflight`（创建全新运行环境并绑定设备）· `tea_get_api_reference`（获取平台 API 签名与执行模型）· `tea_run_code`（在持久运行时中执行 TS/JS）· `landing`（结束会话并完整保留 `runs/`）

| 分类 | `tea_run_code` 内部可用方法 |
|---|---|
| **会话信息** | `tea.getCapabilities()` |
| **应用与链接** | `tea.listApps()`、`tea.openApp()`、`tea.openUrl()`、`tea.closeApp()` |
| **观察与等待** | `tea.uiTree()`、`tea.screenshot()`、`tea.waitFor()`、`tea.waitForPage()` *（仅 Android）*、`tea.waitTransient()`、`tea.sleep()`、`tea.isAccessibilityReady()` *（仅 iOS）* |
| **节点与位置** | 在快照中用 `snap.find(...)` / `snap.filter(...)` 定位节点并调用 `await node.click()`；`snap.filter(n => n.bounds?.contains([x, y]))` 可列出覆盖某点的节点 |
| **交互操作** | `tea.click(point)`、`tea.typeText()` *（支持文本或凭据引用）*、`tea.setClipboard()` *（支持文本或凭据引用）*、`tea.scroll()`、`tea.swipe()`、`tea.drag()`、`tea.pressKey()` |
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
