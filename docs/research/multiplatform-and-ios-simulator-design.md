# TEA 多平台化迁移与 iOS 模拟器适配设计方案

> **文档状态**：**历史设计基线（2026-12-06 阶段一已落地；部分细节已由后续对齐修订）**。  
> **最新现行基准**：2026-12-08–10 实施并合入 `dev/0.1.2` 的修订见 [ios-alignment-tracker.md](ios-alignment-tracker.md) 与 `docs/development/`（其中 `tea.paste` 已废弃并改为双端 `tea.setClipboard` + Android `pressKey("paste")`；iOS 已移除 `hittable` 与 `swipe` 安全区夹紧；iOS 前台字段已定稿为 `app` / `app_changed`；`device/ios-simulator.ts` 已拆分为 `device/ios/` 模块群；`ios-simulator` 截屏已统一走设备内 Helper `GET /screenshot`；首次构建/重签/装包已拆出 `preflight` 收口至 `setup-helper.mjs`；执行层 `platform` 枚举定稿拆分为 `ios-simulator` / `ios-device` 且归档输出统一 `projects/<name>-ios/`）。  
> **设计基准日期**：2026-12-06  
> **仓库代码基线**：`87aac8c`（`main`）  
> **关联调研文档**：[ios-automation-ecosystem-survey.md](ios-automation-ecosystem-survey.md)

---

## 一、目标范围与顶层设计原则（2026-12-06 初始基线）

1. **首期目标平台范围**：在保持现有 Android 真机/模拟器能力 **100% 可用**的前提下，首期先落地 **iOS 模拟器（Simulator）**，该阶段暂不引入 iOS 真机签名、CoreDevice/RemoteXPC 隧道、`pymobiledevice3` / `go-ios` 等真机栈（后续已确定在执行层扩展 `ios-device` 枚举并保持归档文档 `-ios` 统一）。
2. **跨平台抽象的“度”**：
   - 不强行用一套话术抹平不同操作系统的本质差异，也不为了表面“双端交集”裁掉单平台真实有用的信号（如 Android 的 `clickable`）；
   - **通用骨架与无伤大雅的命名统一收口**（如 `appId`、`matchLabel`、`matchType`、统一物理像素坐标系）；
   - **真实的平台能力差异通过 `tea_get_api_reference({ platform })` 按平台注入**，让调用方顺应目标平台的原生能力与约束（借鉴 CUA `environment` 注入思路）。
3. **严守 DSH 单原语与诚实工程哲学**：
   - 一个工具动作 = 一个诚实、原子、单通道的 OS 原语，**严禁在工具内部暗藏跨步骤复合宏或隐式降级**；
   - 任何系统侧约束导致的实际行为调整（如 iOS 滑动触发安全区收紧）必须**显式给出警告与实际执行坐标**，绝不静默篡改。
4. **开发期演进约束**：
   - 开发期全程保持 Android 功能 100% 可行可用，**`PlatformSchema` 暂不放开 `"ios"` 枚举值**，直到 iOS 模拟器完整跑通验证后再对外放开。

---

## 二、总体架构与底座分工（已确认）

### 2.1 Provider 抽象与 Android 存量逻辑保留
- 在 `mcp_server/src/device/types.ts` 定义平台中立的 `DeviceProvider` 接口；`Session` / `SessionManager` 解除对具体类 `AndroidProvider` 的直接耦合，按 `preflight.platform` 路由。
- `Connection` 剔除 Android 专属字段（如 `sdkInt` 下沉为 `AndroidProvider` 内部连接细节）。
- **Android 应用列表权限补齐（AOSP + 全系国产 ROM）**：
  - AOSP 标准权限 `android.permission.QUERY_ALL_PACKAGES` 与 `<queries>` 已在 `AndroidManifest.xml` 声明（Android 11+ 安装即生效，无需运行时授权）；
  - 将 `ensureAppListPermission` 从 `SessionManager.start()` 收口进 `AndroidProvider.prepare()`，在**保留现有小米 MIUI `10022` 分支**的同时，对**其他所有声明了 `com.android.permission.GET_INSTALLED_APPS`（T/TAF 108-2022 统一标准，如 ColorOS / OriginOS / MagicOS / HarmonyOS）的设备**补充通用授权：依次尝试 `pm grant --user current <pkg> com.android.permission.GET_INSTALLED_APPS` 与字符串 appop `cmd appops set --user current <pkg> GET_INSTALLED_APPS allow` / `android:get_installed_apps allow`（失败仅记入 `warnings`，不阻断会话）。
