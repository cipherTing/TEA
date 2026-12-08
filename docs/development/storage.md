# 工作目录与运行配置

`preflight` 使用调用方传入的 `workspace_root`，在其中创建 `runs/<run_id>/`（含 `shots/`、`trees/` 与 `logs/` 子目录）并返回 `run_id` 与电脑本地时间 `started_at`（如 `2026-12-08T15:01:25`，不带 `Z` 或 `±HH:MM` 时区后缀），并在会话期间写入全链路 `trace.jsonl`（每条记录的 `ts` 同样使用电脑本地时间含毫秒）。`<run_id>` 由会话开始时的本地日期和 10 位小写十六进制随机字符组成，例如 `2026-11-19-a3f27c91bd`。遇到重名会重新生成后缀。应用地图与应用级通用笔记放在 `projects/<项目名>-<platform>/`（目录名以 `-android` 或 `-ios` 结尾）。`tea.screenshot()` 抓到的图片自动保存于 `runs/<run_id>/shots/`（默认 `.jpg`，Android API < 30 走 `screencap` 时保存为 `.png`，并在活跃 `Session.issuedShots` 登记合法句柄，供 `tea.fastFindByImage()` 与按需精选的 `inspect(...)` 跨轮异步读盘），每次 `tea.uiTree()` 抓取的紧凑界面树自动保存于 `runs/<run_id>/trees/`（路径随 `savedPath` 返回并记入 `timeline:`），崩溃、ANR 与 Watchdog 日志（`crash-*.log`、`anr-*.log`、`watchdog-*.log`）保存在 `runs/<run_id>/logs/`。Agent 将本轮结果写到 `runs/<run_id>/result.md`（须含合规 YAML 头部，详见 `skills/tea/references/test-results.md`），可直接按相对路径引用 `shots/...`、`trees/...`、`logs/...` 与 `../../projects/...`。`landing` 返回 `run_id`、`started_at`、`ended_at`、`duration_s` 及产物路径（含 `shots_dir`、`trees_dir`、`logs_dir`），且 `landing` 与会话替换**不会**删除 `trace.jsonl`、`shots/`、`trees/` 或 `logs/`。

会话目标、最新页面、上次 `uiTree()` 返回时刻和观察几何尺寸保存在 MCP 进程内存里；截屏落盘至 `shots/`、层级树落盘至 `trees/`，不保存跨步像素对比缓存。

## 环境变量

| 变量 | 默认 | 作用 |
|---|---|---|
| `TEA_ADB` | 自动探测 | adb 可执行文件路径 |
| `TEA_HELPER_APK` | 自动探测 | helper APK 路径 |
| `TEA_IOS_HELPER_CACHE_DIR` | `~/.TEA/ios-helper/<version>-<arch>-<xcodeTag>` | iOS Simulator Helper 构建缓存目录 |

APK 自动探测顺序：`TEA_HELPER_APK` → `<cwd>/apps/android-helper/app/build/outputs/apk/{debug,release}/...` → `<repo>/apps/android-helper/...` → npm 包内置 `<pkg>/apks/app-release.apk`。adb 自动探测：`TEA_ADB` / `ADB` → `ANDROID_HOME` / `ANDROID_SDK_ROOT` / `$HOME/Library/Android/sdk` / `$HOME/Android/Sdk` → `PATH` 里的 `adb`。

## Jev 环境配置

配置在同一个 `tea-mcp` 服务的 `env` 中；`preflight` 会自动体检配置完整度（未配置或配置不完整时向 Agent 注入 `<system-reminder>` 提醒勿调用 `tea.fastFindByImage()`，并将脱敏状态记入 `session_start` trace），首次调用 `tea.fastFindByImage()` 时初始化，树路线不要求 Jev 配置。

| 变量 | 要求 | 用途 |
|---|---|---|
| `JEV_PROVIDER` | 必填（无默认值，缺失报错） | 上游 Provider：`typesafe`（官方 TypeSafe SDK）或 `openrouter` |
| `JEV_API_KEY` | 必填（无默认值，缺失报错） | 服务凭证 |
| `JEV_BASE_URL` | 必填（无默认值，缺失报错） | 服务地址（如 `https://api.typesafe.ai` 或 `https://openrouter.ai`） |
| `JEV_MODEL` | 必填（无默认值，缺失报错） | 模型（如 `jev-latest` 或 `typesafe/jev-latest`） |
| `JEV_TIMEOUT_MS` | 可选（默认 `10000`） | 单次请求超时，正整数毫秒（`500..120000`） |
| `JEV_LONG_CONTEXT` | 可选（默认 `true`） | 是否开启长上下文预览请求头（随图片预览头一同默认开启，设为 `false` 可关闭） |

重配环境后需重新启动 MCP 服务。配置文件与日志中不得输出凭证。
