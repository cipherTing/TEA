# 工作目录与运行配置

`preflight` 使用调用方传入的 `workspace_root`，在其中创建 `runs/<run_id>/`（含 `shots/`、`trees/` 与 `logs/` 子目录）并返回 `run_id` 与电脑本地时间 `started_at`（如 `2026-12-08T15:01:25`，不带 `Z` 或 `±HH:MM` 时区后缀），并在会话期间写入全链路 `trace.jsonl`（每条记录的 `ts` 同样使用电脑本地时间含毫秒，`session_start` 附带运行时 `platform` 与脱敏的 `vision_config_status`）。`<run_id>` 由会话开始时的本地日期和 10 位小写十六进制随机字符组成，例如 `2026-11-19-a3f27c91bd`。遇到重名会重新生成后缀。应用地图与应用级通用笔记放在 `projects/<项目名>-<platform>/`（目录名按系统家族以 `-android` 或 `-ios` 结尾，`ios-simulator` 与 `ios-device` 共享 `-ios` 档案）。`tea.screenshot()` 抓到的图片自动保存于 `runs/<run_id>/shots/`（默认 `.jpg`，Android API < 30 走 `screencap` 时保存为 `.png`，并在活跃 `Session.issuedShots` 登记合法句柄，供 `tea.fastFindByImage()` 与按需精选的 `inspect(...)` 跨轮异步读盘），每次 `tea.uiTree()` 抓取的紧凑界面树自动保存于 `runs/<run_id>/trees/`（路径随 `savedPath` 返回并记入 `timeline:`），崩溃、ANR 与 Watchdog 日志（`crash-*.log`、`anr-*.log`、`watchdog-*.log`）保存在 `runs/<run_id>/logs/`。Agent 将本轮结果写到 `runs/<run_id>/result.md`（须含合规 YAML 头部且 `platform` 按系统家族写 `android` 或 `ios`，详见 `skills/tea/references/test-results.md`），可直接按相对路径引用 `shots/...`、`trees/...`、`logs/...` 与 `../../projects/...`。`landing` 返回 `run_id`、`started_at`、`ended_at`、`duration_s` 及产物路径（含 `shots_dir`、`trees_dir`、`logs_dir`），且 `landing` 与会话替换**不会**删除 `trace.jsonl`、`shots/`、`trees/` 或 `logs/`。

会话目标、最新页面、上次 `uiTree()` 返回时刻和观察几何尺寸保存在 MCP 进程内存里；截屏落盘至 `shots/`、层级树落盘至 `trees/`，不保存跨步像素对比缓存。

## 环境变量

| 变量 | 默认 | 作用 |
|---|---|---|
| `TEA_ADB` | 自动探测 | Android `adb` 可执行文件路径 |
| `TEA_HELPER_APK` | 自动探测 | Android Helper APK 路径 |
| `TEA_IOS_HELPER_CACHE_DIR` | `~/.TEA/ios-helper/<version>-<arch>-<xcodeTag>-<sourceHash>` | iOS Simulator Helper 构建缓存目录 |
| `TEA_IOS_HELPER_DIR` | 自动探测 | 显式指定 `apps/ios-helper` 目录（供 `setup-helper.mjs` 与 `preflight` 在非源码仓库工作区定位构建脚本、源码哈希与未签名 `.ipa`） |
| `TEA_WDA_CACHE_DIR` | `~/.TEA/cache/WebDriverAgent/v16.15.3` | `apps/ios-helper/scripts/ensure-wda.sh` 拉取并缓存固定版本 `appium/WebDriverAgent` 源码的目录 |
| `TEA_WDA_DIR` | 未设置（按需自动拉取缓存） | 显式指定本地 `WebDriverAgent` 源码目录，跳过联网下载（供离线或自定义构建覆盖） |
| `TEA_IOS_HELPER_IPA` | 自动探测 | iOS 真机预编译未签名 `arm64` `.ipa` 路径 |
| `TEA_IOS_PROVISIONING_PROFILE` | 自动探测 | iOS 真机重签用 `.mobileprovision` 描述文件路径 |
| `TEA_IOS_DEVICE_LAUNCH_MODE` | 按真机系统版本自动分派 | 可选 `devicectl` \| `xctestrun`：默认真机主版本 `< 27` 走 `devicectl device process launch --no-activate`，`>= 27` 走基于已重签 `.app` 生成临时 `.xctestrun` 的 `xcodebuild test-without-building`（两者均零编译、零 `sudo`） |
| `TEA_MCP_DIST` | 自动探测 | 显式指定已编译的 `tea-mcp` `dist/` 目录（供脱离仓库单独存放的 `skills/tea/scripts/setup-helper.mjs` 加载 `device/setup.js`） |

