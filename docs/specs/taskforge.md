# Spec：Tack taskforge 出题插件（出题 · 解题 · 评分三部分）

状态：2026-12-28，按现有代码重写。阶段规格见 `question-flow.md` 与 `question-flow/`；批处理与计算的归属见 `normalization.md`；使用方法见 `packages/taskforge/README.md`。

早先的草案（v0.4，2026-11-24）把每道题做成一个 molab 项目、把评分内容放进同级评分项目、在作业里运行 molab 执行器。这个设计没有实施，不再有效。

## 0. 一句话

`@tack/taskforge` 在 Tack 的 harness 上按既定流程逐阶段出题、盲解、评分；批处理在 `tack web` 里运行，计算经 `@tack/compute` 交给 molq，一道题的全部状态在它自己的任务目录里。

| 层 | 负责 | 由谁提供 |
|---|---|---|
| 插件 | 出题、解题、评分三部分；各阶段的确定性工具与指导文字 | `@tack/taskforge` |
| 宿主 | 运行批处理，把条目绑定到 DSH 会话，监视作业，提供面板与命令行接口 | `tack web` 加载 `@tack/taskforge/dsh` |
| harness | 主控与子 agent 用哪个 agent 运行 | `@tack/harness`（Codex app-server / Claude Agent SDK） |
| 计算 | 提交、账本、取消、会话里的作业 | `@tack/compute` |
| 调度与平台 | 作业、镜像、集群、额度、凭证 | molq（平台细节只在 molq 里） |
| 记录 | 条目与每次尝试在 molab 工作台里可见 | `@tack/lab`，直接写 molab 的磁盘格式 |
| 题包 | 题目长什么样 | Harbor 任务格式（schema 1.3） |

## 1. 目标与非目标

### 目标

1. **流程确定**：阶段（Stage01–04、06–08，实时研究）、每阶段的输入输出与字段、程序检查与拒绝条件、路由与阈值、评分与版本规则，按 `question-flow/` 的阶段规格执行。带 `validation.mode` 的计划任务另按 `question-flow/09-validation-plans.md`。只有架构（§2）可以有自己的设计。
2. **指导文字只有一份**：主控、回答者、各阶段、各题型的要求都在 `packages/taskforge/guidance/flow/`；系统提示只指向这些文件并说明工具对应，不另写要求。
3. **一个插件，三部分**：author、solve、grade 共用插件内部的阶段代码。
4. **磁盘上的任务目录是唯一依据**：宿主重启、换会话、换账号之后，都从任务目录接着做。
5. **计算作业不依赖 Tack**：作业里只有任务镜像、官方 agent CLI（解题时）和题包文件。
6. **题包就是 Harbor 任务**。

### 非目标

- 不用 DSH 的 agent loop 作主控。
- 插件不直接调用 molq 或任何计算平台，不认识任何集群。
- 不替操作员选择或轮换模型账号。

## 2. 架构

| 环节 | 实现 | 代码 |
|---|---|---|
| 主控 | 每个条目一个 harness 会话，长期使用，按阶段调用插件工具 | `src/batch/runner.ts` |
| 阶段命令 | 插件工具的 action；拒绝时 `ready=false` 并给出原因。同一套命令也可用 `tack taskforge flow …` | `src/flow/`、`src/command.ts` |
| 任务目录 | 流程规定的 `inputs/`、`skillbank/`、`artifacts/<question_id>/vN/{problems,trace,changelog}` | §5 |
| 回答者 | harness 自带的子 agent；`taskforge_research` 的 dispatch 给出参数，bind 记录身份 | `src/flow/research.ts` |
| 盲解执行服务 | 解题作业与评分作业分开；轮次、收据与结果由插件写 | `src/solve/`、`src/grade/` |
| 验证计划 | `plan.ts` 决定下一步（纯函数），`pipeline.ts` 执行 | `src/solve/` |
| 作业完成 | 监视器结算作业，把通知送入原会话 | `src/watch.ts` |
| 用户交互 | 决定请求（`taskforge_decide`）与回复的收件箱 | `src/batch/runner.ts` |
| 网页与命令行 | 同一个后端 `/api/tack/taskforge` | `src/web/`、`client/` |

### 2.1 三部分与阶段

| 部分 | 阶段与工具 |
|---|---|
| author（出题） | Stage01 `taskforge_intake`、Stage02 `taskforge_brief`、实时研究 `taskforge_research`、Stage03 `taskforge_author`、Stage06 `taskforge_experience`、Stage07 `taskforge_reconstruct`、Stage08 `taskforge_publish`；计算 `taskforge_compute`、镜像 `taskforge_image`、决定 `taskforge_decide` |
| solve（解题） | Stage04 的执行服务 `taskforge_solve`：就绪收据、对照与盲解、状态、重评分 |
| grade（评分） | Stage04 的记录与路由 `taskforge_blind`；轨迹导出 `taskforge_atif` |

