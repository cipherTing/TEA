# iOS 自动化测试生态与底层技术客观调研存档

> **文档性质**：纯事实与客观技术机制调研存档，**不包含任何技术路线倾向、推荐或选型结论**。  
> **调研日期**：2026-12-09  
> **收录标准**：仅收录截至 2025–2026 仍在活跃维护的主流高星项目（及与主流工具直接绑定的核心底层通信组件）；已归档、暂停维护或低星细分项目均不收录。

---

## 一、高星活跃项目全景技术差异表

下表涵盖传统自动化框架、底层桥接工具、AI Agent 框架与 MCP 生态中的一线高星活跃项目（GitHub Stars 为 2026 年底检索约数）：

| 项目与仓库（Stars 约数） | 类别 | iOS 底层机制 | 界面感知方式 | 动作注入方式 | 模拟器 / 真机支持 | 跨 App 与系统弹窗 | 启动与运行特征 | 分发与环境依赖 | 客观技术边界 |
|---|---|---|---|---|---|---|---|---|---|
| **Appium + XCUITest Driver + WDA**<br>`appium/appium` (~22k+ ⭐)<br>`appium/appium-xcuitest-driver`<br>`appium/WebDriverAgent`<br>`appium/appium-ios`（含 `appium-ios-remotexpc`） | 传统跨平台自动化底座（含 W3C WebDriver 协议） | 设备内 **XCTest（WDA）**；宿主侧按场景走 `simctl`（模拟器）、`xcodebuild` / `devicectl`（macOS）与 Node 内置 `usbmuxd` / `appium-ios-remotexpc` TUN/TAP IPv6 隧道（真机及非 Mac） | 原生无障碍树（XML，私有 `XCAXClient` 支持 `snapshotMaxDepth` 限深）+ WebKit 远程调试切 `WEBVIEW` + 截图 | 4 跳链路：Client → Appium Server → XCUITest Driver → WDA HTTP → XCUITest / 私有事件合成 | 模拟器 + 真机（含 Linux/Docker 非 Mac 宿主机配合 RemoteXPC 隧道） | 支持（含 `SpringBoard` 系统弹窗） | 需运行 Appium Server 与 WDA 两个服务；支持 `usePrebuiltWDA` / `usePreinstalledWDA` 提速 | 本地 Xcode 编译缓存或预编译 WDA；真机需开发者签名；iOS 18+/27+ 走 RemoteXPC 隧道需 `sudo` 建 TUN/TAP | XML 树体量较大；多跳代理带来一定往返开销；WebView 调试在 iOS 16.4+ 受 `isInspectable` 约束；配置矩阵偏重 |
| **Open-AutoGLM**<br>`zai-org/Open-AutoGLM` (~20k–26k ⭐) | 端到端手机 GUI Agent | iOS 侧外接 **WDA** + `iproxy` / Wi-Fi | **纯视觉**（专用多模态模型直接基于截图输出动作与坐标） | WDA HTTP 坐标点击 / 滑动 / 输入 | 模拟器 + 真机 | 支持 | 底层启动取决于 WDA；每步需模型推理 | 需独立部署/编译签名 WDA | 不读取结构化无障碍树；依赖专用视觉模型推理精度 |
| **Maestro**<br>`mobile-dev-inc/Maestro` (~16.6k ⭐) | 声明式 UI 测试框架 + 官方 `maestro mcp` | 设备内**自研轻量 Swift XCTest Runner**（FlyingFox HTTP:22087）+ `simctl` | 无障碍树（Swift 侧生成精简层级并合并 `SpringBoard`，MCP 侧进一步压缩） | 自研 XCTest HTTP 服务端 + `simctl`（支持 `xcodebuild test-without-building` 与 `simctl launch`） | **官方本地仅支持模拟器**（不支持本地 iOS 真机；真机依赖第三方云机房或社区封装如 `maestro-ios-device`） | 支持 | 无独立 WebDriver Server；解压内置预编译包数秒启动 | **发行包内直接预置免签名模拟器 `.app` zip 与 `.xctestrun`**，用户本机不编译（大版本 Xcode 升级偶需维护者重编发版） | 所有 XCTest 特性与跨 iOS 版本适配需项目自行维护 |
| **Midscene (`@midscene/ios`)**<br>`web-infra-dev/midscene` (~15k+ ⭐) | 视觉驱动 UI 自动化框架 | 设备内 **WDA**（HTTP + MJPEG 截屏流） | **纯视觉 VLM**（跳过无障碍树，截图交由通用视觉模型定位坐标） | WDA HTTP 坐标手势 / 键盘输入 | 模拟器 + 真机 | 支持 | 启动取决于 WDA；每步走 VLM（支持动作缓存降低重复推理） | 需本地运行 WDA | 不依赖无障碍树质量（适用 WebView / Flutter / Canvas），但存在视觉推理延迟、Token 消耗及细小控件定位误差 |
| **Detox**<br>`wix/Detox` (~12k+ ⭐) | 灰盒 E2E 测试框架（主攻 RN / 原生自研 App） | **App 进程内动态注入**（模拟器通过 `simctl` + `DYLD_INSERT_LIBRARIES` 注入 `DetoxSync`） | App 进程内存中的原生视图层级（非跨进程无障碍） | 本地 WebSocket 直连进程内库派发 UI 事件，并同步等待 App 空闲 | 模拟器免改源码注入；真机需将框架编入并签名进目标 App | **不支持**（作用域仅限被测 App 进程内部，无法操作 `SpringBoard` 弹窗或其他 App） | 极快；自动监控网络、GCD、RunLoop、动画与 RN Bridge 空闲，无需手工 `sleep` | 按 Xcode/SDK 编译缓存 `Detox.framework` | 强绑定被测 App 构建与同步机制；无法覆盖跨 App 跳转与 OS 级弹窗 |
| **Mobile-MCP**<br>`mobile-next/mobile-mcp` (~11k+ ⭐)<br>`mobile-next/mobilecli`<br>`mobile-next/devicekit-ios` | 跨平台移动 MCP Server | 2026 年 5 月（模拟器）与 9 月（真机）全面以 Go 单二进制 **`mobilecli`** + 自研 Swift XCTest JSON-RPC 服务端 **`devicekit-ios`** 替代 WDA，并彻底移除外部 `go-ios` CLI 依赖（旧 WDA 仅留 `MOBILEMCP_LEGACY_ROBOT=1` 兼容开关） | **无障碍树优先**（压缩文本/短引用或 JSON，提供 `--format raw`）+ 截图/视频流兜底 | 经 `mobilecli` 守护进程 → `devicekit-ios` JSON-RPC 2.0 执行原子操作 | 模拟器 + 真机（本地 iOS 仍需 macOS + Xcode） | 支持 | 模拟器与真机均采用预编译包；`mobilecli` 自动完成真机重签、部署、隧道与拉起 | `mobilecli` 按 OS/CPU 分包（`optionalDependencies`）；`devicekit-ios` 预编 `arm64`/`x86_64` 模拟器包与未签名真机 `.ipa`（需用户提供 `.mobileprovision` / 本地签名证书） | 暴露原子级单步 MCP 工具，不内置多步规划循环；全栈自研 Go 守护进程与 Swift Helper，跨 Apple 版本维护由上游团队全权承担 |
| **DroidRun / Mobilerun**<br>`droidrun/droidrun` (~10k+ ⭐)<br>`mobilerun-ios` | 开源跨平台手机 Agent 框架 | 现活跃方案为主攻真机的 `mobilerun-ios` 单二进制 CLI + 定制预编译未签名 **WDA fork**（原模拟器 `droidrun/ios-portal` 已归档弃用） | 无障碍树 + 可选视觉模式（`--vision`）混合 | REST HTTP 至设备端定制 WDA（另提供可选 VPN Tunnel Runner 变体） | 主攻真机（支持 macOS 及配合 ASC API 的 Linux 无头机群） | 支持 | 预编译 `mobilerun-ios` CLI 负责拉取未签名 WDA、签名部署与隧道连接 | `mobilerun-ios setup` 提供双签名后端：`--backend xcode`（个人 Mac）与 `--backend asc`（App Store Connect `.p8` API 密钥，支持 Linux 无头自动化） | 内置 Python Agent 调度框架；真机仍受 Apple 签名体系约束 |
| **MobileBuildMCP + AXe**<br>`getsentry/MobileBuildMCP`（原 `XcodeBuildMCP`, ~6.6k+ ⭐）<br>`cameroncooke/AXe` (~2.4k+ ⭐) | 苹果构建/调试 MCP + 模拟器无障碍 CLI | **宿主机私有框架直连（跳过 XCTest）**：`FBSimulatorControl`（`IDBKit`）+ `CoreSimulator` + `AccessibilityPlatformTranslation` + `IndigoHID` | 宿主机直接读取模拟器翻译后的无障碍树（`describe-ui`）+ 截图 + Xcode 构建/崩溃日志 | 宿主机直接通过 `IndigoHID` 向模拟器注入虚拟触摸与按键 | UI 操控主力面向**模拟器**（构建/日志支持真机；AXe v2 起扩展部分真机镜像能力） | 支持 | **毫秒级启动**，无需 `xcodebuild` 编译与 XCTest Runner 进程 | 可分发预编译 macOS 二进制；强绑定本机 Xcode 私有框架符号 | 依赖 Apple 未公开私有框架，Xcode 大版本升级可能出现符号不兼容；无设备内 `isHittable` 与常驻事件循环 |
| **Meta IDB**<br>`meta/idb`（原 `facebook/idb`, ~5.4k+ ⭐） | 底层 iOS 自动化 CLI / gRPC 桥 | **宿主机私有框架直连（跳过 XCTest）**：`idb-companion` 封装 `FBSimulatorControl` | 宿主机拉取模拟器无障碍树 + 截图/录屏 | gRPC → `idb-companion` → `IndigoHID` / `CoreSimulator` | **模拟器完整可用**；真机 UI 交互受限（部分能力退化为包裹 `devicectl` 或不可用） | 支持 | 毫秒级启动，无需运行 XCTest | 宿主机需安装 `idb-companion`（macOS 二进制）+ 客户端 | 与 `AXe` 同源（`FBSimulatorControl`），受私有框架跨 Xcode 版本兼容性约束 |
| **Mobile-Use**<br>`minitap-ai/mobile-use` (~3.3k+ ⭐) | 多智能体移动控制框架 | **按环境分流**：模拟器走 `meta/idb`（gRPC），真机走 **WDA** | 无障碍树 + 截图混合（多角色 Agent 协作） | `IdbClientWrapper`（模拟器）或 `WdaClientWrapper`（真机） | 模拟器 + 真机 | 支持 | 底层响应快；上层多 Agent（LangGraph 5 角色）带来较高推理耗时 | 模拟器需 `idb-companion`，真机需部署签名 WDA | 编排链路较重，推理 Token 成本高于单循环架构 |

