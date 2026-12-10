# iOS 真机自动化架构深度剖析与评估（Mobile-MCP vs Appium 及一线大项目）

> **文档性质**：基于 Context7 一手文档库（`/mobile-next/mobile-mcp`、`/mobile-next/mobilewright`、`/appium/appium-xcuitest-driver`）与 2025–2026 GitHub 源码/发布说明的**深度架构剖析与对比评估**（含面向 TEA 真机 Provider 演进的客观工程判断）。  
> **调研日期**：2026-12-09  
> **收录口径**：仅纳入仍在活跃维护的一线高星项目与核心底层协议栈（已归档或停止维护的方案如 Sonic / 旧版 `tidevice` 均不收录）。  
> **关联文档**：[生态全景客观存档](ios-automation-ecosystem-survey.md) · [模拟器深度调研](ios-deep-dive-mechanisms-distribution-tree.md) · [TEA iOS 适配对齐清单](ios-alignment-tracker.md)

---

## 一、先拆本质：iOS 真机自动化必须解决的 7 个底层问题

剥掉上层框架的外壳，任何黑盒 iOS 真机自动化方案都绕不开同一组 7 个工程子问题；不同项目之间的路线差异，本质上是**对这 7 件事如何切分职责与取舍成本**：

| # | 子问题 | 模拟器怎么做 | 真机的本质难点 |
|---|---|---|---|
| **1** | **设备侧执行引擎** | 免签 XCTest Runner 或宿主机私有框架直连 | 非越狱真机不存在宿主机 `CoreSimulator` 进程；黑盒跨 App 感知与操控几乎全收敛于 **设备内 XCTest Runner**（WDA 或自研 Swift Runner） |
| **2** | **签名与分发** | 免签名，无账号门槛 | 苹果强制要求任何安装到真机的 Runner 持有合法签名证书与 `.mobileprovision` 描述文件，且真机需开启“开发者模式”并信任开发者 |
| **3** | **Runner 拉起与后台保活** | `xcodebuild` 或 `simctl launch` 直接起 | iOS 17+ 无法靠桌面点图标拉起 XCTest Runner，必须由宿主机经苹果 `testmanagerd` / CoreDevice 协议启动并维持其 HTTP 服务后台存活 |
| **4** | **网络通道与端口转发** | 与宿主机共享 `127.0.0.1` | 宿主机默认连不上真机 `127.0.0.1`，必须走 USB 端口转发（`usbmuxd`）、CoreDevice IPv6 隧道或同局域网 Wi-Fi IP |
| **5** | **沙盒外宿主能力** | `simctl` 截屏 / 剪贴板 / 应用清单 + 本地目录读 `.ips` | 截屏与剪贴板需迁回设备侧 Helper（或走专用协议）；全量 App 列表、装卸 `.ipa` 与 `.ips` 崩溃日志需靠宿主机工具拉取 |
| **6** | **宿主机 OS 与权限门槛** | 强绑 macOS + Xcode | 是否支持 Linux / Windows 宿主机？隧道需不需要 `sudo`？是否要求常驻后台守护进程？ |
| **7** | **跨苹果版本演进抗性** | 主要面对 Xcode SDK 变化 | 苹果自 iOS 17 起重构为 CoreDevice / RSD / RemoteXPC，并在 Xcode/iOS 27 继续收紧 `devicectl` 行为——哪一层先断、由谁来追适配？ |

---

## 二、深度剖析 Mobile-MCP 真机方案（两代演进）

`mobile-next/mobile-mcp`（~11k+ ⭐）在 2026 年完成了一次非常彻底的架构重构，研究它必须分清**老版（2026-09 前）**与**新版（2026-09 起默认）**。

### 2.1 老架构（现仅留 `MOBILEMCP_LEGACY_ROBOT=1` 兼容开关）