### 2.2 批处理

- 一个批处理由 manifest 描述，`tack web` 进程里的一个 `BatchRunner` 运行它。每个条目绑定一个 DSH 会话，每次尝试是该会话里 kind 为 `taskforge` 的后台作业。
- `concurrency` 是同时打开的主控会话数。失败（`failed`）和停滞（`stalled`）的条目关闭会话、让出名额；回复后在原会话接着做。等人的条目（`needs-user`）保留名额。
- 会话空闲、没有未结束的作业、也没有待送的通知时，运行器提醒主控继续，最多 `maxNudges` 次。
- 引擎已经没有原来的对话时（resume 报告对话不存在），运行器记录 `session-lost`，另开新会话，从任务目录接手；其他 resume 错误仍按失败处理，保留原对话。
- 已完成的条目不接受回复，接口明确拒绝。
- 取消条目或停止批处理会在任务目录写 `stopped.json`，并取消它的作业。取消不了、照常结束的作业仍然结算入账，但计划不再启动新作业。人工重新运行或回复该条目时清除这个标记。

### 2.3 作业与通知

- 解题作业在 `/app` 下运行官方 agent CLI，输入是题面与 `environment/`；评分作业另起，运行 `tests/test.sh`，输入是封存的提交。两者互相看不到对方的私有内容。
- 每个作业在 `<stateDir>/jobs/` 有一份记录，每条通知在 `<stateDir>/notices/` 有一份（`stateDir` 缺省为 `$TACK_HOME/question`）。
- **轮次的身份是 `round.json` 的 `id`**，不是目录名：题包更换后目录名会重用。没有 `id` 的旧记录用题包摘要与提交时间对应。原轮次已经存档的作业不再改写任何轮次，只推动当前计划前进。
- molq 的提交结果未知时，`@tack/compute` 返回没有 `ref` 的 `submitting` 作业。这算已接受：先以 `{run_id: <账本 id>}` 引用，真正的 `ref` 出现后换上。`failed` 且没有 `ref` 才是拒绝。
- 账本里连续几次查不到的作业、以及账本报告 `lost` 的作业，都是终态。
- 结算反复出错时有次数上限（`SETTLE_ATTEMPTS`），到达后轮次记为终态，并发一次通知。
- 通知先于终态标记写入，编号由内容决定，重复结算不会重复通知。宿主接受该轮消息后才算送达。

### 2.4 评分的可信边界

- 从解题作业取回的只有指定的输出（提交、agent 日志、`solver.json`、用时记录）。作业目录里的 `verification/`、`round.json` 或任何像成绩的文件都不进入轮次目录。
- 每个评分作业写自己的 `verification/<运行编号>/`，成绩只从 `round.json` 的 `verifier_run` 指向的目录读取。旧轮次的 `verification/verifier/` 布局仍可读。
- 评分作业没有运行（平台故障）与评分器有缺陷是两回事，见 `question-flow/09-validation-plans.md` §4。

## 3. DSH 只用插件系统

- 用到的部分：cordis 的插件加载与服务、`defineTool` 形式的工具、会话与后台作业、右侧栏标签页。
- 不用的部分：DSH 的 agent loop、preset、子 agent 工具。主控运行在 `@tack/harness` 上。
- 只有 harness 层驱动 agent、引用 agent SDK；`@tack/taskforge` 不引用 `@openai/*` 或 `@anthropic-ai/claude-agent-sdk`。

## 4. harness 层（`@tack/harness`）

harness 层做两件事：
- 在宿主上跑**交互会话**：主控、答疑者、审稿人；
- 为计算作业生成**无界面运行的描述**：盲解。

### 4.1 交互会话接口

接口以 `packages/harness/src/types.ts` 为准：`Harness` 有 `start`、`resume`、`headless`；`Session` 有 `send`、`interrupt`、`status`、`on`、`close`。`send` 在该轮结束时返回 `Turn`（`completed` / `interrupted` / `failed`，失败时带引擎自己的 `errorCode`）。

### 4.2 两个实现

| | codex | claude-code |
|---|---|---|
| 交互会话 | 官方 `codex app-server` 协议 | Claude Agent SDK |
| 插件工具 | MCP | MCP |
| 子 agent | Codex 自带 | SDK 的 agents |
| 无界面运行（作业内） | `codex exec --json …` | `claude -p --output-format stream-json …` |