---

## 二、iOS 自动化 4 条底层技术机制拆解

剥离上层语言、MCP 包装与 AI 调度后，主流项目在 iOS 上实际收敛为 **4 种底层实现机制**：

### 2.1 四种底层机制原理

1. **设备内 WDA（WebDriverAgent，基于 XCTest）**
   - 将遵循 W3C WebDriver 规范的 HTTP 服务端打包成 `XCTest` UI Testing Bundle（`WebDriverAgentRunner`），在设备/模拟器内部常驻运行（默认端口 `8100`）。
   - 深度利用 Apple 私有测试框架能力（如 `XCAXClient_iOS` 的 `snapshotMaxDepth` / `snapshotMaxChildren` 强制限深、MJPEG 实时截屏流、`XCPointerEventPath` 手势合成、`FBAlert` 系统弹窗处理）。
2. **设备内自研轻量 XCTest Runner**
   - 与 WDA 同属 `XCTest` UI Testing Bundle 进程模型，但不绑定 W3C WebDriver 协议，而是在 Swift 测试用例中启动极简 HTTP 服务（如 Maestro 的 FlyingFox、DroidRun 的 iOS Portal、Mobile-MCP 的 `devicekit-ios`）。
   - 可直接在设备侧按自有协议裁剪无障碍树、合并 `SpringBoard` 窗口并定制错误码；跨版本兼容性与私有 API 调优需项目自行承担。