- **结构**：`mobile-mcp`（TypeScript） → 外调 `go-ios` CLI（设备列举、装卸/启停 App）+ 直连 `WebDriverAgent` HTTP（UI 树、截图、操控）。
- **痛点**：把真机最苦的活全部甩给用户——手动装 `go-ios`、手动开两个常驻终端跑 `ios tunnel start --userspace` 与 `ios forward 8100 8100`、手动 clone WDA 源码在 Xcode 里改 Bundle ID 签名编译并点 Test。**老版压根没碰 `devicectl`**，也没有解决上手门槛问题。

### 2.2 新架构（2026-05 切模拟器、2026-09 切真机：`mobilecli` + `devicekit-ios`）

`ROADMAP.md` 已明确记录：**彻底替换掉 WebDriverAgent，并完全移除外部 `go-ios` CLI 依赖**，改为全栈自研的两层垂直整合架构：

1. **设备侧自研 Helper：`mobile-next/devicekit-ios`**（Swift 5.9, iOS 14.0+）
   - 本质仍是 **XCTest Runner**，但抛弃了沉重的 Objective-C WDA 与 W3C WebDriver 协议，改为轻量 **JSON-RPC 2.0（HTTP / WebSocket）**。
   - 能力完整内聚：无障碍树抓取（内建 10 类核心交互控件白名单 + 保留带 `testID` 的 React Native `XCUIElementTypeOther` 防误杀 + `--format raw` 兜底）、点按/滑动/长按/输入/物理键、前后台应用控制、PNG/JPEG 截屏及 MJPEG/H.264 实时推流。
   - CI 预先构建出未签名真机包 `devicekit-ios-unsigned.ipa`（以及按 `arm64`/`x86_64` 拆分的模拟器 zip）。
2. **宿主机侧单二进制引擎：`mobile-next/mobilecli`**（Go 编写，随 npm 按 OS/CPU `optionalDependencies` 直接分发）
   - 内置后台守护进程，一把吞掉原先 `go-ios`、端口转发和用户手动 Xcode 编译的全部脏活：
     - **自动重签与部署**：直接拿预编译未签名 `devicekit-ios-unsigned.ipa`，读取用户提供的 `.mobileprovision` 与本机签名证书（支持从 profile 自动推导实际 `application-identifier`、通配符 profile 覆盖升级、自动跳过已吊销证书），原地重签后装机，**用户侧零 Xcode 源码编译**。
     - **统一通道与生命周期**：守护进程自动管理 USB 设备发现、CoreDevice/RSD 隧道、通信桥接与 `devicekit-ios` 拉起；同时包办装卸 App、容器文件、日志流、崩溃报告与 WebView 调试。

### 2.3 Mobile-MCP 新方案的真实优缺点

- **显著优势**：
  - **上手摩擦压到行业最低**：用户侧无需装 `go-ios`/`iproxy`、无需拉 WDA 源码、无需手动改 Xcode 工程，对 AI Agent 用户体验极佳。
  - **链路极短、可控度 100%**：`MCP → mobilecli → devicekit-ios (JSON-RPC)`，没有 Appium Server 和 W3C WebDriver 的多层翻译与 XML 树包袱，树格式和错误语义完全为 AI Agent 定制。
  - **冷启动快**：预编未签名 `.ipa` + 本地重签，省去了动辄数十秒的 `xcodebuild` 源码编译阶段。
- **硬成本与隐患**：
  - **本地真机仍绑定 macOS + Xcode**：同团队共用 `mobilecli` 的 `Mobilewright` 文档明确要求本地 iOS 需要 macOS 13+ 与 Xcode / Command Line Tools（Linux/Docker 仅支持连其商业云设备）。
  - **全栈自研的维护杠杆极重**：团队同时背着“Go 宿主机隧道/重签守护进程”和“Swift XCTest Runner”两套高耦合底盘；从 `CHANGELOG` 可见 `mobilecli` 需要持续高频修补证书推导、通配符重签、系统升级适配等边角问题。
  - **黑盒排障门槛**：一旦遇到签名或隧道异常，用户面对的是 `mobilecli` 私有封装，排障透明度不如苹果官方 `xcodebuild`/`devicectl`。