- **Android Helper 内部两处 `isScrollable` 逻辑暂保留**：`AnchorContainerResolver.kt` 与 `HierarchyViewport.kt` 均暂不动，保持现状。

### 2.2 iOS 模拟器底座：自研轻量 Swift Helper + `xcrun simctl`
- **设备侧 Helper（`apps/ios-helper/`）**：自研轻量 Swift `XCTest` UI Testing Bundle（与 `apps/android-helper/` 对称），模拟器免签名运行，通过本机 loopback HTTP 提供 TEA 自己的 Helper 协议（抓树、合并 `com.apple.springboard` 弹窗/权限框与键盘、修正跨进程坐标偏移、选择器查找与等待、手势派发、单步键入、`Cmd+V` 粘贴、按键、状态与系统通知监听）。
- **宿主机侧（`mcp_server/src/device/ios-simulator.ts`）**：直接复用 Xcode 自带 `xcrun simctl`（设备枚举、App 列表/启停/深链、剪贴板 `pbcopy`、系统日志流）与 macOS 本地崩溃目录 `~/Library/Logs/DiagnosticReports/*.ips`。

### 2.3 统一坐标系契约（已确认）
- **对外契约全平台统一物理像素（与截图 1:1 对齐）**：`uiTree` / `parseTree` 的 `bounds`、`screenshot` 的 `width`/`height`、`fastFindByImage` 的 `center`/`box`、`click` / `swipe({ unit: "px" })` 以及 `ObservationState.geometry` 全部位于同一像素空间。
- **iOS 边界换算**：iOS Provider / `ios-helper` 连接时读取设备缩放因子 `scale`（`@2x` / `@3x`）：
  - 读树输出：`frame (pt) * scale → px`；
  - 动作派发：`px / scale → pt`。

---

## 三、`tea_get_api_reference` 与对外命名契约（已确认）

### 3.1 `tea_get_api_reference({ platform })` 规则
- 增加 `platform` 参数（复用全局 `PlatformSchema`，iOS 未就绪前仅接受 `"android"`，就绪后放开 `"android" | "ios"`）；调用时机不变（`preflight` 前后均可调用）。
- **三态行为**：
  1. **当前存在活跃会话**：始终以活跃会话的 `session.platform` 为准返回对应平台文档（忽略入参）；若调用方传入的 `platform` 与当前会话平台不一致，仍返回活跃会话平台的文档，并**附带明确提醒**；
  2. **无活跃会话 + 传入 `platform`**：返回所请求平台的文档；
  3. **无活跃会话 + 未传 `platform`**：**直接报错**（提示需传入 `platform` 或先执行 `preflight`）。
- 文档内部按「**通用核心层 + 当前平台差异层**」单一真源拼装，确保测试单个平台时上下文中不掺杂另一平台的无关规则。

### 3.2 跨平台统一命名与节点属性边界
- **直接全量改名，不留旧别名**：严格遵循 TEA「单拼写 camelCase + 拒绝未知键」契约，直接废除旧键名 `package`、`matchContentDesc`、`matchClass`，全仓同步更新 MCP Server、Android Helper、Skills、文档与单测。
- **应用标识**：原 `package` 统一更名为 **`appId`**（`listApps` 返回项、`openApp`/`closeApp` 对象入参、`parseTree` 节点属性），并在提示词/文档中明示：**`appId` 在 Android 对应 package name，在 iOS 对应 bundle identifier**。
- **选择器（`Selector`）**：保留 `match*` 前缀风格，换掉 Android 专属词：
  - `matchContentDesc` → **`matchLabel`**
  - `matchClass` → **`matchType`**（值保持各平台原生类型，Android 为控件类名、iOS 为控件角色名，不做有损翻译）
  - 其余 `matchText`、`matchId`、`anchorText`、`matchIndex`、`matchMode` 保持不变。