3. **宿主机私有框架直连（跳过 XCTest，面向模拟器）**
   - 利用 iOS 模拟器本质为宿主机 macOS 进程的特点，通过 Meta 开源的 `FBSimulatorControl`（`AXe`、`meta/idb` 共用底座）直接调用 Xcode 自带的未公开私有框架：
     - `CoreSimulator.framework` / `SimulatorKit.framework`：对接 `CoreSimulatorService` 管理模拟器；
     - `AccessibilityPlatformTranslation.framework`：复用 macOS 宿主机无障碍检查器/VoiceOver 桥接层直接拉取模拟器无障碍树；
     - `IndigoHID`：向模拟器事件循环直接注入虚拟触摸与键盘事件。
   - 全程无需在模拟器内安装或运行 XCTest Runner。
4. **App 进程内动态注入（灰盒，Detox）**
   - 模拟器上利用 `DYLD_INSERT_LIBRARIES` 环境变量在 `dyld_sim` 加载被测 App 时注入 `DetoxSync` 动态库，直接读写 App 内存视图树并挂钩 `NSURLSession`、GCD、RunLoop 与动画状态实现确定性空闲同步；仅作用于目标 App 进程内部。

### 2.2 四条底层机制客观特性矩阵

| 对比维度 | 1. 设备内 WDA (XCTest) | 2. 设备内自研轻量 XCTest | 3. 宿主机私有框架直连 (`AXe` / `idb`) | 4. App 进程内注入 (`Detox`) |
|---|---|---|---|---|
| **依赖 Apple 接口类型** | 公开 `XCUITest` + 私有 `XCAXClient` | 公开 `XCUITest` 为主（可选少量反射） | 未公开私有框架（`CoreSimulator` / `AccessibilityPlatformTranslation` / `IndigoHID`） | `dyld` 动态注入 + App 运行时 Hook |
| **是否需要 `xcodebuild` 编译** | 是（按本机 Xcode 缓存） | 是（模拟器免签名本地缓存） | 否（直接执行预编译二进制） | 是（编注入库） |
| **冷启动速度** | 秒级至数十秒（首次编译更长） | 数秒（首次免签编译数十秒并缓存） | 毫秒级 | 秒级（随目标 App 启动） |
| **跨 App / 控 `SpringBoard` 弹窗** | 支持 | 支持 | 支持 | 不支持 |
| **设备内细粒度状态（`isHittable`、焦点、事件循环）** | 支持 | 支持 | 不支持（宿主机翻译树 + 盲发 HID） | 仅目标 App 内极细（含网络/动画/GCD） |
| **真机可复用性** | 原生支持（需签名 + 隧道） | 架构可复用至真机（需补签名 + 隧道与设备侧截屏/剪贴板） | 仅适用于模拟器（真机无宿主机 `CoreSimulator` 进程） | 真机需将框架编入并签名进目标 App |
| **跨 Xcode 大版本风险** | 中（由 Appium 社区持续跟进） | 较低（公开 XCTest API 为主；私有反射点需跟进） | 较高（私有框架符号变化可能直接中断，依赖上游补丁） | 中（需跟进新 iOS/RN 架构） |