---

## 三、深度剖析 Appium 真机方案（多通道 + 逃生舱架构）

`appium/appium-xcuitest-driver`（~22k+ ⭐ 生态）的核心设计哲学与 Mobile-MCP 截然相反：**不押单一路径，而是把“官方工具链”和“自研纯 Node.js 协议栈”做成一套按 iOS 版本与宿主机 OS 自动分流的多通道矩阵**。

### 3.1 设备侧与通信底盘

1. **设备侧 `WebDriverAgent`（WDA）**：
   - 行业实战时间最长、社区最庞大的 Objective-C XCTest Runner。把私有 `XCAXClient` 限深/限宽（`snapshotMaxDepth`、`snapshotMaxChildren`）、主线程卡死前置探测（`accessibilityDeadline`）、`XCTIssue` 拦截（`FBFailureProofTestCase`）、横屏坐标反演、iOS 18+ 独立弹窗进程（`LimitedAccessPromptView`）和 MJPEG 截屏流全部踩透了。
2. **端口转发原生内置进 Node.js（零外部 `iproxy`）**：
   - `deviceConnectionsFactory` 直接在 Node.js 里复用 `usbmuxd`（`appium-ios-device` → 现并入 `appium/appium-ios` monorepo 的 `appium-ios-remotexpc`），自动把设备端 WDA（`8100`）与 MJPEG（`9100`）转发到本机，不需要用户另装 `iproxy` 或 `go-ios`。
3. **跨平台核心武器：`appium-ios-remotexpc` TUN/TAP IPv6 隧道**：
   - 纯 Node.js / TypeScript 实现苹果 CoreDevice / RemoteXPC 协议，通过 `sudo appium driver run xcuitest tunnel-creation` 在宿主机创建 OS 级 TUN/TAP IPv6 隧道，并在 `localhost:42314` 暴露隧道注册表供驱动会话消费。

### 3.2 一手实证：Appium 的 3 条真机拉起路径与 iOS 17–27 矩阵

据 Context7 `/appium/appium-xcuitest-driver` 官方文档 `run-preinstalled-wda.md` 与 `remotexpc-tunnels-real-devices.md` 的一手核查，Appium 在真机上明确分化出 3 条拉起路线：

| 启动模式 | 底层机制 | iOS 17 / 18 / 26 | iOS 27+ | 需要 `sudo` 建隧道？ | 支持 Linux / Docker？ |
|---|---|---|---|---|---|
| **路径 A：默认源码 / `usePrebuiltWDA`** | macOS `xcodebuild build-for-testing` / `test-without-building`（可传 `xcodeOrgId` + `-allowProvisioningUpdates` + `-allowProvisioningDeviceRegistration` 自动签名） | ✅ 正常 | ✅ 正常 | **不需要**（走苹果系统 `remoted`） | ❌ 仅 macOS |
| **路径 B：`usePreinstalledWDA: true`（无隧道回退）** | macOS 回退 `xcrun devicectl device process launch` 拉起预装 WDA（跳 `xcodebuild`） | ✅ iOS 17–26 可回退 | ❌ **官方已禁用**（`appium#22636`：Xcode/iOS 27 上 `devicectl` 拉起的 runner 停在前台起不来 HTTP 服务） | 不需要 | ❌ 仅 macOS |
| **路径 C：`usePreinstalledWDA: true` + RemoteXPC 隧道** | `appium-ios-remotexpc` 经 CoreDevice 进程控制服务后台拉起预装 WDA | ✅ iOS 18 / 26 首选 | ✅ **唯一预装可用路径** | **需要**（`sudo` 建 TUN/TAP） | ✅ **支持非 Mac**（需传 `udid` + `platformVersion`） |

### 3.3 关键事实澄清：不建 RemoteXPC 隧道时，`usbmux` 到底还能不能干活？

网络二手文章常把“iOS 17+ 必须建隧道才能连 WDA”说得过于绝对。Appium 一手文档 `remotexpc-tunnels-real-devices.md` 给出了精确的功能边界表：

