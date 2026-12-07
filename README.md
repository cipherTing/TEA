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
  <img src="https://img.shields.io/badge/iOS-开发中-F59E0B?style=flat-square&logo=apple&logoColor=white" alt="iOS 开发中" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-blue?style=flat-square" alt="License: Apache-2.0" /></a>
</p>

<p align="center">
  <a href="#tea-如何工作">工作流程</a> ·
  <a href="#为什么-tea-这么快">为什么这么快</a> ·
  <a href="#安装与上手">安装与上手</a> ·
  <a href="#使用手册">使用手册</a>
</p>

**TEA（Test Engineer Anything）** 让任意支持 MCP 的 AI Agent（Claude Code、Cursor、Codex、Antigravity、VS Code、OpenCode）像真实移动端测试工程师一样工作——开测前先查阅已有应用文档，和你确认测试方案后再动手，真机跑完测试流程后输出带证据的测试报告，并同步沉淀应用档案供后续复用。

---

## TEA 如何工作

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/workflow-zh-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/workflow-zh-light.svg" />
    <img src="docs/assets/workflow-zh-light.svg" alt="TEA 如何工作：下达任务、查阅档案、确认方案、执行测试、输出归档" width="100%" />
  </picture>
</p>

测试执行与文档沉淀是同一套闭环：动手前先查已有应用档案、对齐测试范围与禁区；测试结束后留存过程记录并把新页面和注意点更新进档案，让下一次测试不再从头摸索。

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

## 安装与上手

**环境要求**：Node.js `>= 22` · Android `adb` *（可选：Python 3，用于校验档案格式；无需安装 JDK 或 Android SDK）*

> [!NOTE]
> `tea-mcp` 已内置签名后的 Android Helper APK；执行 `preflight` 时会自动安装并按版本覆盖升级设备端 Helper。

**1. 注册 MCP 服务**（Cursor / Antigravity / 标准 MCP 客户端）：

```json
{
  "mcpServers": {
    "tea": {
      "command": "npx",
      "args": ["-y", "tea-mcp"],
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
| `TEA_ADB` | **是** | 本机 `adb` 可执行文件路径（如 macOS `/Users/<用户名>/Library/Android/sdk/platform-tools/adb`） |
| `JEV_PROVIDER` | 否 | 视觉定位服务商（按 System One 格式填 `typesafe`，亦支持 `openrouter`）；不用 `tea.fastFindByImage` 时可删除 4 个 `JEV_*` 字段 |
| `JEV_API_KEY` | 否 | 视觉定位服务 API 密钥（启用 `tea.fastFindByImage` 时与其余 3 项一起填写） |
| `JEV_BASE_URL` | 否 | 服务地址（System One 格式填 `https://api.typesafe.ai`；OpenRouter 填 `https://openrouter.ai`） |
| `JEV_MODEL` | 否 | 模型名称（System One 格式填 `jev-latest`；OpenRouter 填 `typesafe/jev-latest`） |

<details>
<summary>其他客户端配置（Claude Code、VS Code、Codex CLI、OpenCode）</summary>

- **Claude Code**：
  ```bash
  claude mcp add tea -e TEA_ADB=/path/to/adb -- npx -y tea-mcp
  ```
  *（可选：如需启用视觉定位，追加 `-e JEV_PROVIDER=typesafe -e JEV_API_KEY=your-api-key -e JEV_BASE_URL=https://api.typesafe.ai -e JEV_MODEL=jev-latest`）*
- **VS Code**：
  ```bash
  code --add-mcp '{"name":"tea","command":"npx","args":["-y","tea-mcp"],"env":{"TEA_ADB":"/path/to/adb"}}'
  ```
- **Codex CLI**（`~/.codex/config.toml`）：
  ```toml
  [mcp_servers.tea]
  command = "npx"
  args = ["-y", "tea-mcp"]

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
        "command": ["npx", "-y", "tea-mcp"],
        "environment": {
          "TEA_ADB": "/path/to/adb"
        }
      }
    }
  }
  ```

</details>

**2. 安装配套工作流 Skills**（开启方案确认门、测试报告模板与应用档案维护）：