---

## 三、模拟器与真机的底层通信及 Helper 分发模式

### 3.1 模拟器侧分发事实

- **关于 `.xctestrun` 预编译二进制的跨机限制**：XCTest Runner 编译产物（`.xctestrun` 与内部二进制）强绑定编译时的 Xcode 工具链与 SDK 版本，直接将一台机器编译的 `.xctestrun` 分发给不同 Xcode 版本的宿主机运行，容易出现 SDK/ABI 不匹配导致立即退出或挂起。
- **模拟器常见的两种分发方式**：
  1. **随包分发轻量 Swift 源码 + 按 `<version>-<arch>-<xcode>` 本地免签名编译缓存**（无需 Apple 开发者账号与证书，首次在本机编译一次后复用）；
  2. **分发预编译宿主机 CLI 二进制**（仅限跳过 XCTest 的 `AXe` / `idb-companion` 路线，需随 Xcode 更新同步发布新版本）。
- **模拟器宿主机辅助能力**：普遍直接调用 Apple 官方 `xcrun simctl` 完成设备列举、截屏（`io screenshot`）、应用清单与启停（`listapps` / `launch` / `terminate`）、深链打开（`openurl`）、权限预授权（`privacy`）与剪贴板写入（`pbcopy`）；模拟器共享宿主机 `127.0.0.1` 网络命名空间，无需端口转发。