| 不建自建 RemoteXPC 隧道（走 `usbmux` 回退）仍可用 | 必须建 RemoteXPC 隧道（iOS 18+） |
|---|---|
| 设备发现、OS 版本、`deviceInfo` | 通过 RemoteXPC 拉 Crash 报告（注：macOS 上用 `xcrun devicectl device copy from --domain-type systemCrashLogs` 可走苹果原生 `remoted` 直接拉，无需 `sudo`） |
| **WDA 与 MJPEG 端口转发；macOS 上经 `xcodebuild` / prebuilt 拉起 WDA 及全部 WDA 内部命令** | IndigoHID 事件注入 |
| 应用装/卸/列举（`zip_conduit`）、AFC 文件传输、Syslog、WebView / Safari 调试 | 不靠 `xcodebuild` 直接跑 XCTest / 管理测试包 |
| — | 网络/系统监控器、状态模拟器 |
| — | **iOS/tvOS 27+ 上通过 `usePreinstalledWDA` 跳过 `xcodebuild` 拉起预装 WDA** |

> 换言之：**在 macOS 上，如果走苹果官道 `xcodebuild` 拉起 Helper + `xcrun devicectl` 管设备与崩溃日志 + `usbmuxd` 做 TCP 端口转发，全程不需要 `sudo`，且不受 iOS 27 `devicectl` 拉起失效的影响。** 真正迫使你必须引入自建 RemoteXPC 隧道的场景只有两个：① 宿主机要跑在 **Linux / Windows**；② 想在 **iOS 27+ 跳过 `xcodebuild` 直接拉起预装 Helper**。

### 3.4 Appium 方案的真实优缺点

- **显著优势**：
  - **版本韧性与覆盖面行业天花板**：从个人 Mac 到 Linux/Docker 集群、从 iOS 16 到 iOS 27 都有明确路径与兜底逃生舱。
  - **纯 Node.js / TypeScript 同构底盘**：不需要引入 Go 或 Python 第二语言运行时。
  - **社区排雷红利最大**：苹果每次大版本改动（Xcode 16/26/27）都是 Appium 社区第一时间暴露并给出根因（例如 `appium#22636`）。
- **硬成本与隐患**：
  - **配置与运维复杂度极高**：几十个真机 Capabilities 组合（`usePrebuiltWDA` vs `usePreinstalledWDA`、`xcodeOrgId` vs `xcodeConfigFile`、RemoteXPC 隧道脚本），极易配错。
  - **RemoteXPC 隧道依赖 `sudo`（TUN/TAP）**：不如 `pymobiledevice3` / `go-ios` 的用户态隧道（userspace tunnel）对个人桌面友好。
  - **整套接入包袱过重**：W3C WebDriver 四跳链路 + 独立 Appium Server + 臃肿 XML 树，对现代 AI Agent 并不轻盈。

---

## 四、Mobile-MCP vs Appium 真机方案核心差异总表