- **Android 自动探测**：APK 顺序为 `TEA_HELPER_APK` → `<cwd>/apps/android-helper/app/build/outputs/apk/{debug,release}/...` → `<repo>/apps/android-helper/...` → npm 包内置 `<pkg>/apks/app-release.apk`。`adb` 顺序为 `TEA_ADB` / `ADB` → `ANDROID_HOME` / `ANDROID_SDK_ROOT` / `$HOME/Library/Android/sdk` / `$HOME/Android/Sdk` → `PATH` 里的 `adb`。
- **iOS Helper `WebDriverAgentLib` 拉取与构建缓存**：
  - `apps/ios-helper/scripts/build-simulator.sh` 与 `apps/ios-helper/scripts/build-device-unsigned.sh` 均自动调用 `apps/ios-helper/scripts/ensure-wda.sh`（支持 `--force` 与 `--print-path`）：未设置 `TEA_WDA_DIR` 时，按固定版本 `appium/WebDriverAgent` `v16.15.3`（commit `02cb92f0e93c8b021443bcbb8eeb80932c113220`，BSD-3-Clause）下载 tarball（需 `curl` 与 `tar`）、校验 SHA-256、原子换入 `${TEA_WDA_CACHE_DIR:-~/.TEA/cache/WebDriverAgent/v16.15.3}` 并写入 `.tea-wda-stamp`（后续命中直接跳过下载）；随后更新已由 `.gitignore` 忽略的本地符号链接 `apps/ios-helper/build/WebDriverAgent` 供 `TeaHelper.xcodeproj` 编译链接 `WebDriverAgentLib.framework`。
  - iOS 模拟器源码哈希（`build-simulator.sh` 与 `mcp_server/src/device/ios/simulator-build.ts` 保持字节级一致）覆盖 `Host/`、`Runner/`、`Packages/TeaIosCore/Sources/` 下的 `.swift` / `.h` / `.m` / `.plist` / `.pbxproj`，以及 `Packages/TeaIosCore/Package.swift`、`TeaHelper.xcodeproj/project.pbxproj`、`TeaHelper.xcodeproj/xcshareddata/xcschemes/TeaHelperUITests.xcscheme` 与 `scripts/ensure-wda.sh`；更新 WDA 固定版本、Scheme 诊断截屏配置或桥接源码时自动失效旧缓存（`build-simulator.sh --force` 重编前会先清理残留的旧 `*.xctestrun`）。
- **iOS 真机自动探测与缓存**：
  - 未签名 `.ipa`：`TEA_IOS_HELPER_IPA` → 工作区/仓库（含 `TEA_IOS_HELPER_DIR`）`apps/ios-helper/build/device/TeaHelper-unsigned-arm64.ipa` → `~/.TEA/ios-helper/device/<version>/TeaHelper-unsigned-arm64.ipa` → `~/.TEA/ios-helper/device/TeaHelper-unsigned-arm64.ipa`；`build-device-unsigned.sh` 将 `TeaHelper.xcodeproj/xcshareddata/xcschemes/TeaHelperUITests.xcscheme` 纳入新鲜度检查并支持 `--force`；`preflight` 缺失时直接报 `helper_setup_required`（绝不静默编译），由 `setup-helper.mjs --platform ios-device`（含 `--force` 在未显式指定 `--ipa` / `TEA_IOS_HELPER_IPA` 时自动触发重编）在源码仓库内实时流式编译或提示补充 `--ipa` / `TEA_IOS_HELPER_IPA`。
  - `.mobileprovision`：`TEA_IOS_PROVISIONING_PROFILE` → `~/Library/Developer/Xcode/UserData/Provisioning Profiles/` → `~/Library/MobileDevice/Provisioning Profiles/`（按 `UUID` 去重，过滤过期与不匹配目标真机 UDID 或缺失有效本机签名证书的条目）。
  - 重签缓存：宿主机重签后的 Runner 产物由 `setup-helper.mjs` 写入并缓存于 `~/.TEA/ios-helper/device/resigned/` 下，按 `(udid, ipaSha256, profileUuid, certSha1, runnerBundleId)` 隔离复用（默认 Bundle ID `dev.tea.helper.uitests.xctrunner`）；`preflight` 仅只读核对缓存与设备已装状态。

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
