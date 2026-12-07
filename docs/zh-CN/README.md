<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../assets/banner-zh-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="../assets/banner-zh-light.svg" />
    <img src="../assets/banner-zh-light.svg" alt="TEA — Test Engineer Anything" width="100%" />
  </picture>
</p>

<p align="center">
  <a href="../../README.md">English</a> &nbsp;|&nbsp; <strong>简体中文</strong>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js >= 22" />
  <img src="https://img.shields.io/badge/MCP_SDK-v2-0EA5E9?style=flat-square" alt="MCP SDK v2" />
  <img src="https://img.shields.io/badge/Android-已可用-10B981?style=flat-square&logo=android&logoColor=white" alt="Android 已可用" />
  <img src="https://img.shields.io/badge/iOS-开发中-F59E0B?style=flat-square&logo=apple&logoColor=white" alt="iOS 开发中" />
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-blue?style=flat-square" alt="License: Apache-2.0" /></a>
</p>

<p align="center">
  <a href="#tea_run_code">tea_run_code</a> ·
  <a href="#自动建档与-app-map">自动建档</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#系统架构">系统架构</a>
</p>

```text
  ● 测前   tea.map.overview() / route()   → 离线查 App Map，直接复用页面入口与避坑笔记
  ● 测中   tea_run_code（单轮 TS 脚本）    → 隔离 REPL 直驱设备 → 时钟对齐 timeline: + inspect(shot)
  ● 测后   runs/<id>/ + projects/<app>/   → 永久留痕证据 + 自动增量沉淀两层 App Map
```

**单轮编排让每一次测试跑得快；自动建档让下一次测试比上一次更快。** 兼容 Claude Code、Cursor、Codex、Antigravity、VS Code 与 OpenCode。

---

## `tea_run_code`

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../assets/run-code-zh-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="../assets/run-code-zh-light.svg" />
    <img src="../assets/run-code-zh-light.svg" alt="传统单步工具 MCP 与 TEA tea_run_code 对比" width="100%" />
  </picture>
</p>

<table>
<tr>
<td width="52%" valign="top">

**1. Agent 单轮下发 1 段 TypeScript**

```ts
await tea.openApp("com.example.shop");
await tea.click({ matchText: "保存", timeoutMs: 5000 });
const toast = await tea.waitTransient({ matchText: "保存成功" });

const snap = await tea.uiTree();
const badges = parseTree(snap)
  .filter(n => n.id?.includes("badge"))
  .map(n => n.text);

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
   +1.1s  uiTree                           runs/.../0001-uitree.txt
   +1.7s  screenshot                       runs/.../0001-screenshot.jpg
   +1.8s  inspect                          { toast, badges: ["3"] }
                                           [image 1: 内联 MCP 图片块]
```

</td>
</tr>
</table>

<details>
<summary>展开查看底层工程保证（沙箱隔离、按需传图、时钟对齐与诚实原语）</summary>

- **零凭据持久沙箱**：经 TypeScript Compiler API 校验并擦除类型，在 `env: {}` 启动的独立 `node:vm` 子进程中运行（密钥 `JEV_API_KEY`、`fs`、`process`、`eval` 完全不可见）。顶层变量跨轮保留，超时硬 `SIGKILL` 回收。
- **按需零浪费图像管线**：`tea.screenshot()` 自动落盘并返回由 `WeakMap` + `issuedShots` 白名单守护的冻结句柄，仅在传给 `inspect(...)` 时按需读盘内联图片块。
- **时钟校准时间线**：依据 `clockOffsetMs` 将脚本调用、`inspect` 输出与设备事件（`page_changed`、`toast`、`notification`、`crash`、`anr`、`watchdog`）归并为一条完整 `timeline:`。
- **诚实单路径原语**：严禁静默跨通道降级（`inputText` 绝不改剪贴板，`paste` 显式调用），动作仅承诺 `{ dispatched: true }`，坐标/视觉点击带 `screen_geometry_changed` 几何守卫，`uiTree` 内置 1 秒自动节流。