### 3.2 真机侧 Helper App 的 4 种分发模式

在非越狱 iOS 真机上，苹果强制要求所有运行在设备上的 XCTest Runner 必须持有有效的 Apple 签名与描述文件（Provisioning Profile），公开生态中实际存在以下 4 种分发模式：

| 分发模式 | 代表项目 | 用户侧与系统侧流程 | 客观约束 |
|---|---|---|---|
| **1. 发源码工程，用户手签** | Open-AutoGLM、Midscene-iOS、Mobile-Use、基础 Appium、`mobile-mcp` 旧版（`MOBILEMCP_LEGACY_ROBOT=1`） | 提供 WDA 源码；用户在 Xcode 中修改 Bundle ID 为全局唯一值、选择 Apple 开发者账号自动签名并编译装机，再自行开启端口转发。 | 首次需手动在手机开启“开发者模式”并“信任开发者”；手动步骤多、上手门槛高。 |
| **2. 发源码 + CLI 自动触发签名** | Appium（`xcodeOrgId` / `xcodeSigningId` / `allowProvisioningDeviceRegistration`）、Maestro 社区 `maestro-ios-device` / `maestro-runner` | 工具内置源码与构建命令；用户提供 `DEVELOPMENT_TEAM`（或 `.xcconfig`），由 `xcodebuild` 搭配 `-allowProvisioningUpdates` 自动拉取描述文件、编译签名、缓存并拉起。 | 需 macOS + Xcode + 用户自有 Apple 签名身份；首次仍需真机端人工开启开发者模式并信任开发者证书。 |
| **3. 发预编译未签名模板 `.ipa` + 工具自动重签（Resign）** | **Mobile-MCP 新版**（`mobilecli` + `devicekit-ios-unsigned.ipa`）、**Mobilerun**（`mobilerun-ios setup` + 预编未签 WDA zip）、Appium Device Farm（配合 `go-ios` / `pymobiledevice3`） | 上游 CI 发布未签名模板 `.ipa` / `.zip`；CLI 读取用户 `.mobileprovision` / 本地证书（或 App Store Connect `.p8` API 密钥）推导实际 Bundle ID，逐层重签主包与嵌套扩展后直接安装拉起。 | 省去本机 Xcode 编译耗时；其中采用 ASC API 后端的方案（如 `mobilerun-ios --backend asc`）还可脱离 Mac 在 Linux 无头机群签装；仍需有效 Apple 签名身份与描述文件。 |
| **4. 云机房 / 内网组织证书统一预装** | 商业云真机平台、企业内部测试机房 | 平台将自管真机 UDID 注册进组织/企业开发者账号，流水线统一签名预装；终端用户无感。 | 仅限平台自管机群或企业内网；苹果禁止将企业签名包公开发布给外部普通用户。 |

### 3.3 真机底层通信协议与基础设施（iOS 17–27 演进）

- **协议分界**：
  - **iOS ≤ 16**：基于 `usbmuxd` + `lockdownd` 进行 USB 端口转发（`iproxy` / Node `usbmux` 客户端）及挂载静态 `DeveloperDiskImage.dmg`。
  - **iOS 17+**：Apple 迁移至 **CoreDevice / RSD（RemoteServiceDiscovery）** 加密 IPv6 TLS/QUIC 隧道 + **RemoteXPC**，开发者镜像改为 Personalized DDI（及新版 Cryptex1 DDI）。
  - **实务区分（macOS vs 非 Mac）**：在 macOS 上，系统原生 `remoted` 守护进程会自动维护 CoreDevice 通道供 `xcodebuild` 与 `devicectl` 使用（无需 `sudo`），且据 Appium 一手文档实证，`xcodebuild` 拉起 WDA + `usbmux` 端口转发在 iOS 18–27 上仍可不依赖自建 RemoteXPC 隧道运行；但在**非 macOS 宿主机**或需要**跳过 `xcodebuild` 拉起预装 Runner（尤其 iOS/tvOS 27+）**时，必须建立 RemoteXPC 隧道。
