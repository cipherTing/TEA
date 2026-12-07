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
  <a href="#tea-如何工作">工作闭环</a> ·
  <a href="#框架设计">框架设计</a> ·
  <a href="#一次真实的执行与留痕">执行示例</a> ·
  <a href="#快速开始">快速开始</a>
</p>

**TEA（Test Engineer Anything）** 让任意支持 MCP 的 AI Agent（Claude Code、Cursor、Codex、Antigravity、VS Code、OpenCode）像真实移动端测试工程师一样工作——开测前先离线查阅已知应用档案，与用户对齐方案与禁区，在单轮 TypeScript 沙箱内跑完连贯交互与校验，并将本轮证据与新发现反哺进可演化的 App Map。

---

## TEA 如何工作

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../assets/workflow-zh-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="../assets/workflow-zh-light.svg" />
    <img src="../assets/workflow-zh-light.svg" alt="TEA 完整测试闭环：下达指令、离线查档、确认方案、单轮快测、留痕归档" width="100%" />
  </picture>
</p>

执行与归档是同一套闭环的有机组成部分：**单轮快测**保证当下跑得快、看得准，**留痕与自动归档**让每一次新任务都站在既有认知上起跑，不再反复盲摸。

<details>
<summary>展开查看：单轮执行引擎（<code>tea_run_code</code>）与底层设计保障</summary>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../assets/run-code-zh-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="../assets/run-code-zh-light.svg" />
    <img src="../assets/run-code-zh-light.svg" alt="传统单步工具 MCP 与 TEA tea_run_code 对比" width="100%" />
  </picture>
</p>

- **零密钥持久沙箱**：经 TypeScript Compiler API 擦除类型后，运行在 `env: {}` 启动的独立 `node:vm` 子进程中（无法访问 `JEV_API_KEY`、`fs`、`process`、`eval` 或 `new Function`）。顶层变量跨轮持久保留；硬超时直接 `SIGKILL` 回收。
- **零浪费图像链路**：`tea.screenshot()` 自动落盘并返回由 `WeakMap` + `issuedShots` 白名单保护的冻结句柄 `ScreenshotHandle`，仅在显式传入 `inspect(...)` 时才按需读图内联返回模型。
- **时钟对齐 `timeline:`**：通过 `clockOffsetMs` 对齐宿主机与设备时钟，把脚本调用、`inspect` 输出与设备异步事件（`page_changed`、`toast`、`notification`、`crash`、`anr`）按真实时间顺序交织呈现在同一时间线中。
- **诚实单路径原语**：零隐式兜底（`inputText` 绝不静默改走剪贴板，`paste` 需显式调用）；动作只返回 `{ dispatched: true }`；坐标与视觉点击内置 `screen_geometry_changed` 守卫；`uiTree()` 内置 1 秒防刷节流。

</details>

<details>
<summary>展开查看：留痕证据（<code>runs/</code>）、增量 App Map（<code>projects/</code>）与离线 Dreaming</summary>

每次测试严格隔离「不可变的单轮证据」与「跨轮演进的应用认知」，并通过 `source_run` 建立双向溯源：

<table>
<tr>
<td width="50%" valign="top">

**`runs/<run_id>/`** — *单轮不可变留痕*
- `trace.jsonl` — 完整工具调用与设备事件流
- `shots/` 与 `trees/` — 原始截图与紧凑界面树
- `logs/` — Crash / ANR 诊断日志
- `result.md` — 经核验的测试报告

</td>
<td width="50%" valign="top">

**`projects/<app>-<platform>/`** — *跨轮 App Map*
- `pages/**` — `Page → Page` 主干目录与单页 `## 测试注意`
- `features/*.md` — 平铺 `Page → Feature` 面板与浮层
- `notes/general.md` — 严格跨页全局规律
- `screenshots/` — 精选脱敏参考图副本

</td>
</tr>
</table>

1. **离线查档（`tea.map.*`）**：调用 `preflight` 前，先通过 `tea.map.overview({ workspaceRoot, includeAudit: true })` 与 `tea.map.route({ from, to })` 离线读取已知路径、`unexplored` 前沿与页面坑点，零真机开销。
2. **增量建档（`skills/tea-archive`）**：探索期间每攒满 2～3 个新页面（以及测试收尾前），将稳定页面结构与入口沉淀进 `pages/**` 与 `features/*.md`，并记录 `updated_at` / `source_run` 溯源，绝不混入动态运行数据或明文凭据。
3. **作用域单一归属**：单页特有的交互坑点留在对应页面的 `## 测试注意`，只有真正跨多页的全局规律才进入 `notes/general.md`，杜绝双写膨胀。
4. **离线 Dreaming 与零错误校验**：随时可离线运行 `tea-archive` 收拢散落笔记、清理孤立参考图、通过 `check_notes.py --move` 原子搬迁页面，并用 [`check_notes.py`](../../skills/tea-archive/scripts/check_notes.py) 校验至 **0 Error**。

</details>

---

## 框架设计

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../assets/architecture-zh-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="../assets/architecture-zh-light.svg" />
    <img src="../assets/architecture-zh-light.svg" alt="TEA 一体化框架设计" width="100%" />
  </picture>
</p>