- **紧凑树原始文本与 `parseTree` 节点属性全栈同步**：
  - `TreeDumper.kt`（Android Helper APK）输出的紧凑树文本同步将 `package="..."` 改为 `app-id="..."`、`content-desc="..."` 改为 `label="..."`（`tree-parser.ts` 同步解析），保证原始树文件（`runs/<id>/trees/*.txt`）与 `parseTree()` 对象字段全栈一致。
  - 公共字段：`tag`、`depth`、`appId`（原 `package`）、`id`、`text`、`label`（原 `contentDesc`）、`hint`、`bounds`、`visible`、`clipped`、`clippedEdges`、`enabled`、`checked`、`focused`、`selected`、`password`、`children`、`parent`。
  - 平台真实特有字段（不裁减、不互相冒充，仅在对应平台的 `tea_get_api_reference` 中声明）：
    - **Android**：继续完整保留 `clickable`、`longClickable`、`checkable`、`focusable`、`inputType`；
    - **iOS**：输出 `hittable`、`value` 及原生控件角色 `tag`（如 `Button`、`TextField`、`StaticText` 等）。

---

## 四、双端行为边界（六大核心差异，已确认）

| # | 能力 | Android 行为 | iOS 模拟器行为 |
|---|---|---|---|
| **①** | **`tea.inputText`**<br>*(派别 A · DSH 单原语)* | 保持现状：单一路径无障碍 `ACTION_SET_TEXT` 原子设值（支持覆盖与 `value: ""` 清空；被拒报 `set_text_rejected` / `not_editable`，零降级）。 | **严格单步字符流追加键入**（`_XCT_sendString` / `typeText`），**严禁在内部暗藏 `Cmd+A + Delete` 清空复合宏**，iOS 版不暴露假装能原子覆盖的 `append` 参数。<br>• 清空旧文本由调用方显式控制（点清除按钮或 `pressKey("backspace", { count })`）；<br>• 长文本与中文由调用方显式调 `tea.paste(text)`（底层 `simctl pbcopy` + 单步 `Cmd+V`）。 |
| **②** | **`tea.pressKey`** | 支持 `home`、`enter`、`backspace` + Android 专属 `back`、`recents`、`notifications`。 | 支持 `home`、`enter`、`backspace`（文档仅列此三键）；调用 `back`/`recents`/`notifications` 时**直接明确报错（`unsupported_key`）**，不拿左边缘滑动硬模拟。 |
| **③** | **`page` 标识** | 返回 `pkg/Activity`；Activity 切换产生 `page_changed`。 | 诚实返回前台 **`bundleId`**（不造假页面类名，App 内切页不伪造 `page_changed`）。 |
| **④** | **`tea.waitTransient` & `timeline:` 瞬态事件** | 全栈取消分裂的 `announcement` 命名，统一合并为 `notification`：`HelperAccessibilityService` 将系统推送通知、`TYPE_ANNOUNCEMENT` 与 `liveRegion` 统一记为 `notification`，`TransientBuffer` 统一等待 `{ toast, notification }`；`waitTransient` 返回 `kind: "toast" \| "notification"`，`timeline:` 同步统一为 `toast` / `notification`。 | 返回系统通知横幅 `kind: "notification"`；App 自己绘制的提示浮层直接忽略，不做树轮询。 |
| **⑤** | **`openApp.entry` / `listApps.entries`** | 保留为 Android 专属（多 Launcher Activity 入口，仅出现在 Android 文档）。 | `listApps` 不返回 `entries`；调用 `openApp(appId, { entry })` 时直接报错 `invalid_argument`。 |
| **⑥** | **崩溃/卡死诊断 & `swipe` 安全区** | 诊断字段保持 Android 真实概念（`crash` / `anr`，不强行重命名泛化）；全屏滑动保持现状。 | 诊断字段按苹果真实概念返回（如 `.ips` 崩溃 / Watchdog 卡死，与 Android 互不影响）；全屏/坐标 `swipe` 增加**安全区保护**（避开顶部状态栏/灵动岛与底部 Home Bar），**若入参或计算出的起止点超出安全区而被收紧，必须附带明确警告，写明实际滑动的起止坐标**。 |

---

## 五、iOS 模拟器工程落地细则（按业界最稳妥方案定型）

