# Spec：Tack taskforge 出题插件（出题 · 解题 · 评分三部分）

状态：v0.4 草案（2026-11-24），待确认后实施。2026-12-12：批处理已迁入 tack web，计算改走 `@tack/compute`（见 §3 的更新说明和 `normalization.md`）。

v0.4 相对 v0.3 的变更：
- **流程照抄**：出题流程的阶段、交付物、检查、路由、评分逻辑与既定流程完全一致；给 agent 的提示词、要求、问题清单照抄原文，只去掉外部名称、把命令换成 Tack 工具（`packages/taskforge/guidance/flow/`）。各阶段的行为规格见 `question-flow.md` 与 `question-flow/`。
- **用 molab 管理**：一道题是一个 molab 项目；评分专用内容放在同级的评分项目里；所有计算是 molab 的 experiment / run，经 molab executions 运行（molab → molq）；记录用 molab 知识文档。插件不再自己维护任务目录、不再直接调用 molq。
- 保留：一个插件三部分、Tack 的 harness 层（可切换 Codex / Claude Code）、Harbor 题包格式、计算作业不依赖 Tack。

## 0. 一句话

`@tack/taskforge` 在 Tack 的 harness 上运行，按既定出题流程逐阶段出题、盲解、评分；题目的全部状态与计算都在 molab 里。

| 层 | 负责 | 由谁提供 |
|---|---|---|
| 插件 | 出题、解题、评分三部分；各阶段的确定性工具与照抄的指导文字 | `@tack/taskforge`，写在 DSH 的插件系统上 |
| harness | 主控与子 agent 用哪个 agent 运行 | Tack（Codex app-server / Claude Agent SDK） |
| 记录与计算 | 项目、实验、运行、资产、知识文档；提交计算 | molab（远程执行经它的 molq 插件） |
| 调度与平台 | 作业、镜像、集群 | molq 及其平台插件（平台细节只在 molq 与配置里） |
| 题包 | 题目长什么样 | Harbor 任务格式 |

## 1. 目标与非目标

### 目标

1. **流程完全一致**：阶段（Stage01–04、06–08，实时研究）、每阶段的输入输出与字段、程序检查与拒绝条件、路由与阈值规则、评分与版本规则，与 `question-flow/` 的阶段规格逐条一致。只有架构（§2）可以不同。
2. **指导文字照抄**：主控、回答者、各阶段、各题型的提示词与要求原文照抄，只做两类替换：去掉外部名称；命令换成 Tack 工具名。不改写、不概括、不增删。
3. **一个插件，三部分**：author（出题）、solve（解题）、grade（评分）共用插件内部的阶段代码；三部分可分别启用。
4. **molab 管理**：题目、版本、盲解轮次、评分、审核记录都在 molab 的项目层级里，可浏览、可复跑、可追溯。
5. **计算作业不依赖 Tack**：作业里只有任务镜像、molab 执行器、官方 agent CLI（解题时）和题包文件。
6. **题包就是 Harbor 任务**。
7. **逐阶段隔离验证**：每个阶段用固定输入与基准结果逐项对比，全部对齐后再端到端运行。

### 非目标

- 不引用、不调用、不复制外部系统的代码；Tack 内不出现外部系统名称。
- 不用 DSH 的 agent loop 或会话控制器作主控。
- 插件不直接调用任何计算平台或 molq；不自建任务目录之外的状态。

## 2. 分层与架构映射

| 环节 | 流程要求 | Tack 的实现 |
|---|---|---|
| 主控 | 一个长期 agent 会话，按阶段调用确定性命令 | Tack harness 会话；确定性命令是插件工具 |
| 阶段命令 | prepare / finalize / record / decide …，输出 JSON；拒绝时 `ready=false` | 同名工具与 action，参数与输出字段相同；拒绝原因文字相同 |
| 任务目录 | inputs/、skillbank/、artifacts/<question_id>/vN/…、changelog/ … | **就是 molab 项目目录**：这些相对路径、文件名、字段、摘要算法照旧，放在项目目录下；molab 的 experiments/、knowledges/ 与之并列 |
| 评分专用内容 | 题包 tests/、solution/、作者校准、评分记录；解题侧不可读 | 同级评分项目 `<项目>-grading`：完整 Harbor 题包（含 tests/、solution/）与评分运行都在这里；公开部分（instruction、environment）在题目项目里供解题运行使用 |
| 回答者 | 宿主多 agent 机制的持续子 agent | harness 的子 agent 机制；taskforge_research dispatch 给出参数，bind 记录身份 |
| 盲解执行服务 | 隔离沙箱运行官方 agent CLI，限时、封存提交、独立评分；写服务收据与每轮结果 | 题目项目下实验 `blind-vN`，每轮一个 run：工作流在任务镜像里运行官方 CLI（提示与配置照流程），提交登记为 run 资产；评分项目下实验 `grading-vN`，每轮一个 run，输入是该轮提交资产；taskforge_blind 按流程格式写服务收据、每轮结果、平台故障记录 |
| 出题侧计算 | agent 在隔离计算环境里计算 | 题目或评分项目下的实验与 run，经 molab executions 运行 |
| 完成闹钟 | 宿主监听器 + 事件投递 + ack | molab execution 结束后，插件监视器把通知作为下一条消息送入原会话；事件 id 与去重语义相同 |
| 设计简报、审核、经验卡、重构记录 | 任务目录内的文件 | 照旧的文件，同时登记为 molab 知识文档（Plan / Observation / Finding / Report / Note），文档引用对应文件 |
| 用户交互 | 对话中向用户提问 | 批量运行器的收件箱与决策记录 |
| 进度页 | 任务目录内 HTML | 同一文件；可在 molab UI 中浏览 |