</details>

---

## 自动建档与 App Map

当次运行的动态证据与跨轮复用的应用地图严格分层，通过 `source_run` 建立双向溯源：

<table>
<tr>
<td width="50%" valign="top">

**`runs/<run_id>/`** — *当次运行不可变证据*
- `trace.jsonl` — 全链路脚本调用与设备事件
- `shots/` 与 `trees/` — 实拍原图与紧凑界面树
- `logs/` — Crash / ANR / Watchdog 诊断日志
- `result.md` — 合规结构化测试报告

</td>
<td width="50%" valign="top">

**`projects/<项目名>-<platform>/`** — *跨轮稳定 App Map*
- `pages/**` — `Page → Page` 路由树 + 单页 `## 测试注意`
- `features/*.md` — 单层平铺的 `Page → Feature` 面板/浮层
- `notes/general.md` — 仅收录跨页面应用级通用规律
- `screenshots/` — 精选参考图副本

</td>
</tr>
</table>

<details>
<summary>展开查看增量建档、离线寻路与离线整理（Dreaming）流程</summary>

1. **测前离线查图（`tea.map.*`）**：调用 `preflight` 前先离线执行 `tea.map.overview({ workspaceRoot, includeAudit: true })` 与 `tea.map.route({ from, to })`，直接复用已有路径、`unexplored` 前沿与页面坑点，零设备开销。
2. **测试/探索增量建档（`tea-archive`）**：每攒满 2～3 个新页面（及收尾前）将稳定结构写入正交两层地图，附带 `updated_at` / `source_run` 溯源，不混入当次动态数据或明文凭据。
3. **测试注意点按作用域单一归属**：单页坑点写进对应页的 `## 测试注意`，只有跨页面通用规律才进 `notes/general.md`，杜绝全局上下文膨胀。
4. **离线整理（Dreaming）与自检**：无需设备随时可唤起 `tea-archive` 整理模式，下沉零散笔记、清理孤儿参考图、经 `check_notes.py --move` 原子改名迁移，并由 [`check_notes.py`](../../skills/tea-archive/scripts/check_notes.py) 校验 `0 Error`。

</details>

---

## 快速开始

**环境要求**：Node.js `>= 22` · Android `adb` · JDK 17 + Android SDK *（可选：Python 3 用于档案自检）*

```bash
git clone https://github.com/cipherTing/TEA.git && cd TEA
npm install && npm run build
cd apps/android-helper && ./gradlew assembleRelease && cd ../..
```

> [!NOTE]
> `adb` 与编译后的 APK 自动探测路径；调用 `preflight` 自动在设备端安装与核验 Helper。

**标准 MCP 配置**（Cursor / Antigravity / 通用客户端）：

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
<summary>其他客户端接入（Claude Code、VS Code、Codex CLI、OpenCode）</summary>

- **Claude Code**：`claude mcp add tea -- node /path/to/TEA/mcp_server/dist/main.js`
- **VS Code**：`code --add-mcp '{"name":"tea","command":"node","args":["/path/to/TEA/mcp_server/dist/main.js"]}'`
- **Codex CLI**（`~/.codex/config.toml`）：
  ```toml
  [mcp_servers.tea]
  command = "node"
  args = ["/path/to/TEA/mcp_server/dist/main.js"]
  ```
- **OpenCode**（`opencode.json`）：
  ```json
  { "mcp": { "tea": { "type": "local", "command": ["node", "/path/to/TEA/mcp_server/dist/main.js"] } } }
  ```

</details>

<details>
<summary>可选：开启亚秒级视觉元素定位（<code>tea.fastFindByImage</code>）</summary>

语义树自动化零配置开箱即用。遇到无标签图标或 WebView 时，在 `tea` 服务 `env` 中补充：