1. **`apps/ios-helper` 构建缓存与启动策略**：
   - 源码维护在 `apps/ios-helper/`（不往 Git 塞几十 MB 预编译二进制，避免 Xcode 大版本升级 ABI 失效）；
   - 前置环境明确为 macOS + 完整 Xcode（含 `simctl` 与 `xcodebuild`）；
   - 首次 `preflight({ platform: "ios" })`（或构建脚本）自动执行一次 `xcodebuild build-for-testing` 并将 `.xctestrun` + Runner 产物缓存至 `~/.TEA/ios-helper/<version>-<arch>-<xcode>/`，后续所有会话直接 `xcodebuild test-without-building` 2–4 秒秒启；开发期支持重建覆盖缓存（与 Android Helper 开发策略对称）。
2. **多台 booted 模拟器目标选择**：
   - `preflight({ platform: "ios", device? })` 未传 `device`（UDID）时，仅当存在唯一 1 台 `Booted` 模拟器时自动绑定；0 台或多台 `Booted` 时直接报错并列出候选 UDID，**绝不自动替用户拉起模拟器**（严守零隐藏副作用）。
3. **iOS 模拟器截图通道（单路径定死）**：
   - 一律走宿主机 **`xcrun simctl io <udid> screenshot --type=jpeg -`**（直接 stdout 输出原生物理像素 JPEG，耗时 ~50–150ms，完全绕开 XCTest 主线程和 `testmanagerd`，免疫动画/大树卡死与锁竞争）。
4. **iOS 树值映射与模拟器实测验收口径**：
   - **文本/值语义映射**：展示/按钮类控件将 `label` 写入 `text`；输入类控件（`TextField`/`SecureTextField`/`SearchField`/`TextView`）将 `placeholderValue` 写入 `hint`，并在 `value` 非空且不等于 `placeholderValue`（规避 iOS XCTest 空框回传占位符的著名坑）时将 `value` 写入 `text`（确保脚本读 `node.text` 与 Android 一致）；开关/滑块/滚轮等控件原始值保留在 iOS 特有字段 `value`（`Switch` 同步映射 `checked = (value == "1")`）。
   - **`tea.paste`（`simctl pbcopy` + `Cmd+V`）**：原型期在真实 Xcode Simulator 上覆盖「硬件键盘开 / 关」双状态实测验证中文粘贴稳定性。
   - **`tea.waitTransient`（SpringBoard 通知横幅）**：原型期通过 `xcrun simctl push` 发送测试推送实测验证 `kind: "notification"` 捕获。

---

## 六、改动清单总览

- **底层多平台化迁移（保持 Android 100% 可用，`PlatformSchema` 暂不放开 `"ios"`）**：
  1. 抽 `DeviceProvider` 接口，解耦 `Session`/`SessionManager` 与 `AndroidProvider`（现有 Android 权限检查逻辑原样收口进 `AndroidProvider.prepare()`）；
  2. `tea_get_api_reference({ platform })` 落地（有会话以会话为准+不一致提醒、无会话无参报错、底层按平台拼装）；
  3. 契约全栈改名（`appId` / `matchLabel` / `matchType` + `TreeDumper.kt` 输出 `app-id`/`label` + `tree-parser.ts` 同步）；
  4. `waitTransient` 与 `timeline:` 统一 `announcement` → `notification`，Android `WAITABLE_TRANSIENT_KINDS` 收口为 `{ toast, notification }`；
  5. `tea.getCapabilities()` 动态读取当前会话平台并暴露真实能力；
  6. 全盘同步 `skills/tea/`、`docs/development/`、单测（Kotlin JUnit + Vitest + Python），重编重装 Android Helper APK 并在 Android 真机实测回归。
- **iOS 模拟器接入（跑通验收后再放开 `"ios"` 枚举）**：
  1. 新建 `apps/ios-helper/`（Swift XCTest Runner）与 `mcp_server/src/device/ios-simulator.ts`（`IosSimulatorProvider`）；
  2. 补齐 iOS Simulator `tea_get_api_reference` 平台差异文档与 `swipe` 安全区超界警告；
  3. 放开 `PlatformSchema` 为 `z.enum(["android", "ios"])`；
  4. 本机 Xcode iOS Simulator 全流程端到端实测并出体验报告。