### 2.1 计算作业

- molab 远程执行：计算节点运行 molab 执行器（`python -m molab.cli execute <run_dir>`），重建工作流后执行。任务镜像里没有 molab 时，由 molab 的 `--python` / `--preamble` 在作业开始时准备执行器（从配置给出的内部包源安装固定版本），镜像本身不改。
- 解题 run：工作流的唯一任务是在 `/app` 下运行官方 agent CLI，输入是 instruction.md 加流程规定的运行说明（中英两段，原文照抄），CLI 配置照流程（推理强度、关闭网页搜索、关闭向用户提问、重试参数）；时限由 task.toml `agent.timeout_sec` 决定；只收集 `/app/outputs` 与 CLI 原始记录。
- 评分 run：在独立作业里运行题包 tests/test.sh，输入是封存的提交资产，输出 reward 与评分日志。
- 平台相关的一切（集群、镜像仓库、代理、内部包源）只在 molq 与配置里。

## 2a. 三部分与阶段

| 部分 | 阶段与工具 |
|---|---|
| author（出题） | Stage01 taskforge_intake、Stage02 taskforge_brief、实时研究 taskforge_research、Stage03 taskforge_author、Stage06 taskforge_experience、Stage07 taskforge_reconstruct、Stage08 taskforge_publish |
| solve（解题） | Stage04 的执行服务：taskforge_blind 启动解题 run（prepare / service-ready） |
| grade（评分） | Stage04 的独立评分 run、record / decide / resolve-review 与路由；盲解后的整题审核记录 |

主控会话加载三部分；子 agent（回答者、审阅者）只加载各自需要的工具。

## 2b. 指导文字

`packages/taskforge/guidance/flow/`：照抄的流程总则（README.md）、各阶段指导（taskforge_intake/ … taskforge_publish/ 下的 skill/）、题型（skillbank/<题型>/<版本>/）、题型共创（skills/question-type-design/）、共同契约（contracts/）。任务绑定一个题型版本，复制进项目目录 `skillbank/`。主控的系统提示只指向这些文件并给出工具对应，不另写要求。

## 3. DSH 只用插件系统

> **2026-12-12 更新（`docs/specs/normalization.md` 阶段 3）：本节部分作废。**
> - 批处理不再跑在独立的 `tack` 进程里，而是由 `@tack/taskforge/dsh` 在 `tack web` 里运行。
> - 每个批处理条目绑定一个 DSH 会话，条目的每次尝试都是该会话里 kind 为 `taskforge` 的后台作业，会话右侧栏显示 Taskforge 标签页。
> - `tack taskforge batch ...` 改成 `tack web` 的客户端（`/api/tack/taskforge`）。
> - 计算统一走 `@tack/compute`：插件不再直接调用 molq，集群配置也只在 `compute.json` 里。
> - 主控 agent 仍然运行在 Tack 的 harness 上（Codex 或 Claude Code），不使用 DSH 的 agent loop，所以下面"不用的部分"里关于 agent loop 的约定仍然有效。

### 用到的部分

- cordis 的插件加载、`inject`、配置 schema（`cordis.patch.yml` 组合）、事件、timer；
- `defineTool` 形式的工具定义；
- 插件的提示片段。

### 不用的部分

- DSH 的 agent loop、preset、session controller；
- DSH 的子 agent 工具、ask-user 工具、web 主控。

### 宿主与约束变化

`tack` 进程负责：
- 加载插件图；
- 用所选 harness 启动会话；
- 把插件的工具、指令和钩子接到 harness 上。