### 4.3 工具桥与事件

- 宿主为交互会话提供本地 MCP 服务，原样暴露插件工具的名字、描述与参数 schema。
- 会话事件统一为 `turn.start`、`turn.end`、`tool.before`、`tool.after`、`subagent.start`、`subagent.end`、`message`，以 cordis 事件 `harness/event` 发给插件。

### 4.4 记录与 ATIF

- 会话记录目录按 Harbor 的 agent 日志布局保存。
- `exportAtif` 用 Harbor 自己的转换器导出 ATIF，再用 Harbor 自己的校验器校验；需要一个装有 Harbor 的 Python（`harborPython`）。

### 4.4a 模型账号

- 主控用 `controllerAccount`，解题作业用 `solver.account`；不指定时用 CLI 自己的登录。凭证只进子进程环境，不进命令行、配置文件或记录。
- 选账号、换账号由操作员改配置。解题作业每次提交时读取；批处理运行器在当前轮次结束后用新账号 resume 同一会话。
- 额度用尽由 harness 的 `isQuotaTurn` 判断。条目停在 `needs-user`，换账号后自动接着做；普通限流按服务故障重试。

### 4.5 作业内无界面运行的描述

`headless(spec)` 不启动任何进程，只返回纯数据：CLI 名称、命令行、标准输入文件、环境变量、需要的密钥名、需要预先放置的文件、日志目录。作业里只运行官方 CLI。

## 5. 磁盘布局

批处理目录所在（或工作目录所在）的 molab 工作区里：

```
projects/taskforge/
  work/<batch>/<item>/<task_id>/     任务目录
  experiments/<batch>/runs/item=<id>/
    executions/eNN/                  一次主控会话
    knowledges/                      design-brief.md（Note）、delivery.md（Report）
  experiments/<batch>/assets/        每个已发布的题包
```

任务目录：

| 路径 | 内容 |
|---|---|
| `inputs/`、`skillbank/`、`artifacts/<question_id>/vN/` | 流程规定的文件 |
| `artifacts/…/vN/trace/validation/service/<mode>/round-NN/` | 轮次：`round.json`、提交、日志、`verification/<运行编号>/` |
| `inputs/experience/.record.lock` | 任务记录的互斥锁 |
| `decisions.jsonl`、`records/`、`atif/` | 决定请求、主控会话记录、轨迹 |
| `stopped.json` | 人工停止的标记 |
| `work/validation-archive/`、`work/scales/` | 换题包之前的存档与规模快照 |

- 设计简报用 `Note`，不用 `Plan`：molab 的 Plan 只能追加，而简报会随 Stage02 重做而替换。
- **锁**：锁文件写明持有者的进程、主机与令牌，跨进程互斥，同一进程内可重入。持有者已退出、超过 10 分钟，或是旧版本留下的空文件时，可以接管。
- **题包摘要**：已发布的题包只有一种摘要（`src/flow/digest.ts` 的 `stagePackageDigest`，不计 `__pycache__` 与 `.pyc`），发布时去掉这些缓存。旧任务里包含缓存的摘要仍能通过核对。

### 5.1 保留期限

`<stateDir>` 里已处理的作业（`handled: true`）与已送达的通知（有 `deliveredAt`）不再是任何判断的依据，任务需要的内容都已写进任务目录。旧记录由 `tack tidy` 清理。未处理的作业不能删除。

## 6. 题包

目录结构、`task.toml` 字段与检查规则见 `question-flow/03-author.md`；多文件文本提交（`terminal-v1`）见 `question-flow/09-validation-plans.md`。

## 7. 验证

- 单元测试：`tests/unit/taskforge*.test.ts`，夹具在 `tests/taskforge-fixtures.ts` 与 `tests/fixtures/`。计算、harness 与 ATIF 转换器都用替身，不提交作业，也不调用模型。
- 各阶段的确定性行为与拒绝原因对照 `question-flow/` 的规格检查。

## 8. 停放的部分

`packages/taskforge/molab`（Python 包 `molab-question`，向 molab 注册 `QuestionBrief`、`QuestionReview`、`BlindVerdict`、`ExperienceCard`、`ReconstructionDesign` 五个知识类）来自早先的设计。现在没有代码使用它，也不随插件发布。保留源码，不维护，不要在新代码里依赖它。

## 11. 约束

**Q1 平台中立。** `packages/taskforge/src` 与 `packages/harness/src` 不出现任何计算平台名称或镜像仓库地址，由 `scripts/check-taskforge-neutral.ts` 检查（`npm run lint:taskforge`）。
