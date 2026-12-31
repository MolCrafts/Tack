# Tack 出题流程规格（question-flow）

状态：草案 v1（2026-11-24）。本文件是 `@tack/taskforge` 出题、盲解、评分流程的总规格；各阶段的详细行为在 `question-flow/` 目录下。

## 0. 原则

1. **流程逐阶段确定**：（计划任务的自动执行是后来增加的协议，由 `question-flow/09-validation-plans.md` 单独规定；其余不增不减。）阶段划分、每阶段的输入输出文件与字段、程序检查与拒绝条件、给 agent 的指导内容、路由与判定，全部按本规格及 `question-flow/` 下的阶段规格执行，不增不减。同样的材料与配置，应当产出基本相同的题目。
2. **只有软件架构可以有自己的设计**（见 §2）：插件与工具形态、harness、计算层、盲解执行服务、用户交互通道。架构上的不同不得改变任何阶段的语义、文件内容或判定结果。
3. **规格以实际行为为准**：阶段规格里标注的"说明文字与实际行为不一致"之处，一律按实际行为实现，并在 §4 列出。
4. **逐阶段隔离验证**：每个阶段单独运行，用固定输入与基准结果逐项对比（§5）；所有阶段对齐后再跑端到端。
5. **不支持历史任务**：各阶段规格里标为"历史任务"或 legacy 的分支不实现：没有实时研究的任务、没有 `validation.mode` 的任务、`inputs/skillbank-manifest.json`、`require_author_oracle`，以及 Stage08 补录 `resource.json`（`resource_addition_review`）。

## 1. 阶段总览

| 阶段 | Tack 工具 | 详细规格 |
|---|---|---|
| 启动检查与总流程、Stage08 冻结与发布、整题科学审核 | taskforge_publish | question-flow/00-08-overall-publish.md |
| Stage01 输入与环境就绪 | taskforge_intake | question-flow/01-02-intake-brief.md |
| Stage02 科学研究与设计简报 | taskforge_brief | question-flow/01-02-intake-brief.md |
| 实时研究与追问（Stage02/03/06/07/08 共用） | taskforge_research | question-flow/research-live-inquiry.md |
| Stage03 初版题包与整题审核 | taskforge_author | question-flow/03-author.md |
| Stage04 隔离限时盲解 | taskforge_blind | question-flow/04-blind.md |
| 验证计划：Stage04 的自动执行及其对 Stage01–03、06–08 的要求 | taskforge_solve | question-flow/09-validation-plans.md |
| Stage06 解题原因调查 | taskforge_experience | question-flow/06-07-experience-reconstruct.md |
| Stage07 科学重构 | taskforge_reconstruct | question-flow/06-07-experience-reconstruct.md |

没有 Stage05，没有 Hint 路由；协议只有 research-loop-v2。

## 2. 架构映射（唯一允许的不同）

| 环节 | 规格中的形态 | Tack 的实现 |
|---|---|---|
| 主控 | 一个长期 agent 会话，按阶段调用确定性命令 | Tack harness 会话（Codex app-server 或 Claude Agent SDK），确定性命令实现为插件工具 |
| 阶段命令 | 每阶段的子命令（prepare / finalize / record / decide …），输出 JSON，成功退出码 0、拒绝时 `ready=false` 与退出码 2 | 同名工具 action，参数与输出 JSON 字段相同；拒绝时返回 `ready=false` 与相同的原因文字（工具以错误结果返回） |
| 任务目录 | inputs/、skillbank/、artifacts/<question_id>/vN/…、changelog/ 等 | 完全相同的相对路径、文件名、JSON 字段与摘要算法 |
| 回答者 | 宿主多 agent 机制创建的持续子 agent（第一问创建，之后同一 agent 续问） | harness 的子 agent 机制（Codex 多 agent / Claude Code subagent），由 taskforge_research dispatch 给出创建/续问参数，bind 记录实际身份 |
| 指导文字 | 流程总则、共同质量要求、阶段 Skill、题型 Skill、各项契约 | Tack 自带 `packages/taskforge/guidance/`，内容逐条等价，只把命令换成 Tack 工具名 |
| 盲解执行服务 | 外部执行服务：隔离沙箱运行官方 agent CLI，限时、封存提交、独立评分；agent 写入服务收据与每轮结果 | taskforge_blind 通过 molq 提交解题作业（任务镜像 + 官方 CLI，不含 Tack）与独立评分作业；服务收据、每轮结果与平台故障记录由 Tack 按相同格式写入；解题者收到的提示与 CLI 配置与规格一致 |
| 完成闹钟 | 宿主监听器 + 事件投递 + ack | Tack 作业监视器在作业结束时把通知作为下一条消息送入原会话；事件 id、去重语义相同 |
| 计算 | agent 在隔离计算环境中运行 | taskforge_compute / taskforge_image（molq） |
| 用户交互 | agent 在对话中向用户提问 | 批量运行器的收件箱与决策记录（自动应答策略见插件 README） |
| 进度页 | 任务目录内的 HTML 进度页，本机预览 | 相同的 HTML 文件；预览可选 |