`AGENTS.md` 里的 "Tack drives no subagent itself and wraps no SDK"（`architecture.test.ts`）要改为：
- 只有 harness 层可以驱动 agent、引用 `@openai/*` 或 `@anthropic-ai/claude-agent-sdk`；
- 插件不得引用这些包。

## 4. harness 层（Tack 提供）

harness 层做两件事：
- 在宿主上跑**交互会话**：出题主控、答疑者、审稿人等；
- 为计算作业生成**无界面运行的描述**：盲解。

### 4.1 交互会话接口

```ts
interface Harness {
  readonly id: "codex" | "claude-code" | string;
  start(spec: SessionSpec): Promise<Session>;
  resume(sessionId: string, spec: SessionSpec): Promise<Session>;
  headless(spec: HeadlessSpec): HeadlessLaunch;   // §4.5
}

interface SessionSpec {
  cwd: string;
  model: string;
  effort?: string;
  instructions: string;        // 由插件指令片段装配而成
  tools: ToolBridge;           // 插件工具，经 MCP 暴露
  permissions: "full" | "workspace-write" | "read-only";
  roles?: RoleSpec[];          // 插件声明的子 agent 角色
  env?: Record<string, string>;
  record: string;              // 会话原始记录写到哪里
}

interface Session {
  id: string;
  send(message: string): Promise<Turn>;
  interrupt(): Promise<void>;
  status(): SessionStatus;               // running | idle | waiting-user | failed
  events: AsyncIterable<HarnessEvent>;   // 工具调用前后、轮次结束、子 agent 启停
}
```

### 4.2 两个实现

| | codex | claude-code |
|---|---|---|
| 交互会话 | 官方 `codex app-server` 协议，复用 `@tack/codex` 的 wire 代码 | Claude Agent SDK |
| 插件工具 | MCP（`mcp_servers`） | MCP（`mcpServers`） |
| 指令 | developer instructions | `systemPrompt` 追加 |
| 子 agent | Codex 自带的 `spawn_agent` / `followup_task` | SDK 的 agents（Task 工具） |
| 无界面运行（作业内） | `codex exec --json …` | `claude -p --output-format stream-json …` |
| 原始记录 | rollout JSONL | 会话 JSONL / stream-json |

### 4.3 工具桥、事件、通知

**工具桥**
- Tack 为每个交互会话起一个本地 MCP 服务，原样暴露插件工具：名字、描述、参数 schema 都不变。
- 返回值的文本给模型，结构化部分写进记录。

**事件**

harness 事件统一为以下几类，以 cordis 事件发给插件：
- `tool.before` / `tool.after`
- `turn.end`
- `subagent.start` / `subagent.end`
- `session.end`

**后台通知**

计算作业结束、盲解结束时，Tack 用 `session.send` 把消息送回对应会话：
- 会话忙时排队；
- 宿主重启后按记录补送；
- 每条只送一次。

### 4.4 记录与 ATIF

- 交互会话和盲解作业带回的原始记录都原样保存。
- 由 `@tack/trajectory` 按 harness 选转换器，导出 ATIF：子 agent 嵌套，继承的上下文不重复计数，用 Harbor 校验器校验。

### 4.4a 模型账号

- 会话可指定一个模型账号（端点 + 凭证），做法照 wagent 的 API 账号：
  - Codex：用 `-c` 配一个受管 provider，所有 API 账号共用同一个 provider id（`tack_api`），凭证只放在子进程环境变量里。因为 Codex 会记住线程创建时的 provider 名，共用同一个 id，同一线程才能换到别的 API 账号上 resume。
  - Claude Code：`ANTHROPIC_BASE_URL` 加 `ANTHROPIC_AUTH_TOKEN`（bearer）或 `ANTHROPIC_API_KEY`（x-api-key）；内部网关另开 Claude Code 自带的网关兼容开关。
- 不指定账号时用 CLI 自己的登录。用 CLI 自己登录开始的 Codex 线程，之后只能继续用这个登录。
- **选账号、换账号不是 Tack 的功能**：由操作员改配置（比如在 wagent 里加账号，配置里写 `{"wagent": "<账号 id>"}`），Tack 只跟随配置：
  - 解题作业每次提交时重新读配置；
  - 批量运行器监视配置文件，`controllerAccount` 一变，就在当前轮次结束后用新账号 resume 同一会话；
  - 额度用尽时不在原账号上重试，停下来等操作员换账号，换好后自动接着做。
- 批量运行器的名额：失败（`failed`）和停滞（`stalled`）的条目关闭会话、让出名额，批次可以结束；回复后在原会话接着做。运行器自身出错只停这一条（`needs-user`，note 写明错误），不影响其他批次和 `tack web`。
- 每个 `tack web` 进程只有一个作业监视器，所有批次共用；一轮盲解只提交一次评分作业。