前往 [GitHub Releases](https://github.com/cipherTing/TEA/releases) 下载 `tea-skills-v*.zip`，解压其中的 `tea/` 与 `tea-archive/` 到你的 Agent Skills 目录（例如 `~/.claude/skills/`）：

```bash
unzip tea-skills-v*.zip -d ~/.claude/skills/
```

<details>
<summary>从源码构建（面向开发者）</summary>

需要 Node.js `>= 22`、JDK 17 与 Android SDK：

```bash
git clone https://github.com/cipherTing/TEA.git && cd TEA
npm install && npm run build
cd apps/android-helper && ./gradlew assembleRelease && cd ../..
npm link --workspace=tea-mcp
cp -R skills/tea skills/tea-archive ~/.claude/skills/
```

链接完成后，在 MCP 配置中将 `"command"` 改为 `"tea-mcp"`（移除 `"args"`）即可使用本地构建版本。

</details>

**3. 发出第一条指令**（Android 真机或模拟器已通过 `adb` 连接）：

```text
帮我测一下手机系统设置里的「关于手机」页面，确认能正常打开并显示设备信息。
```

---

## 使用手册

### 常见使用场景

| 你想做什么 | TEA 会怎么配合你 | 配套 Skill |
|---|---|---|
| **执行测试用例 / 复现问题** | 先查已有应用档案 → 输出方案等你确认 → 执行测试流程 → 交付 `runs/<id>/result.md` 报告 | [`skills/tea`](skills/tea/SKILL.md) |
| **探索应用并建立档案** | 逐模块探索页面与交互，把页面结构、入口与注意点增量沉淀进 `projects/<app>-<platform>/` | [`skills/tea`](skills/tea/SKILL.md) + [`skills/tea-archive`](skills/tea-archive/SKILL.md) |
| **整理与校验已有档案** | 归类散落笔记、清理未引用截图、修复失效链接并用 `check_notes.py` 校验（无需连设备） | [`skills/tea-archive`](skills/tea-archive/SKILL.md) |

### 工作区产出说明

<table>
<tr>
<td width="50%" valign="top">

**`runs/<run_id>/`** — *单次测试过程记录*
- `trace.jsonl` — 完整操作与设备事件记录
- `shots/` 与 `trees/` — 原始截图与界面树快照
- `logs/` — Crash / ANR 诊断日志
- `result.md` — 结构化测试报告

</td>
<td width="50%" valign="top">

**`projects/<app>-<platform>/`** — *可复用应用档案*
- `index.md` — 应用总览与主入口
- `pages/**` — 页面层级、跳转路径与单页注意点
- `features/*.md` — 弹窗、抽屉与子面板说明
- `notes/general.md` 与 `screenshots/` — 全局规律与参考图

</td>
</tr>
</table>

### 平台支持

| 平台 | 状态 | 说明 |
|---|---|---|
| **Android** | ![已可用](https://img.shields.io/badge/已可用-10B981?style=flat-square) | API 26+，`preflight` 时自动安装设备端 Helper APK |
| **iOS** | ![开发中](https://img.shields.io/badge/开发中-F59E0B?style=flat-square) | 开发中（`apps/ios-helper/`） |

<details>
<summary>速查手册：5 个 MCP 工具与 <code>tea.*</code> 脚本 API</summary>

**MCP 工具**：`preflight`（连接设备并准备 Helper）· `tea_get_api_reference`（获取平台 API 手册）· `tea_run_code`（运行 TS/JS 测试脚本）· `tea_reset`（重置脚本环境）· `landing`（结束会话并保留 `runs/`）

| 分类 | `tea_run_code` 内部可用方法 |
|---|---|
| **会话信息** | `tea.getCapabilities()` |
| **应用与链接** | `tea.listApps()`、`tea.openApp()`、`tea.openUrl()`、`tea.closeApp()` |
| **观察与等待** | `tea.uiTree()`、`tea.findElements()`、`tea.screenshot()`、`tea.waitTransient()` |
| **交互操作** | `tea.click()`、`tea.inputText()`、`tea.paste()`、`tea.swipe()`、`tea.pressKey()` |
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

**开源协议**：[Apache License 2.0](LICENSE)
