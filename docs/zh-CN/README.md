<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../assets/banner-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="../assets/banner-light.svg" />
    <img src="../assets/banner-light.svg" alt="TEA — Test Engineer Anything" width="100%" />
  </picture>
</p>

<p align="center">
  <strong>面向 AI Agent 打造的极速移动端自动化测试与操作引擎（基于 MCP）。</strong><br />
  在 <code>tea_run_code</code> 里一次写完 TypeScript 编排脚本，不再为每点一次按钮浪费一轮大模型往返。
</p>

<p align="center">
  <a href="../../README.md">English</a> ·
  <strong>简体中文</strong> ·
  <a href="#为什么快tea_run_code-机制">核心机制</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#系统架构">系统架构</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js >= 22" />
  <img src="https://img.shields.io/badge/MCP_SDK-v2-0EA5E9?style=flat-square" alt="MCP SDK v2" />
  <img src="https://img.shields.io/badge/Android-已可用-10B981?style=flat-square&logo=android&logoColor=white" alt="Android 已可用" />
  <img src="https://img.shields.io/badge/iOS-开发中-F59E0B?style=flat-square&logo=apple&logoColor=white" alt="iOS 开发中" />
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-blue?style=flat-square" alt="License: Apache-2.0" /></a>
</p>

<br />

```text
  ● 任务："验证下单页能否正常保存收货地址"
  │
  ● Agent 写一段 TS 代码         openApp() → click() → waitTransient() → parseTree()
  │
  ● 隔离 REPL 直接驱动设备       → 返回时钟对齐的 timeline: + 按需内联 inspect(shot)
  │
  ✓ 全程留痕归档于 runs/<id>/（trace.jsonl、shots/、trees/、logs/）
```

**5 个顶层 MCP 工具 + 1 个持久 TypeScript REPL + 无头原生 Helper，这就是整套引擎。**

兼容 **Claude Code、Cursor、Codex、Antigravity、VS Code、OpenCode** 及任意 MCP 客户端。

---

## 为什么快：`tea_run_code` 机制

传统移动端 MCP 往往把点击、滑动、等待、抓树拆成几十个零散工具——每走一步都要往返大模型一轮，耗时全卡在推理往返上，还会不断把庞大的原始 XML 树和冗余截图塞进上下文。

TEA 换了执行模型：把所有设备编排收敛进 **`tea_run_code`**（隔离持久 TS/JS REPL），一次调用连续跑完多步操作与条件判断：

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../assets/run-code-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="../assets/run-code-light.svg" />
    <img src="../assets/run-code-light.svg" alt="传统单步 MCP 与 TEA tea_run_code 对比" width="100%" />
  </picture>
</p>

| 维度 | 传统单步工具 MCP | TEA（`tea_run_code`） |
|---|---|---|
| **多步执行延迟** | 每点、每等、每抓一次都要往返 LLM 1 轮 | 单轮脚本串联，配合端侧 `timeoutMs` 与事件驱动 `waitTransient()` |
| **UI 树上下文开销** | 每轮把完整原始 XML 树塞进模型 | 紧凑树落盘至 `runs/<id>/trees/`，在脚本内用 `parseTree()` 本地筛选 |
| **截图 Token 开销** | 每次截屏都传整张图片像素 | `screenshot()` 静默存盘并返回句柄，**仅在 `inspect(shot)` 时**内联像素 |
| **失败与降级策略** | 静默跨通道兜底、暗箱重试掩盖真缺陷 | 严格单路径诚实原语（`dispatched !== completed`）与屏幕几何尺寸守卫 |
| **设备侧负担** | 依赖 Appium / 重型代理栈 | 纯 Android Framework 无头 Helper APK（零 AndroidX/Compose），环回 HTTP 直连 |

### 一次真实的 `tea_run_code` 调用与返回

<table>
<tr>
<td width="52%" valign="top">

**1. Agent 单轮下发 1 段 TypeScript**

```ts
await tea.openApp("com.example.shop");
await tea.click({ matchText: "保存", timeoutMs: 5000 });

// 事件驱动等待 Toast（零 uiTree 轮询）
const toast = await tea.waitTransient({ matchText: "保存成功" });

// 在本地筛完紧凑树，只回传关键信息
const snap = await tea.uiTree();
const badges = parseTree(snap)
  .filter(n => n.id?.includes("badge"))
  .map(n => n.text);

// 静默留证，仅在需要看图时传给 inspect
const shot = await tea.screenshot();
inspect({ toast, badges }, shot);
```

</td>
<td width="48%" valign="top">

**2. TEA 一次返回时钟对齐的 `timeline:`**

```text
status: ok (2.4s)

timeline:
   +0.0s  >>> openApp("com.example.shop")  ok 0.5s
   +0.5s  >>> click(text="保存")           ok 0.2s
   +0.8s  toast                            "保存成功"
   +0.8s  waitTransient                    matched toast "保存成功"
   +0.9s  page_changed                     .Edit -> .Home
   +1.1s  uiTree                           runs/.../trees/0001-uitree.txt (64 lines)
   +1.7s  screenshot                       runs/.../shots/0001-screenshot.jpg (1080x2400)
   +1.8s  inspect                          { toast: { matched: true }, badges: ["3"] }
                                           [image 1: runs/.../shots/0001-screenshot.jpg]
```