- **核心活跃底层通信栈**：
  - **Apple 原生 `xcrun devicectl`**（macOS + Xcode 内置）：官方真机管理 CLI（设备发现、装卸应用、全量应用列表 `--include-all-apps --json-output`、进程启停、拉取 `systemCrashLogs` `.ips`）；**不提供**通用 USB TCP 端口转发与宿主机截屏；且据 Appium 实测（`appium/appium#22636`），在 iOS/tvOS 27+ 上通过 `devicectl` 直接拉起预装 WDA 会因无法切入后台导致 HTTP 服务起不来，已被 Appium 在 27+ 禁用回退。
  - **`appium/appium-ios`（含 `appium-ios-remotexpc`）**：纯 Node.js / TypeScript 实现的苹果 RemoteXPC 与 `usbmuxd` 协议栈，通过 `sudo appium driver run xcuitest tunnel-creation` 建立 OS 级 TUN/TAP IPv6 隧道（本地注册表端口 `42314`），内置 WDA/MJPEG 端口转发，是 Appium 支持 Linux/Docker 及 iOS 27+ 预装 WDA 的核心底层。
  - **`mobile-next/mobilecli`**：Go 单二进制宿主机引擎与后台守护进程，内聚设备发现、CoreDevice 隧道、`.mobileprovision` 自动重签安装与 `devicekit-ios` 生命周期管理。
  - **`doronz88/pymobiledevice3`**（~3.5k+ ⭐）：纯 Python 跨平台实现苹果全套协议栈（iOS 17.4+ 免 root 用户态 RSD 隧道、Personalized DDI 挂载、IndigoHID/universal-hid、`.ips` 崩溃拉取、`os_log` 采集、RemoteXPC 双向剪贴板、WebInspector CDP 桥）。
  - **`danielpaulus/go-ios`**（~2.4k+ ⭐）：纯 Go 跨平台 iOS 协议 CLI/库（iOS 17+ 免 root 用户态隧道、WDA/DeviceKit 启停 `ios ui run`、端口转发、纯 JSON 输出）。

---

## 四、Android 与 iOS 无障碍体系核心差异速查