| 变量 | 必填 | 说明 |
|---|---|---|
| `JEV_PROVIDER` | 是 | `typesafe` 或 `openrouter` |
| `JEV_API_KEY` | 是 | API Key（对 REPL 沙箱隔离） |
| `JEV_BASE_URL` | 是 | `https://api.typesafe.ai` 或 `https://openrouter.ai` |
| `JEV_MODEL` | 是 | `jev-latest` 或 `typesafe/jev-latest` |
| `JEV_TIMEOUT_MS` / `JEV_LONG_CONTEXT` | 否 | 默认 `10000` / `true` |

</details>

**发给 Agent 的第一条验证指令**（通过 `adb` 连接 Android 设备后）：

```text
用 TEA 连接我的 Android 设备，打开系统「设置」并进入「关于手机」，确认页面正常加载后结束会话并给我一份简短摘要。
```

**配套 Agent Skills**（`cp -R skills/tea skills/tea-archive ~/.claude/skills/`）：
[`skills/tea`](../../skills/tea/SKILL.md)（测试方案确认门、`tea_run_code` 编排与报告） · [`skills/tea-archive`](../../skills/tea-archive/SKILL.md)（App Map 自动建档、Dreaming 离线整理与 `check_notes.py`）。

---

## 系统架构

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../assets/architecture-zh-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="../assets/architecture-zh-light.svg" />
    <img src="../assets/architecture-zh-light.svg" alt="TEA 三层系统架构图" width="100%" />
  </picture>
</p>

| 平台 | 状态 | 设备侧实现 |
|---|---|---|
| **Android** | ![已可用](https://img.shields.io/badge/已可用-10B981?style=flat-square) | `apps/android-helper/`（API 26+，无头纯原生 Framework APK，ADB forward 环回 HTTP） |
| **iOS** | ![开发中](https://img.shields.io/badge/开发中-F59E0B?style=flat-square) | `apps/ios-helper/` — 开发中 |

<details>
<summary>展开查看 5 个顶层 MCP 工具与 18 个 <code>tea.*</code> 运行时 API</summary>

**5 个顶层工具**：`preflight`（锚定设备与建会话） · `tea_get_api_reference`（平台速查手册） · `tea_run_code`（隔离持久 TS/JS REPL） · `tea_reset`（重启 REPL Worker） · `landing`（结束会话并留存 `runs/`）

| 分类 | `tea_run_code` 内异步方法 |
|---|---|
| **自省** | `tea.getCapabilities()` |
| **应用生命周期** | `tea.listApps()`、`tea.openApp()`、`tea.openUrl()`、`tea.closeApp()` |
| **观察与等待** | `tea.uiTree()`、`tea.findElements()`、`tea.screenshot()`、`tea.waitTransient()` |
| **交互动作** | `tea.click()`、`tea.inputText()`、`tea.paste()`、`tea.swipe()`、`tea.pressKey()` |
| **视觉定位** | `tea.fastFindByImage()` *（可选，需 `JEV_*`）* |
| **App Map（离线）** | `tea.map.overview()`、`tea.map.inspect()`、`tea.map.route()` |
| **全局辅助** | `parseTree(snap)`、`inspect(...values)`、`console.*`、`setTimeout` / `clearTimeout` |

</details>

---

**一键自检**：`npm run verify` · **开发文档**：[总览](../development/README.md) · [执行架构](../development/architecture.md) · [MCP 契约](../development/mcp.md) · [Helper 协议](../development/helper-protocol.md) · [存储与配置](../development/storage.md) · [设计决策](../development/decisions.md)

**致谢**：特别感谢 **DSH 的 CUA（Computer Use Agent）** 为 TEA 提供了核心思路——尤其是单轮 `run_code` REPL 编排、按需 `inspect(...)` 图像/值检查管线与诚实单原语工程哲学。

**开源协议**：[Apache License 2.0](../../LICENSE)