*（紧跟在 `inspect` 行下方自动内联去重的 MCP `image` 块）*

</td>
</tr>
</table>

`tea_run_code` 的四条底层工程保证：

- **零凭据泄漏的持久沙箱**：脚本经 TypeScript Compiler API 校验并擦除类型后，运行在 `env: {}` 启动的独立 `node:vm` 子进程中（宿主机密钥 `JEV_API_KEY`、`fs`、`process`、`eval`、`new Function` 完全不可见）。顶层变量跨轮持久保留且支持同名 `const` 重声明，超时触发硬 `SIGKILL` 并明示重置。
- **按需零浪费图像管线**：`tea.screenshot()` 返回由内部 `WeakMap` 与会话级 `issuedShots` 白名单守护的冻结句柄 `ScreenshotHandle`。只有脚本将句柄（直接或嵌套在对象、数组、`Map`、`Set` 中）传给 `inspect(...)` 时，才会按需读盘内联图片块。
- **统一时钟校准时间线**：每轮结束时依据校准后的 `clockOffsetMs`，将宿主脚本动作、`inspect`/`console.*` 输出与设备事件（`page_changed`、`window_changed`、`toast`、`notification`、`keyboard_shown`、`crash`、`anr`、`watchdog`）归并为一条完整 `timeline:`。
- **诚实单路径原语**：`inputText` 绝不偷偷改剪贴板（粘贴显式走 `paste`）；坐标与视觉点击携带分辨率守卫，屏幕旋转/尺寸突变立即报 `screen_geometry_changed`；`uiTree` 内置 1 秒自动节流防死循环轮询。

---

## 平台支持

