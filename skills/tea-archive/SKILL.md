---
name: tea-archive
description: 维护与离线整理 TEA 的 App 档案（projects/<项目名>-<platform>/）。适用于测试或探索过程中的建档与更新，也适用于随时独立唤起对已有文档做离线巡检、归类瘦身（将单页注意点下沉回对应页面/功能、精简应用级通用笔记）、清理孤儿截图与修复校验告警。无需连接设备。
---

# TEA App 档案建档与整理（`tea-archive`）

> 动手新建、修改或重构任何档案前，**MUST 先完整读取 [references/app-map.md](references/app-map.md)**（目录结构、五类路由、YAML 契约、页面档案通用标准、HTML 与笔记规范、命令速查）。

## 两种使用模式（均无需连接设备）
- **模式 A：建档与日常更新**（由 `tea` Skill 在测试/探索中引用，或手动补档）：读完 `references/app-map.md` 后落盘，再跑 [check_notes.py](scripts/check_notes.py) 确认 0 Error。
- **模式 B：离线整理与归类（Dreaming）**（用户随时独立唤起）：按下方「二、离线整理流程」对整个项目档案集中巡检、归类、瘦身与修复告警。

---

## 一、核心设计思想（具体字段与校验细则见 `references/app-map.md`）

1. **两层拓扑正交**：`pages/**` 构成纯粹的 `Page -> Page` 路由主干（物理目录树即逻辑父子树）；`features/*.md` 单层平铺、严格由宿主页单向挂载（`Page -> Feature`），绝不用 `features/` 串联跨页流程。
2. **内容完整性与契约分离**：每份页面/功能档案须满足 [references/app-map.md](references/app-map.md) 的「页面档案通用标准」；`pages/` 与 `features/` 只记录跨账号、跨时刻成立的稳定结构、规则与实测跳转，当次运行的动态数值、偶发浮窗、报错与过程留痕留在 `runs/<run_id>/`。
3. **测试注意点按作用域单一归属（不双写）**：
   - 仅对单个页面或单个功能生效的坑、定位技巧与判定口径 → 写入对应文档的可选小节 **`## 测试注意`**（无则省略）；
   - **跨页面、全应用级成立**的长期通用规律与环境约束 → 写入 **`notes/general.md`**（仅在发现新全局规律时更新，失效即就地删改）。
4. **安全与原子维护**：严禁写入任何 `credentials.yaml` 明文凭据；页面、子树或功能改名与跨层级迁移一律使用 `check_notes.py --move` 原子执行，禁止手工 `mv`。

---

## 二、模式 B：离线整理与归类流程（Dreaming）

当用户要求“整理项目文档 / 归类笔记 / 清理档案告警”时，无需连接设备，按四步执行：

1. **全量盘点现状**
   - 运行 `python3 <tea-archive_dir>/scripts/check_notes.py projects/<项目名>-<platform>` 获取全部 Error、Warning 与 `notes/general.md` 字数；
   - 若 TEA MCP 可用，也可通过 `tea_run_code` 执行 `inspect((await tea.map.overview({ workspaceRoot: "<工作区绝对路径>", includeAudit: true })).report)` 查看整棵路由树、`frontier (unexplored)`、`notes:` 清单、孤儿功能与死胡同页；
   - 若项目仍保留旧中文笔记文件名（如 `notes/操作笔记.md` 或 `notes/应用级通用笔记.md`），更名为 `notes/general.md` 并同步更新全部库内引用。
2. **笔记作用域分流与精简**
   - 逐条审阅 `notes/general.md`（及 `notes/` 下专题文件）：单页/单功能条目下沉回对应 `pages/`/`features/` 的 `## 测试注意`（已有则合并去重）并从通用笔记删除；跨页面通用规律合并同类项、清除已失效旧条目。
3. **结构治理与冗余清理**
   - **截图副本清理**：`projects/<项目名>-<platform>/screenshots/` 仅为参考副本（原图永久留在 `runs/<run_id>/shots/`），直接清理未被引用的孤儿副本；超 3 张图的文档按子视图/功能拆分或精简，并同步删除不再引用的旧副本。
   - **拓扑与链接修复**：修复断链、缺失溯源、非法 YAML、`features/` 反向链接与孤儿功能；改名或归入父目录统一走 `check_notes.py --move`；核对已实测覆盖的 `unexplored` 条目。
   - **严禁捏造**：只做归类、去重、迁移、清理和对照已有 `runs/` 事实补链，不编造未实测过的界面或规则。
4. **终验与交付摘要**
   - 重跑 `check_notes.py` 确认 **0 Error** 并尽量清零可修复 Warning；
   - 向用户汇报精简结果：下沉了哪些条目、`notes/general.md` 字数前后变化、清理了哪些孤儿图/告警，以及需后续真机确认的遗留项。