### 4.5 作业内无界面运行的描述（不依赖 Tack）

`harness.headless(spec)` 不启动任何进程，只返回一份纯数据，由解题部分放进 molq 作业。它包括：
- **agent CLI**：名字、版本，以及安装方式（镜像里预装，或启动时从固定版本的安装包安装）；
- **命令行**：例如 `codex exec --json -m <model> …`，题面从 `/app/instruction.md` 读入；
- **配置文件和环境变量**：模型端点、代理、`CODEX_HOME` / `CLAUDE_CONFIG_DIR`，以及作业里的密钥引用；
- **原始记录的输出路径**：例如 `/logs/agent/`，作业结束后作为 artifact 取回。

作业里运行的只有官方 CLI，Tack 只在宿主上生成描述、取回记录。


## 5. 题包：Harbor 任务格式

题包目录结构、task.toml 字段与检查规则按 `question-flow/03-author.md`（必需路径 7 项、resource.json 结构、task.toml 规则）。完整题包在评分项目；公开部分在题目项目。

## 6. 逐阶段隔离验证

按 `question-flow.md` §5：
- 每个阶段准备固定输入夹具（快速测试材料：LJ 团簇），先运行基准实现产生基准结果（只读夹具，放在 Tack 仓库外的测试数据目录；运行基准实现时不在其源码树写入任何文件），再运行 Tack 对应工具，逐项比较：确定性项逐字段/逐字节；时间、UUID、绝对路径、run_id 归一化后比较；依赖模型的内容比较结构与必含要素。
- 负例按各阶段规格的拒绝用例全部覆盖，拒绝原因一致。
- 顺序：Stage01 → 实时研究 → Stage02 → Stage03 → Stage04（确定性层用手写收据与结果；端到端层同一冻结题包各跑一轮）→ Stage06 → Stage07 → Stage08。全部对齐后端到端各跑一次 LJ，比较产出的题目。

## 7. 已定事项（2026-11-24）

1. **评分内容隔离**：完整题包（含 tests/、solution/）、作者校准与评分 run 放在同级评分项目 `<项目>-grading`；解题 run 与题目项目的 molab 作用域看不到它；主控（作者）可读写两者。与 reproduce 方法的 criteria 项目同理。
2. **molab 执行器进入作业**：任务镜像不改；作业开始时由 molab 的 `--python` / `--preamble` 从配置给出的内部包源安装固定版本的 molab。作业里没有 Tack。
3. **阶段文件位置**：流程规定的 inputs/、skillbank/、artifacts/、changelog/ 等直接放在 molab 项目目录下，与 experiments/、knowledges/ 并列。
4. **扩展 molab 知识类**：molab 新增知识类插件入口（entry point 组 `molab.knowledge_classes`，与已有的 CLI / server / UI 插件入口并列）；插件注册的类与内置类走同一套 frontmatter 字段校验与 `molab validate` 规则，类名不得与内置类重名。题目插件随附 Python 包 `molab-question`，注册：
   - `QuestionBrief`：Stage02 设计简报（字段取自 QuestionDesignBrief.json），来源绑定简报文件；
   - `QuestionReview`：题包审核与整题科学审核（审核种类、对象版本与摘要、结论 accept / rewrite / stop 或 publish / reconstruct / repair）；
   - `BlindVerdict`：Stage04 每轮结果与决策（轮次、得分、路由、绑定的题包摘要与配置摘要），必须锚定评分 run 的资产；
   - `ExperienceCard`：Stage06 经验卡（来源绑定字段照流程）；
   - `ReconstructionDesign`：Stage07 设计收据与新版本说明。
   阶段文件仍是流程规定的文件，知识文档链接它们，供 molab 浏览、检索与校验。

## 8. 实施顺序与要删除的东西

1. 删除：插件自建任务目录与 `taskforge_task / taskforge_package / taskforge_compute / taskforge_image / taskforge_inquiry / taskforge_review / taskforge_decide` 等不符合流程的工具；直接调用 molq 的代码；英文的自拟审核问题与提示。
2. 新建：molab 客户端接入（复用 `@tack/research` 的 molab 客户端）；按阶段实现 taskforge_intake、taskforge_research、taskforge_brief、taskforge_author、taskforge_blind、taskforge_experience、taskforge_reconstruct、taskforge_publish；解题与评分的 molab 工作流。
3. 每实现一个阶段即做 §6 的隔离对比，通过后再做下一阶段。
4. 端到端：LJ 快速题；之后 CREMP。