| 平台 | 当前状态 | 设备侧实现 | 说明 |
|---|---|---|---|
| **Android** | ![已可用](https://img.shields.io/badge/已可用-10B981?style=flat-square) | `apps/android-helper/`（API 26+） | 已完整可用：无头纯 Framework Helper APK + Ktor CIO，经 ADB forward 环回 HTTP 通信，支持多窗口 Z-order 树、手势、Toast/通知流与 Crash/ANR 采集 |
| **iOS** | ![开发中](https://img.shields.io/badge/开发中-F59E0B?style=flat-square) | `apps/ios-helper/` | 开发中 |

---

## 快速开始

### 环境要求

- **Node.js `>= 22`**
- **Android Platform Tools（`adb`）**，设备或模拟器开启 USB 调试
- **JDK 17 + Android SDK**（用于构建无头 Android Helper APK）

### 1. 构建 TEA 与 Android Helper

```bash
git clone https://github.com/cipherTing/TEA.git && cd TEA
npm install && npm run build
cd apps/android-helper && ./gradlew assembleRelease && cd ../..
```

> [!NOTE]
> TEA 会自动探测 `adb`（`TEA_ADB` → `ANDROID_HOME` → `PATH`）与编译产物 APK（`apps/android-helper/app/build/outputs/apk/{debug,release}/`）。`preflight` 会自动在目标设备上安装并核验 Helper。

### 2. 接入你的 MCP 客户端

**通用标准配置**适用于大多数 MCP 客户端：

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
<summary>Claude Code</summary>

```bash
claude mcp add tea -- node /path/to/TEA/mcp_server/dist/main.js
```

</details>

<details>
<summary>Cursor</summary>

写入 `.cursor/mcp.json`（项目级）或 `~/.cursor/mcp.json`（全局）：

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

</details>

<details>
<summary>Codex CLI</summary>

写入 `~/.codex/config.toml`：

```toml
[mcp_servers.tea]
command = "node"
args = ["/path/to/TEA/mcp_server/dist/main.js"]
```

</details>

<details>
<summary>Antigravity</summary>

写入 Antigravity MCP 配置（`mcp_config.json`）：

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

</details>

<details>
<summary>VS Code</summary>

```bash
code --add-mcp '{"name":"tea","command":"node","args":["/path/to/TEA/mcp_server/dist/main.js"]}'
```

</details>

<details>
<summary>OpenCode</summary>

写入 `opencode.json`：

```json
{
  "mcp": {
    "tea": {
      "type": "local",
      "command": ["node", "/path/to/TEA/mcp_server/dist/main.js"]
    }
  }
}
```

</details>

<details>
<summary>可选：开启亚秒级视觉元素定位（<code>tea.fastFindByImage</code>）</summary>

语义树自动化开箱即用，无需配置视觉服务。遇到无标签图标、自绘 Canvas 或 WebView 时，在同一个 `tea` MCP 的 `env` 中补充以下变量，即可复用 `ScreenshotHandle` **1 秒内并发定位 1～8 个目标**：

| 变量 | 是否必填 | 说明 |
|---|---|---|
| `JEV_PROVIDER` | 必填 | 上游适配器：`typesafe` 或 `openrouter` |
| `JEV_API_KEY` | 必填 | 服务 API Key（对 REPL 脚本完全隔离） |
| `JEV_BASE_URL` | 必填 | 接口基址（`https://api.typesafe.ai` 或 `https://openrouter.ai`） |
| `JEV_MODEL` | 必填 | 模型名称（`jev-latest` 或 `typesafe/jev-latest`） |
| `JEV_TIMEOUT_MS` | 可选 | 单次请求超时毫秒数（`500..120000`，默认 `10000`） |
| `JEV_LONG_CONTEXT` | 可选 | 长上下文预览请求头开关（默认 `true`） |

</details>

### 3. 发给 Agent 的第一条指令

连接 Android 设备（`adb devices` 可见）后，在 MCP 客户端中直接发送：

```text
用 TEA 连接我的 Android 设备，打开系统「设置」并进入「关于手机」，确认页面正常加载后结束会话并给我一份简短摘要。
```

Agent 会自动执行 `preflight` → `tea_get_api_reference` → `tea_run_code` → `landing`，并在 `runs/<run_id>/` 下保留完整 `trace.jsonl`、截图与界面树。

---

## 内置 Skills

仓库内置两套 Agent Skill（位于 [`skills/`](../../skills/)），沉淀完整的测试流程规范与 App 知识库能力：

| Skill | 用途 |
|---|---|
| [`skills/tea`](../../skills/tea/SKILL.md) | 动手前测试方案确认门、`tea_run_code` 批处理编排、三层观察阶梯与测试报告交付（`runs/<run_id>/result.md`） |
| [`skills/tea-archive`](../../skills/tea-archive/SKILL.md) | Page/Feature 两层 App Map 建档（`projects/<项目名>-<platform>/`）、离线整理与 `check_notes.py` 格式自检 |

安装到你的 Agent 技能目录（以 Claude Code 为例）：

```bash
mkdir -p ~/.claude/skills
cp -R skills/tea skills/tea-archive ~/.claude/skills/
```

---

## 系统架构

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../assets/architecture-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="../assets/architecture-light.svg" />
    <img src="../assets/architecture-light.svg" alt="TEA 三层系统架构图" width="100%" />
  </picture>
</p>

---

## MCP 工具与运行时 API

| 顶层 MCP 工具 | 职责 |
|---|---|
| `preflight` | 锚定设备、核验 Helper 与权限、初始化 `runs/<run_id>/` 与活跃会话 |
| `tea_get_api_reference` | 返回对应平台的紧凑 `tea.*` TS 签名、能力边界与错误恢复速查表 |
| `tea_run_code` | 在隔离持久 REPL 中执行 TS/JS 编排代码并返回时钟对齐的 `timeline:` |
| `tea_reset` | 中止运行中脚本并重启 REPL Worker，清空内存变量但保留设备会话 |
| `landing` | 结束设备会话、拉取尾部事件并完整留存 `runs/<run_id>/` 全部产物 |

<details>
<summary>展开查看 <code>tea_run_code</code> 内全部 18 个异步 <code>tea.*</code> 原语与全局辅助</summary>

| 分类 | 方法 |
|---|---|
| **自省** | `tea.getCapabilities()` |
| **应用生命周期** | `tea.listApps()`、`tea.openApp()`、`tea.openUrl()`、`tea.closeApp()` |
| **观察与等待** | `tea.uiTree()`、`tea.findElements()`、`tea.screenshot()`、`tea.waitTransient()` |
| **交互动作** | `tea.click()`、`tea.inputText()`、`tea.paste()`、`tea.swipe()`、`tea.pressKey()` |
| **视觉定位** | `tea.fastFindByImage()` *（可选，需配置 `JEV_*`）* |
| **App Map（离线）** | `tea.map.overview()`、`tea.map.inspect()`、`tea.map.route()` |
| **全局同步/输出辅助** | `parseTree(snap)`、`inspect(...values)`、`console.*`、`setTimeout` / `clearTimeout` |

</details>

---

## 自检与开发文档

运行全仓一键验证（TypeScript 类型检查、构建、Vitest 单测、档案自检与 Python 单元测试）：

```bash
npm run verify
```

深入开发规范位于 [`docs/development/`](../development/README.md)：
[开发总览](../development/README.md) · [执行架构](../development/architecture.md) · [MCP 工具契约](../development/mcp.md) · [Helper 协议](../development/helper-protocol.md) · [存储与环境变量](../development/storage.md) · [仓库结构](../development/repo-layout.md) · [设计决策](../development/decisions.md)

---

## 致谢

特别感谢 **DSH 的 CUA（Computer Use Agent）** 为 TEA 提供了核心架构灵感——尤其是单轮 `run_code` REPL 编排范式、按需内联图像与结构化值的 `inspect(...)` 机制，以及克制诚实的单原语工程哲学。

---

## 开源协议

本项目基于 [Apache License 2.0](../../LICENSE) 开源。