| 对比维度 | Mobile-MCP（2026 新架构：`mobilecli` + `devicekit-ios`） | Appium（`appium-xcuitest-driver` + `WDA` + `appium-ios`） |
|---|---|---|
| **架构形态** | 2 层垂直整合（Go 单二进制守护进程 + Swift JSON-RPC Helper） | 3–4 层解耦（Server + Driver + 协议库 + ObjC WDA） |
| **设备端协议与树** | 自研 JSON-RPC 2.0 + 面向 Agent 的精简树（含 RN 防误杀）+ 视频流 | W3C WebDriver HTTP + 全量 XML 树 + 独立 MJPEG 端口 |
| **签名与首次部署** | **极简**：预编未签名 `.ipa` + `mobilecli` 读 `.mobileprovision` 自动重签 | **灵活但繁琐**：支持 `xcodebuild` 自动签名、手动 Xcode、预构建/预装 WDA 多路径 |
| **是否需要用户装外部转发工具** | 否（`mobilecli` 内置） | 否（Node `usbmuxd` / `appium-ios-remotexpc` 内置） |
| **是否依赖苹果官方工具** | 本地 iOS 依赖 macOS + Xcode 环境；具体交互封装在 `mobilecli` 内部 | 明确组合：`xcodebuild`（默认/prebuilt）+ `devicectl`（iOS 17–26 回退）+ 自研 `appium-ios-remotexpc` |
| **`sudo` 权限要求** | 常规使用面向无感封装（守护进程自动管理） | `xcodebuild` 路径**免 `sudo`**；RemoteXPC 隧道路径**需 `sudo`**（TUN/TAP） |
| **非 macOS（Linux/Docker）本地真机** | 不支持本地直连（文档限定走云端设备） | **支持**（预装 WDA + `appium-ios-remotexpc` 隧道） |
| **iOS 27+ 抗冲击能力** | 尚待大版本检验（2026-09 刚上线真机，全栈维护压力在自家团队） | **已实战跑通并快速应对**（`xcodebuild` 路径稳态 + RemoteXPC 顶替失效的 `devicectl`） |
| **二次复用与排障透明度** | 黑盒高度封装，适合终端开箱即用，排障依赖上游 | 模块边界与错误文档极透明，但学习与配置曲线陡峭 |

---

## 五、其他支持 iOS 真机的一线活跃大项目都是怎么做的？

除了 Mobile-MCP 与 Appium，当前（2025–2026）仍活跃维护的高星真机项目自然分化为 **5 类代表范式**：

| 路线范式 | 代表项目（Stars 约数） | 真机实际做法 | 突出亮点 | 核心短板 |
|---|---|---|---|---|
| **1. 预编未签 WDA + 双后端自动重签 CLI** | **DroidRun / Mobilerun**<br>`mobilerun-ios` (~10k+ ⭐) | **不自研 XCTest Runner**（复用定制 WDA fork 并发布未签名 zip），把全部工程精力砸在原生单二进制 CLI `mobilerun-ios setup` 上，提供双签名后端：`--backend xcode`（个人 Mac）与 **`--backend asc`（App Store Connect `.p8` API 密钥，支持在 Linux 无头机群自动拉取描述文件并重签装机）**；另提供可选 VPN Tunnel Runner 变体。 | 借 WDA 省掉 Runner 维护，同时把“无头/跨平台自动签名”做到了业界最顺手。 | 仍依赖 WDA 自身协议与行为边界。 |
| **2. 纯 HTTP 消费 WDA，宿主机基建交外部** | **Midscene (`@midscene/ios`)** (~15k+ ⭐)<br>**Open-AutoGLM** (~20k+ ⭐)<br>**Mobile-Use** (~3.3k+ ⭐) | 项目本体只当 WDA HTTP 客户端（Midscene 另提供 macOS iPhone Mirroring 投屏控制作为零签名旁路，但无无障碍树）；要求用户自行用 Xcode / `go-ios` / `iproxy` 启动并转发 WDA 8100 端口。 | 项目自身零真机底层维护负担，可快速跨语言接入。 | 把签名、隧道、转发和保活的摩擦原封不动转嫁给用户。 |
| **3. 社区补齐 Maestro 真机（纯 macOS 官道派）** | **Maestro 社区**<br>`devicelab-dev/maestro-ios-device` & `maestro-runner`（对应 Maestro ~16.6k+ ⭐） | 官方 Maestro 本地仅做模拟器（真机归商业 Maestro Cloud）；社区方案用原生 Go 重写编排器，走 **macOS `xcodebuild test-without-building`（显式锁定 `arm64` 防解析卡顿）** 拉起 XCTest Runner + 动态多端口转发支持并行多机 + 用 **`xcrun devicectl`（经苹果 `remoted`）** 管应用状态以防打断 USB 转发。 | 零逆向协议、零 `sudo`、贴合苹果官方工具链，并行稳定性高。 | 仅限 macOS + Xcode。 |
| **4. 跨平台无 Mac 底层协议引擎（免 `sudo` 用户态隧道）** | **`doronz88/pymobiledevice3`** (~3.5k+ ⭐)<br>**`danielpaulus/go-ios`** (~2.4k+ ⭐) | 专门充当 Linux / Windows 宿主机与云真机集群的“iOS 版 ADB”。核心突破是实现了 **iOS 17+ 免 `sudo` 的用户态 RSD 隧道（userspace tunnel）**，可跨平台挂 Personalized DDI、装 `.ipa`、拉起预装 WDA / DeviceKit（`go-ios` 新增 `ios ui run`）、做端口转发、拉 `.ips` 与 `os_log`；`pymobiledevice3` 还带 WebInspector → CDP 桥。 | 彻底脱离 Mac 与 `sudo`，是云真机与非 Mac CI 的事实标准底座。 | 属苹果协议逆向实现，苹果每次大改 CoreDevice 都需紧跟社区更新；无法凭空替用户生成首次签名证书。 |
| **5. App 进程内灰盒编入** | **Detox** (~12k+ ⭐) | 不装外部 Helper App，而是把 `Detox` 框架直接编译并随被测自研 App 一起签名打包进同一个进程。 | 同步精度最高、无跨进程 XPC 开销。 | 必须有被测 App 源码，无法测第三方 App 或跨 App / 系统弹窗（与黑盒自动化分属不同赛道）。 |