| 平台 | 状态 | 设备驱动层 |
|---|---|---|
| **Android** | ![已可用](https://img.shields.io/badge/已可用-10B981?style=flat-square) | `apps/android-helper/`（API 26+，经 ADB forward 通信的无头纯原生 Framework APK） |
| **iOS** | ![开发中](https://img.shields.io/badge/开发中-F59E0B?style=flat-square) | `apps/ios-helper/` — 开发中 |

<details>
<summary>5 个顶层 MCP 工具与 18 个 <code>tea.*</code> 运行时 API</summary>

**顶层 MCP 工具**：`preflight`（绑定设备并校验 Helper）· `tea_get_api_reference`（按平台获取完整 API 手册）· `tea_run_code`（隔离持久 TS/JS REPL）· `tea_reset`（重置 REPL 进程）· `landing`（结束会话并保留 `runs/` 留痕）

| 分类 | `tea_run_code` 内部可用方法 |
|---|---|
| **能力自省** | `tea.getCapabilities()` |
| **应用生命周期** | `tea.listApps()`、`tea.openApp()`、`tea.openUrl()`、`tea.closeApp()` |
| **观察与等待** | `tea.uiTree()`、`tea.findElements()`、`tea.screenshot()`、`tea.waitTransient()` |
| **交互动作** | `tea.click()`、`tea.inputText()`、`tea.paste()`、`tea.swipe()`、`tea.pressKey()` |
| **亚秒视觉定位** | `tea.fastFindByImage()` *（可选，需配置 `JEV_*`）* |
| **离线 App Map** | `tea.map.overview()`、`tea.map.inspect()`、`tea.map.route()` |
| **沙箱全局辅助** | `parseTree(snap)`、`inspect(...values)`、`console.*`、`setTimeout` / `clearTimeout` |

</details>

---

## 一次真实的执行与留痕

<table>
<tr>
<td width="52%" valign="top">

**1. Agent 在单轮 `tea_run_code` 中提交一段 TypeScript**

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

**2. TEA 返回时钟对齐 `timeline:` 并同步落盘留痕**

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

每一次调用与截图都会自动沉淀至 `runs/<run_id>/`；本轮发现的新页面结构与坑点随后由 `skills/tea-archive` 增量并入 `projects/<app>-<platform>/`，让下一次测试直接起飞。

---

## 快速开始

**环境要求**：Node.js `>= 22` · Android `adb` · JDK 17 + Android SDK *（可选：Python 3，用于档案格式校验）*

```bash
git clone https://github.com/cipherTing/TEA.git && cd TEA
npm install && npm run build
cd apps/android-helper && ./gradlew assembleRelease && cd ../..
```

> [!NOTE]
> `adb` 与编译生成的 APK 会自动探测；执行 `preflight` 时会自动安装并校验设备端 Helper。

**1. 注册 MCP 服务**（Cursor / Antigravity / 标准 MCP 客户端）：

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
<summary>其他客户端配置（Claude Code、VS Code、Codex CLI、OpenCode）</summary>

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
<summary>可选：启用亚秒级视觉定位（<code>tea.fastFindByImage</code>）</summary>

纯界面树测试无需任何视觉密钥；如需定位无文案图标或自绘画面，在 `tea` 服务 `env` 中补充：

| 环境变量 | 必填 | 说明 |
|---|---|---|
| `JEV_PROVIDER` | 是 | `typesafe` 或 `openrouter` |
| `JEV_API_KEY` | 是 | 视觉服务 API 密钥（与 REPL 隔离） |
| `JEV_BASE_URL` | 是 | `https://api.typesafe.ai` 或 `https://openrouter.ai` |
| `JEV_MODEL` | 是 | `jev-latest` 或 `typesafe/jev-latest` |
| `JEV_TIMEOUT_MS` / `JEV_LONG_CONTEXT` | 否 | 默认 `10000` / `true` |

</details>

**2. 安装配套工作流 Skills**（开启开场确认门、报告规范与自动归档闭环）：

```bash
cp -R skills/tea skills/tea-archive ~/.claude/skills/
```

详见 [`skills/tea`](../../skills/tea/SKILL.md)（测试编排与报告交付）及 [`skills/tea-archive`](../../skills/tea-archive/SKILL.md)（App Map 归档、离线 Dreaming 与 `check_notes.py`）。

**3. 发出第一条指令**（Android 真机或模拟器已通过 `adb` 连接）：

```text
用 TEA 先查一下系统设置有没有现成的 App Map，给我出一份进入「关于手机」并校验页面加载正常的简短测试方案，我确认后再执行并汇总归档结果。
```

---

**仓库校验**：`npm run verify` · **开发文档**：[总览](../development/README.md) · [系统架构](../development/architecture.md) · [MCP 契约](../development/mcp.md) · [Helper 协议](../development/helper-protocol.md) · [存储与配置](../development/storage.md) · [设计决策](../development/decisions.md)

**致谢**：特别感谢 **DSH 的 CUA（Computer Use Agent）** 项目，TEA 的 `run_code` REPL 编排范式、按需 `inspect(...)` 观察链路与诚实单原语工程哲学深受其启发。

**开源协议**：[Apache License 2.0](../../LICENSE)