## 3. 指导文字

`packages/taskforge/guidance/` 下的文件是给主控与回答者的全部指导，内容与规格要求逐条一致：

- `flow.md`：流程总则（快速开始提示词、启动规则、核心原则、完整流程、版本与修复边界）；
- `rules/`：共同质量要求、实时研究协议、外部工具与资源、逐问审核、进度页、上下文开销等共同契约；
- `stages/`：Stage01–08 各阶段指导（含题面写作标准、科研真实性、题包契约、经验卡与重构问题）；
- `types/<题型>/<版本>/`：题型定义（SKILL、common、scoring/submission、review、questions、stages）；
- `type-design/`：题型选择与共创指导。

绑定规则：任务绑定一个题型版本目录，复制进任务目录 `skillbank/`（与 Stage01 规格一致）。

## 4. 说明文字与实际行为不一致之处（按实际行为实现）

1. Stage03：题包契约示例把 artifacts 写在 [environment] 下且缺 [agent] 表；程序检查要求顶层 artifacts 与 [agent].timeout_sec。按程序检查。
2. Stage03：说明称 reassess 否定的摘要会被拒；实际不检查。
3. Stage06/07：说明称问答必须关闭；实际问答为可选记录，硬前置是实时研究运行完成且依据未变。
4. 流程图有"整题审核 → 需要重构 → Stage07"一边；实际 Stage07 需要 Stage06 卡片，blind_resisted 无法产生卡片，此路径不可达。
5. Stage08：历史冻结路径不检查最后一次审核为 accept；盲解后的整题审核没有固定记录文件，发布前不检查其存在；"新内容使用新版本记录""盲解后选择冻结"无对应实现。
6. 实时研究：说明的顺序为 dispatch→bind→investigate；实际只要求调查在提问之后、complete 之前。close 总进入 draft。
7. Stage04：完成闹钟读取时限的路径固定为"版本根/problems"；同一 execution_id 的平台故障记录会覆盖。

## 5. 逐阶段隔离验证

- **基准结果**：每个阶段用固定输入夹具运行一次参照实现，保存其产出为基准（只读夹具，放在 Tack 仓库外的测试数据目录）。
- **对比**：同一夹具运行 Tack 的对应工具，逐项比较：
  - 确定性项：文件树、JSON 字段与取值、摘要、拒绝原因与 ready 标志，逐字节或逐字段一致；
  - 需归一化项：时间、UUID、绝对路径、run_id，替换为占位符后比较；
  - 依赖模型的项（题面、审核正文）：结构与必含要素比较，不比字面。
- **负例**：每个阶段规格第 7/8/9 节列出的拒绝用例全部覆盖，原因文字一致。
- **顺序**：Stage01 → 实时研究 → Stage02 → Stage03 → Stage04（确定性层：手写收据与结果；端到端层：同一冻结题包各跑一轮）→ Stage06 → Stage07 → Stage08。全部对齐后，用快速测试材料（LJ 团簇）端到端各跑一次，比较产出的题目。

## 6. 实施顺序

1. 阶段规格整理为 Tack 自己的文档（本目录），无外部名称与代码位置引用。
2. 指导文字整理为 `guidance/`（逐条等价，命令换成 Tack 工具）。
3. 逐阶段实现工具，每完成一个阶段即做 §5 的隔离对比，通过后再做下一阶段。
4. 端到端对比。