---

## 六、综合评估：谁更好？对 TEA 真机 Provider 意味着什么？

### 6.1 客观评判：没有绝对通杀，各自在不同维度胜出

- **如果只看“终端用户上手体验与架构轻盈度”：`Mobile-MCP`（2026 新架构）明显更好。**
  它精准命中了 iOS 真机真正劝退 90% 用户的痛点——不是“能不能点屏幕”，而是“装包、签名、建隧道、端口转发太折腾”。用自研轻量 Swift Helper（`devicekit-ios`）替换 WDA，再用预编未签 `.ipa` + `mobilecli` 自动重签把流程压缩到一步，产品方向是对的。
- **如果只看“跨 iOS 大版本韧性、架构抗风险能力与覆盖面”：`Appium` 明显更好。**
  Mobile-MCP 新版真机 2026 年 9 月才落地，为了换取黑盒体验，团队同时扛起了 Go 宿主机隧道守护进程 + 自动重签 + Swift XCTest Runner 全栈维护；而 Appium 靠十余年实战沉淀出了清晰的分层边界——既保留零 `sudo`、通吃 iOS 17–27 的 `xcodebuild` 官道，又有纯 Node.js `usbmuxd` 转发和应对非 Mac / iOS 27 预装场景的 `appium-ios-remotexpc`，每一层都有退路。
- **而在“自动化签名体验与工程克制之间平衡得最巧的”：其实是 `Mobilerun`（预编未签包 + Xcode/ASC 双后端重签 CLI）与 Maestro 社区（macOS 官道 `xcodebuild` + `devicectl` + 动态端口转发）。**

### 6.2 落回到 TEA 的融合架构：零编译自动重签 + Appium 十余年真机交互

结合 TEA 已确认的边界（执行层 `platform` 枚举拆分 `ios-simulator` / `ios-device`，各自呈现真实 API 差异；归档输出统一 `projects/<name>-ios/` 与 `platform: ios`；纯 TypeScript/Node.js MCP Server），要把「Mobile-MCP 的零编译未签 `.ipa` 自动重签」与「Appium 沉淀十余年的真机交互」真正结合起来，核心由以下 3 块组成：

