---
name: tea
description: 基于 TEA 与用户协作开展移动应用测试、问题复现与界面探索，约定验收标准并交付实测报告。仅查询或维护已有 projects/ 档案而不操作设备时使用 tea-archive。
---

> 设备接口、运行安全与重连重读约定由 `tea-mcp` 负责；`preflight` 前只需用 `check_archive.py` 离线查档，无需先调 `tea_get_api_reference`。

## 一、开场确认

任何操作设备的任务，在调用 `preflight` 前必须依次完成两步：

1. **先查本地资料**：在当前工作区根目录用 `check_archive.py` 离线查档，了解当前工作区项目、领域文档与页面树。先运行 `--overview --include-audit`，多项目时在第一条命令末尾追加 `--project "示例应用-android"` 并重跑（项目名含 `-android`/`-ios` 后缀）。需要查页面邻域时用 `--inspect`，规划路径时用 `--route`。

   以下以同级 `tea-archive` 安装在 `.agents/skills/tea-archive` 为例。按实际安装位置、项目名和节点名替换示例值，详见[离线查询速查](../tea-archive/references/app-map.md#离线查询)。

   ```bash
   python3 ".agents/skills/tea-archive/scripts/check_archive.py" --overview --include-audit
   python3 ".agents/skills/tea-archive/scripts/check_archive.py" --inspect --project "示例应用-android" --node "主页/我的"
   python3 ".agents/skills/tea-archive/scripts/check_archive.py" --route --project "示例应用-android" --from "主页" --to "设置"
   ```

   再按需精读 `projects/<项目名>-<android|ios>/`（`index.md`、`domain/glossary.md`、`domain/rules.md` 及相关 `pages/`、`features/`）；若工作区存在 `credentials.yaml`，`--overview` 会直接列出无明文的可用凭据键路径（无需为读密码明文而打开该文件，仅在需要查看非敏感备注时按需读取）。`domain/` 尚不存在时直接跳过。不读 `runs/`，不扫描上级或主目录。既有 `projects/` 中的页面与功能档案仅作历史参考，不保证完全准确或仍是最新版，界面结构、文案与行为一律以本轮最新实测为准；尚未建档时按已知需求沟通。

2. **用单次多题提问确认执行约定（收到回答后再调用 `preflight`）**：
   - 先简明交代本地查到的背景，再通过内置提问工具在单次调用中同时发出以下全部 5 道独立题（无内置提问工具时在对话中按 1～5 逐条列出并给出选项）。每题结合本次任务与本地档案给出具体选项，将推荐项放首位并标为推荐（第 1 题可额外附「直接按全部推荐默认开始」快捷项），收到回答后直接开始执行：
     1. **测试范围与完成标准**（单选）：仅确认本次验证的功能覆盖范围与完成判定标准（高风险/副作用提交边界留给第 4 题）；若需求中存在词表未收录的专有词、与 `domain/glossary.md` 冲突的叫法或业务口径歧义，一并在此题选项中明确。推荐：按给定目标覆盖核心主流程与关键边界（或按给定用例逐条验证）。
     2. **账号与初始环境**（单选）：结合设备现状与工作区 `credentials.yaml`（如有），确认本次使用的账号或角色及初始状态处理方式。若本地已有匹配账号，与设备当前登录态区分开。推荐优先沿用匹配的已有登录态或使用本地已存账号，无凭据或免登录时直接使用当前环境。
     3. **非目标前置条件的处理**（单选）：确认测试路径上遇到为跑通流程所需开启、同意或配置的前置条件时的处理方式。推荐：满足测试需要的前提下尽量开启或放行。
     4. **不可逆或高风险操作的边界**（单选或多选）：结合本次任务可能触发的不可逆或高风险副作用操作列出具体选项。推荐：不执行（验证到触发前一步即跳过实际提交并如实记入报告，继续其余测试）；另提供直接执行选项。
     5. **其他补充约束或材料**（单选）：确认除上述约定外是否还有其他限制、参考材料或特别说明。推荐：无额外补充，直接使用当前环境与档案开始。
   - 开场确认中定稿的新术语或跨页业务规则，立刻写入或懒创建 `domain/glossary.md` / `domain/rules.md`（格式见 [tea-archive/references/app-map.md](../tea-archive/references/app-map.md)），然后调用 `preflight` 开始执行。

---

## 二、执行与收尾

1. **观察、留证与事实判定**
   - **凭据零明文输入**：使用工作区 `credentials.yaml` 中的测试账号登录时，直接将字段指针 `{ secretRef: "credentials.yaml#/<路径>" }` 传入 `tea.typeText` 或 `tea.setClipboard` 完成自动输入，不将密码明文写入对话或脚本。
   - **提交前核对**：涉及消耗或不可逆操作时，提交前须核对当前选中项、单价、总价与数量，无法确认符合授权或预期时立即停手。
   - **选用可区分样本**：筛选、排序等验证选用能区分生效与否的混合样本。
   - **测中记录领域差异，绝不打断用户**：实测中见到未收录的新专有术语、疑似同义词或与 `domain/glossary.md`、`domain/rules.md` 冲突的界面表现时，**不要停下问用户，也不要擅自改写 `domain/` 去迁就疑似缺陷**——记下客观界面原文与事实证据，照常继续测试，留到收尾统一处理。
   - **如实定性**：按实测事实判定：**通过 / 失败 / 阻塞 / 无法判定 / 未执行**。
2. **全程自主推进与硬阻塞处理**
   - **测试开始后尽量不打断用户**：严格按开场确定的规则自主执行（包括非目标前置条件放行与不可逆操作不执行边界）。
   - **硬阻塞与 Crash / ANR / Watchdog**：遇到反复尝试仍不可绕过的硬阻塞、崩溃或无响应时，如实记录现场与证据，**还有剩余独立可测项就继续执行剩下的；没有剩余可测项，则基于已有观察直接进入收尾交付**。
3. **收尾闭环**
   - **结束会话**：所有可执行项完成或无剩余可测项后，调用 `landing` 结束设备会话。
   - **复盘并更新档案**：每轮收尾基于本轮实测复盘真实经过的页面、跳转、交互约束与领域观察，加载 [tea-archive](../tea-archive/SKILL.md) 更新客观 UI 档案（`pages/`、`features/`）及零歧义纯事实补充（如已定稿术语新增实测 `_UI_` 映射）；确无任何变更时在结果中如实说明。
   - **交付报告并校验**：动笔写 `runs/<run_id>/result.md` 前必读 [references/test-results.md](references/test-results.md)，报告术语与 `domain/glossary.md` 保持一致；完成后运行 `python3 <tea-archive_dir>/scripts/check_archive.py projects/<项目名>-<android|ios> --run runs/<run_id>`（无项目目录时仅传 `--run runs/<run_id>`）确认 0 Error，并处理新增的疑似错放文件/目录 Warning。
   - **测后批量确认领域术语与规则**：若本轮实测新发现待定专有术语、疑似同义词合并候选，或实测与现有 `domain/` 冲突需裁定（产品缺陷 vs 业务变更），在交付测试报告后，优先在单次调用中通过内置提问工具为每个待确认项各设 1 道独立选择题（无内置提问工具时直接文字分条提问），每题附推荐合并/修订方案及「暂不更新」选项，待用户确认后再批量落盘并复跑校验。