| 对比维度 | Android（`AccessibilityService` + `ADB`） | iOS（`XCUITest` / `XCUIElementSnapshot` + `simctl`/`CoreDevice`） |
|---|---|---|
| **运行生命周期** | 系统常驻后台无障碍服务；一次授权长期在线，无 Runner 进程启动开销 | 无公开跨进程常驻无障碍服务；XCTest 路线需按会话拉起 Runner 测试进程 |
| **抓树性能与复杂度** | 本地内存节点遍历，通常数十毫秒级 | 跨进程 XPC 序列化（`testmanagerd`）；深层 SwiftUI / `WKWebView` / 动画页可能超时或阻塞，业界普遍采用限深（如 WDA `snapshotMaxDepth=50`）、跳过昂贵属性或降低抓树频率 |
| **页面身份（`page`）** | `dumpsys window` 可获取精确 `pkg/Activity`，且有系统级 Activity 切换事件 | 无系统级公开接口读取第三方 App 的 `UIViewController` 类名，仅可获取前台 `bundleId` |
| **多窗口与系统弹窗** | `service.windows` 原生按 Z-order 返回应用窗口、弹窗、输入法与系统栏 | App 进程与 `com.apple.springboard` 独立隔离；权限弹窗、系统横幅与部分输入法需跨进程抓取并合并，且远程子窗体可能存在局部坐标偏移 |
| **文本输入与剪贴板** | `ACTION_SET_TEXT` 支持原子替换与空串清空；剪贴板 + `KEYCODE_PASTE` 无系统弹窗拦截 | `typeText` 为虚拟键盘追加键入，无原子清空，非 ASCII / CJK 输入受输入法状态影响；iOS 15+ 限制后台剪贴板，iOS 16+ 跨通道粘贴可触发系统“允许粘贴”弹窗 |
| **节点属性语汇** | 显式提供 `clickable`、`longClickable`、`scrollable`、`checkable`、`focusable`、`contentDescription`、`viewIdResourceName`（XML 自动生成） | 语义角色枚举 `elementType`（无控件源码类名）、`label`、`title`、`value`、`placeholderValue`、`identifier`（需显式设置，较稀疏）、`isHittable`；**无 `clickable`/`scrollable` 布尔属性**；容器设置 `isAccessibilityElement = true` 时会对树隐藏全部子节点 |
| **坐标体系与物理按键** | 全程物理像素（`px`）；具备 `back` / `recents` / `notifications` 等系统导航键 | XCUITest `frame` 默认逻辑点（`pt`），截图为物理像素（`px = pt × scale`）；无系统 `back` / `recents` / `notifications` 键，手势需处理顶部状态栏/灵动岛与底部 Home Indicator 安全区 |
| **事件、WebView 与诊断** | 支持系统 Toast 与通知事件、`logcat` Crash/ANR、`dumpsys` 环境状态及 `/dev/input`（`getevent`）硬件触控流；Debug WebView 可走 ChromeDriver | 无系统级 Toast API（仅系统通知横幅）；崩溃与主线程卡死强杀记录在 `.ips`（JSON，Watchdog 码 `0x8badf00d`）；无 `/dev/input` 硬件触控监听接口；iOS 16.4+ `WKWebView` 默认 `isInspectable = false`，未显式开启时 Web Inspector 不可发现 |

---

## 五、分阶段演进（前期仅模拟器、后期扩展真机）的客观架构边界

在「执行层按 `platform` 枚举明确区分 `ios-simulator` 与 `ios-device`（各自对接独立 `DeviceProvider` 与真实 API 差异），归档输出层统一归属 `ios`（共用同一份 `projects/<name>-ios/` 档案与 `platform: ios` 地图）」的前提下，两者职责划分边界如下：

- **可跨模拟器与真机复用的公共层**：
  - 上层工具协议、平台能力声明（`capabilities`）、统一像素坐标系契约、紧凑树格式与解析器、选择器语法、错误码目录、视觉定位桥接、App Map 与档案校验体系；
  - 若设备端采用 XCTest Runner 路线，核心树格式化、选择器匹配、跨进程偏移修正、横屏坐标反演、串行门控、XCTIssue 拦截与 HTTP 路由协议逻辑同样可在两端共享。
- **后期接入真机时需独立新增的模块（不替代模拟器路径）**：
  1. **真机宿主机传输与生命周期 Provider**：将模拟器专用的 `xcrun simctl` 替换为真机通道（`xcrun devicectl` + `xcodebuild` / `usbmuxd` / RemoteXPC / `pymobiledevice3` / `go-ios`），并建立 USB 端口转发或局域网通道（真机无法直连宿主机 `127.0.0.1`）；
  2. **设备端补齐原由 `simctl` 承担的能力**：截屏（如 `XCUIScreen.main.screenshot()`）、剪贴板写入（如 `UIPasteboard.general`）以及宿主机侧通过 `devicectl` / RemoteXPC 拉取全量应用清单与 `.ips` 崩溃报告（而非读取宿主机 `~/Library/Logs/DiagnosticReports`）；
  3. **用户侧签名与引导流程**：对接前述真机分发模式之一（如自动传 `DEVELOPMENT_TEAM` 签名、预编未签模板 `.ipa` 重签或外部已签 Runner 接入），并引导真机端完成开发者模式开启与开发者证书信任。

> 各大主流项目 iOS 真机架构的深入拆解与对比评估，另见 [ios-real-device-architecture-comparison.md](ios-real-device-architecture-comparison.md)。