1. **分发与装机：预编译未签名包 + 纯 TypeScript 自动推导 Bundle ID 重签（零编译、零 Go 守护进程）**：
   - 真机预编译包（`arm64`）按 Appium WDA v13+ / `devicekit-ios` 的通行做法**剔除内嵌 `Frameworks/XC*.framework`**，动态链接真机 DDI 自带的匹配版本 `XCTest` 框架，从而实现单份未签名包跨 iOS 17–26+ 复用；
   - 宿主机在 TypeScript 中直接调用 macOS 原生 `security cms -D` 解析用户 `.mobileprovision`，从 `Entitlements.application-identifier` 自动推导真实 Bundle ID（兼容精准 ID 与通配符 `*` 升级），从 Keychain（`security find-identity -v -p codesigning`）自动匹配未吊销证书、校验目标 UDID 是否在 `ProvisionedDevices` 中，再由内向外（`Frameworks/` → `PlugIns/*.xctest` → 主 `*-Runner.app`）调用 `codesign` 完成原地重签，最后通过 `xcrun devicectl device install app` 零编译装机（全程约 1–2 秒）。
2. **宿主机通信与拉起（脱离 Appium Server，保持单 Node.js 运行时）**：
   - **USB 端口转发**：Node.js 原生直连 macOS `/var/run/usbmuxd` 转发设备内 HTTP 端口，免装 `iproxy` / `go-ios`、零 `sudo`；
   - **系统外围管理**：`xcrun devicectl` 负责真机发现、全量应用清单（`--include-all-apps --json-output`）、装卸包与拉取 `systemCrashLogs` `.ips` 崩溃日志；
   - **零编译拉起 Runner**：iOS 17–26 可由 `xcrun devicectl device process launch` 直接传端口环境变量拉起（零 `xcodebuild`、零 `sudo`）；面向 iOS 27+（`devicectl` 拉起 Runner 进不了后台，`appium#22636`）可对接 Node 同构的 `appium-ios-remotexpc` 隧道，或作为兜底走 `xcodebuild test-without-building`。
3. **设备内 Helper：100% 复用自研 `apps/ios-helper/`，参考 WDA 源码强化真机交互**：
   - 由 TEA 自行构建剥离 `XC*.framework` 的未签名 `TeaIosHelper` 真机包，模拟器与真机共用同一套 Swift 协议、紧凑树与通知横幅事件（绝不直接套壳 WDA 包）；
   - 参考 Appium / WDA 十余年源码沉淀，定向补齐和加固 `apps/ios-helper/` 在真机上的关键交互：
     1. **设备内截屏与剪贴板路由**：新增 `GET /screenshot`（参考 WDA `XCUIScreen.main.screenshot()`，在设备侧输出物理像素 JPEG，规避宿主机截屏缺口）与 `POST /clipboard`（参考 WDA `UIPasteboard.general` 写入与失败显式报错）；
     2. **抓树真机防卡死（参考 WDA `FBXCAXClientProxy` / `accessibilityDeadline`）**：当前 `activeApp.snapshot()` 走公开快照 API，真机重页面（复杂 SwiftUI / 电商长列表 / 高帧动画）更容易触发 `testmanagerd` 超时或无限挂起；参考 WDA 在 IPC 请求侧下发 `snapshotMaxDepth` / `snapshotMaxChildren`，并在抓树前做主线程响应探测（`accessibilityDeadline`），遇卡死快速报错而非无限挂死；
     3. **触控/滑动绕开 XCTest 空闲等待（参考 WDA `XCPointerEventPath` / `XCUIApplicationProcess+FBQuiescence`）**：当前点击与滑动走公开 `XCUICoordinate`，在持续动画/直播/视频页上真机 XCTest 往往卡在内置 quiescence 等待；参考 WDA 源码用 `XCSynthesizedEventRecord` + `XCPointerEventPath` 合成触摸和滑动事件（与我们已验证跑通的键盘事件合成复用同一条 `XCTRunnerDaemonSession.synthesizeEvent:completion:` 通道），彻底跳过静默动画卡顿；
     4. **真机系统弹窗与锁屏/状态边界（参考 WDA `FBAlert`）**：补充 iOS 18+ 迁出 SpringBoard 的独立系统权限进程（如 `com.apple.ContactsUI.LimitedAccessPromptView`）识别，以及真机锁屏状态检测（避免锁屏状态下盲发点击）。
