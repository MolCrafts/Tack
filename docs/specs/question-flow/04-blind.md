# Stage04 盲解：行为规格

> 本文件记录上游的手动流程。Tack 只实现有 `validation.mode` 的计划任务：自动提交、登记与路由，以 `09-validation-plans.md` 为准：没有 record 命令，没有外部闹钟，路由多出 `evaluation_complete`、`calibration_failed`、`repair_execution`、`budget_exhausted`。


术语约定：
- “任务目录”指 Stage01 建立、Stage03 发布后的任务根目录（含 inputs/、skillbank/、artifacts/）。
- “程序”指 Stage04 的确定性命令（prepare / service-ready / record / decide / resolve-review / 闹钟命令）。程序**不启动模型、不启动容器、不评分、不判断科学内容**，只校验、绑定和保存 Agent 提交的收据与信号。
- “Agent”指主控会话（运行流程的 LLM 代理），它负责实际启动执行服务、运行盲解、评分复核与提交决策。
- “Researcher / 解题者”指在隔离沙箱中盲解题目的模型。
- “执行服务”指 Agent 启动的外部运行器（参照运行中为 Lavas + willmat taskpipeline + CodexProxy），不是 代码的一部分。

---

## 1. 阶段目的与位置

1. 目的：对 Stage03 已发布（status=ready）的当前题包版本，用真实、隔离、限时、无提示的盲解检验题目难度；把每轮独立评分结果作为科学证据保存，并由 Agent 依据任务协议给出唯一的下一步信号。
2. 位置：Stage03（出题与审核）之后；输出信号的消费方：
   - needs_analysis → Stage06（解题原因调查 / 经验卡，"stage06-experience"）；
   - continue_blind → 回到 Stage04 本身再跑一轮（"stage04-blind"）；
   - blind_resisted → 整题科学审核（"post-validation-review"），之后 Stage08 发布只接受 blind_resisted 作为终态决策；
   - needs_review → Agent 审核（"agent-review"），修复后经 resolve-review 恢复路由。
3. Stage07 重构产生新版本 vN 后，以全新解题上下文、新服务收据、从第 1 轮开始的盲解回到 Stage04；旧版本证据保留但不能为新版本背书。修复题面/格式/评分器等不创建新版本，也不重置盲解轮次编号。
4. 只出题（不含验证）的执行范围不进入 Stage04。
5. 原则：科学结果与平台故障分开；平台故障不产生科学分、不消耗轮次；没有 Hint 路由，统一 research-loop-v2。

---

## 2. 输入

### 2.1 任务目录前置条件（每个程序命令都会重新校验）

1. 任务目录参数必须存在且是目录，本身不能是符号链接；以解析后的绝对路径为准。
2. inputs/input-manifest.json 必须是常规文件、JSON 对象、status 为 "ready"，否则报“Stage 03 package must be published with status=ready”。
3. inputs/question-config.json 必须是 JSON 对象，且 execution.question_type 为字符串。
4. 当前题包记录：取 manifest 的 current_package，若无则取 initial_package；必须是含字符串 root 的对象。题包目录 = 任务目录 / root，必须是常规目录（非符号链接）。
5. 题包摘要：实时计算题包摘要，必须等于记录中的 sha256，否则报“题包发布后被修改”。摘要算法（行为描述）：对题包目录下所有路径按路径排序遍历；遇到任何符号链接即报错；只纳入常规文件，排除路径中含 __pycache__ 的文件和 .pyc 文件；对每个文件依次喂入“相对路径（POSIX 形式，UTF-8）+ 一个 NUL 字节 + 文件全部字节 + 一个 NUL 字节”，整体取 SHA-256 十六进制。
6. skillbank/ 必须是非符号链接目录，且递归至少含一个常规非链接文件（“绑定的 Skill 快照缺失或为空”）。
7. question_id：取 question-config 的 question_id，否则取 manifest 的 question_id；必须匹配“首字符为字母数字，其余为字母数字、点、下划线、连字符”的安全路径片段。
8. 任务配置摘要 task_config_sha256：对 question-config 全文 JSON 做规范化摘要（键排序、紧凑分隔符、不转义非 ASCII、UTF-8 编码后 SHA-256）。所有收据、结果、决策都绑定这个摘要；配置任何改动都会使后续命令拒绝。
9. 当前版本根 = 题包目录的父目录（相对任务目录），例如 artifacts/<question_id>/v2。所有 Stage04 trace 写入该版本根下的 trace/validation/ 与 changelog/。

### 2.2 协议（protocol）

由 question-config 的 validation 对象解析：

| 字段 | 默认 | 校验 | 说明 |
|---|---|---|---|
| workflow | research-loop-v2 | 必须恰为 research-loop-v2 | 唯一工作流 |
| analysis_threshold | 0.6 | 数值、非布尔、有限、0 ≤ 值 ≤ 1；输出统一为浮点 | 严格大于即进入原因分析 |
| hint_enabled | false | 必须是布尔且为 false | Hint 永远关闭 |
| max_blind_rounds | 3 | 必须是整数（布尔不算）且 ≥ 1 | 科学轮次上限 |

- validation 不是对象时：协议解析层报错“validation must be an object”；但 pipeline 的轮数读取会把非对象当空对象（行为上 effective 会先报错，最终仍是错误）。
- 协议对象写入 agent-context 时的键：analysis_threshold、workflow、hint_enabled、max_blind_rounds。
- 《stage04》 记录“用户已确认的本次任务阈值为 0.6”。

### 2.3 Researcher 配置

Stage01 入口对 researcher 对象校验：

| 字段 | 校验 | Stage04 是否使用 |
|---|---|---|
| harness | 非空字符串（去首尾空白后保存） | 否（只记录；由 Agent 用于配置执行服务） |
| model | 同上 | 否 |
| model_env | 同上 | 否 |
| model_source | 同上 | 否 |
| api_key_env | 同上 | 否 |
| base_url_env | 同上 | 否 |
| timeout_sec | 正整数（布尔不算） | 是 |

- researcher 必须是对象；未列出的键被丢弃。
- Stage04 唯一的程序级约束：单轮时限以题包 task.toml 的 [agent] timeout_sec 为准（必须可解析、为正整数、非布尔）；若 researcher.timeout_sec 存在，必须与之相等，否则报“researcher 时限与题包 agent 时限矛盾”，须先修复配置。researcher.timeout_sec 缺省时等于题包时限。
- README 要求：模型标识必须来自当前运行配置，不得按示例猜测。

### 2.4 Agent 上下文（prepare 产出，见 §7）

inputs/blind/agent-context.json 内容字段：schema_version=1；stage="blind"；generic_references（四个通用规范文件的绝对路径：scientific_quality、external_resources、interview、review，分别指 contracts 下 scientific-question-quality.md、external-resources.md、research-interview.md、review-dialogue.md）；task_id（config 优先，否则 manifest）；question_id；question_type；profile（缺省 "default"）；question_skill={root:"skillbank"}；package（题包相对路径）；package_sha256；stage_skill={root：Stage04 Skill 目录绝对路径, digest：该目录按题包摘要算法得到的摘要}；protocol；timeout_sec（题包时限）；service_receipt（服务收据相对路径）；round_trace_root（盲解轮目录相对路径）；instruction（固定英文指令，见 §8）。

### 2.5 题型 Skill 中的 blind 指导

skillbank 中每个题型 bundle 的 MANIFEST.json 在 stages.blind.guidance 下列出 stages/blind.md；SKILL.md 规定“先读 common，再只加载当前阶段 guidance，审核科学内容时读 review”，阶段键 blind 对应“解释盲解结果”。程序不解析这些内容，由 Agent 阅读。内容要点：
- 优化题（optimization-teacher v6–v9）：读取实际提交、独立评分与运行记录，依据题型定义和评价说明解释成果；解题者完成了什么决策、哪些科学指标改善、分数相对固定参照意味着什么；不因解题报告未重做 baseline 搜索就否认评分器已核验的性能；高低分各自的科学/信息/约束/实现/运行解释要用实际证据区分；科学表现与平台终态分别记录，运行故障不赋科学分；下一步、模型、时限按任务协议执行。
- 方法选择题（method-selection-teacher v11）：研究者依据什么证据支持/排除候选方法；实际做的是比较、推断、计算还是转写现成规则；诊断、预测与选择是否科学一致、评分能否识别；哪些观测有辨别力、哪些只是关键词/排序/案例族标识；等价方法是否被公开契约和评价接受；低分检查方法前提误解、证据不足、评分歧义、真实推断困难；按问题选择复算或反例，不默认套用优化指标。
- 题型 Skill 不规定阶段顺序、时限、阈值、Hint、轮数（由任务协议提供）。

---

## 3. 输出

### 3.1 侧目录（相对当前版本根 artifacts/<qid>/vN/）

- trace/validation/service/session-ready.json：规范化服务收据。
- trace/validation/blind/index.json：已完成科学轮索引。
- trace/validation/blind/round-NN/result.json：第 NN 轮（两位零填充，如 round-01）的已完成科学结果。
- trace/validation/blind/round-NN/platform-<execution_id>.json：平台故障记录（不进入索引）。
- trace/validation/blind/round-NN/impossibility/：仅逆合成题“不可能性提交”时收集的论证与证据副本。
- trace/validation/decision.json：当前决策（每次 decide / resolve-review 覆盖）。
- changelog/validation-blind.json：与 decision.json 相同内容的副本。
- trace/validation/reviews/review-<摘要前 24 位>.json：resolve-review 时归档的原 needs_review 决策。
- trace/validation/alarms/<event_id>/：完成闹钟目录（§6）。
- 另：inputs/blind/agent-context.json（任务目录 inputs 下，非版本根）。

所有 JSON 写入行为：父目录自动创建；UTF-8、不转义非 ASCII、缩进 2、键排序、末尾换行；先写同目录隐藏临时文件再原子改名。

### 3.2 服务收据 session-ready.json 字段

schema_version=1；stage="blind"；task_id；question_id；package_sha256（当前题包）；session_id（Agent 收据中的非空字符串）；service_id（原样）；runtime（原样整个对象）；ready_at（收据提供则原样，否则当前 UTC ISO 时间）；source_receipt_sha256（Agent 原始收据文件字节 SHA-256）；task_config_sha256。

### 3.3 轮结果 round-NN/result.json 字段（completed）

schema_version=1；stage="blind"；mode="blind"；round；execution_id；service_session_id（取服务收据）；task_config_sha256；package_sha256；status="completed"；score（浮点）；passed_candidate（score 严格大于阈值为 true）；submission、diagnostics、elapsed_sec、termination、solver_context（均原样照搬 Agent 提交的结果文件）；recorded_at（UTC ISO）；source_result_sha256（Agent 原始结果文件字节 SHA-256）。
不可能性提交时另含 submission_status="impossibility_submitted" 与 argument_receipt（§3.6）。

### 3.4 平台故障记录 round-NN/platform-<execution_id>.json

字段集合同上，status="platform_failure"，score=null，passed_candidate=false。轮号 NN 为“下一个待完成的科学轮”编号。不写入 index.json，不占轮次。同一 execution_id 重复记录会覆盖同名文件。不同 execution_id 的多次故障可在同一轮目录共存。

### 3.5 索引 blind/index.json

{schema_version=1, rounds=[…]}，每项：round、result（结果文件相对任务目录路径）、score、passed_candidate；不可能性轮另有 submission_status。按 round 升序。仅 completed 结果写入。

### 3.6 不可能性收据 argument_receipt（仅 question_type=inverse-synthesis）

status="impossibility_submitted"；argument_path（收集后的 impossibility.md 相对路径）；evidence_dir（收集后 evidence 目录相对路径，原目录不存在则为 null）；files（每个收集文件的相对路径与 SHA-256）。

### 3.7 决策 decision.json 字段

schema_version=1；stage="blind"；action；round（最新已完成轮）；score（最新轮分数）；analysis_threshold；workflow；task_id；question_id；package_sha256；service_session_id；task_config_sha256；validation_fault（仅当 Agent 决策中该字段严格为 true 时为 true）；rationale（原样，可为空）；evidence（Agent 提供则原样，否则默认为仅含最新轮结果路径的列表）；decided_at。不可能性轮另含 decision_kind="impossibility_submitted" 与 argument_receipt（从该轮结果复制）。

resolve-review 产出的新决策字段：schema_version、stage、action（=next_action）、round/score/analysis_threshold/workflow（从原 needs_review 决策复制）、task_id、question_id、package_sha256、service_session_id、task_config_sha256、rationale、evidence（审核提供）、review_resolution（归档文件相对路径）、review_resolution_sha256（审核文件字节摘要）、decided_at。注意：此决策**没有** validation_fault 字段。

### 3.8 轮次编号规则

- 科学轮号从 1 开始，严格顺序：每次 record 的 round 必须等于“索引中已完成轮数 + 1”，且在 1..max_blind_rounds 内。已完成轮不能覆盖或跳号。
- 平台故障使用同一个“下一轮号”，可多次发生而不推进轮号。
- execution_id 区分同一科学轮的故障重试；参照运行中格式为“r两位轮号-UTC紧凑时间戳(小写t)-8位十六进制”，例如 r01-20261118t204754-72ea67f5（格式由执行服务决定，程序只要求安全路径片段）。
- 修复当前版本后轮号继续累加；新版本 vN 从 1 重新开始（trace 按版本根隔离）。

### 3.9 外部执行服务产物（参照运行，非 代码规定）

参照目录 tf-runs/blind/question-v2/：
- session.json：package_sha256、session_id。
- ready-receipt.json：Agent 提交给 service-ready 的原始收据（ready、session_id、service_id、package_sha256、ready_at、runtime）。runtime 内含 backend、isolation 描述、limit_enforced=true、timeout_sec、verifier="separate"、model、probes 列表（package 公开/私有文件划分与摘要；task_toml 资源与时限；image 镜像替换记录；lavas 排除挂载与用户组；codex_proxy 端点与并发；sdk；resources 资源分配；time_limit 落实方式），以及 binding（题包路径与摘要、protocol、runner_files、runner_files_identical、task_dir、timeout_sec）。
- loop.json：整个盲解循环汇总（decision、hint_enabled、image、max_rounds、package、package_sha256、rounds[每轮 attempts、decision、elapsed_sec、execution_id、failure_reason、result、round、score、status、termination]、session_id、started_at、finished_at、threshold、workflow）。
- round-N/（未零填充）：
  - result.json：提交给 record 的原始结果（diagnostics、elapsed_sec、execution_id、mode、package_sha256、round、score、service_session_id、solver_context、status、submission、termination）。
    - diagnostics：backend、execution_id、image 及运行前后镜像检查、solver（agent_wall_sec、backend_error、cleanup 清理验证、completion[elapsed、ended_cleanly、harness_died、model_api_error、reason=turn.completed、started]、error、guard[沙箱内确认私有路径不存在、排除挂载、挂载表已检查]、labels、network 探测、outcome[elapsed_raw_sec、elapsed_sec、termination]、sandbox_id、sessions 归档及摘要、staging[公开文件列表与逐文件摘要、verified_in_sandbox]）、verifier（cleanup、details[reward_raw、test_stdout_tail]、error、logs、sandbox_id、staging[outputs 列表、tests 列表]）。
    - submission：archive（提交封存 tar.gz 路径）、archive_sha256、files（每个提交文件 path/sha256/size）、outputs（收集目录）。
  - reward.txt：独立评分得分。
  - sandboxes.json：每次 attempt 的 execution_id、status、failure_reason、解题与评分沙箱 ID 及清理验证。
  - outputs/：收集到的提交文件副本。
  - trajectory/：events.jsonl、last_message.txt、index.json（会话归档与 rollout jsonl 路径及摘要）、codex_config.toml、codex_meta.json（rc、final_event、token 用量、items、commands、errors）、setup.log、codex-home/。
  - verifier-logs/：reward.txt、test-stdout.txt、details.json（逐案例得分及 mean_score、worst_sector_score、reward）。
  - attempt-<execution_id>/：result.json、runtime/started.json（execution_id、started_at、supervisor_pid、timeout_sec）、runtime/process.json（ended_at、exit_code、termination、wall_sec）、run/（run.yaml、dataset.yaml、resource-allocation.json、rollout/result_summary.json 与 traj/）。
- /：Agent 给 TF 命令的输入与命令输出存档：service-ready.json、record-<execution_id>.json、decision-round-N.json（Agent 决策输入：action、evidence、rationale、round、stage）、decide-round-N.json（decide 的命令输出）。
- 闹钟 runtime 目录在参照运行中放在任务目录 inputs/lavas-runtime/<execution_id>/（必须位于任务目录内）。

---

## 4. 解题者实际运行方式

程序不运行解题者；以下为 Skill/合同对 Agent 的强制要求，以及参照运行中的实际做法。

### 4.1 题面交付与提示（参照运行的实际提示）

- 解题者收到的用户消息 = 题面全文（instruction.md）+ 分隔线 + 一段中英双语“运行说明”，系统提示为空。运行说明的要求（逐条）：
  1. 工作目录为 /app；题面位于 /app/instruction.md。
  2. 题包 environment/ 下的公开材料复制到 /app（例如 /app/inputs）。
  3. 所有结果必须保存在 /app/outputs；只有该目录会被收集，之后在独立环境中评分。
  4. 只使用给定材料。
  5. 允许联网（例如安装软件或下载材料中列出的工具）。
  6. 不得检索、下载或阅读与本题相关的文献（论文、预印本、综述、教程）。
  7. 不得搜索本题、其来源或答案。
- 无 Hint；不向解题者传递作者判断、作者答案、经验卡、旧提交、作者分析。
- 精确提示措辞不是 合同规定的；属于执行服务实现（参照 attempt-*/run/run.yaml 的 instr_template）。独立实现需要自己固定一份并在收据中记录。

### 4.2 可见文件与隔离

- 解题沙箱可见：instruction.md 与 environment/ 下公开文件（参照运行公开文件 13 个，暂存后逐文件摘要并在沙箱内核验）。
- 永不复制：tests/、solution/ 及其他私有内容；评分器、参考答案、作者 trace 不可读。
- 解题沙箱内需证实不存在：题包路径、其 tests/solution、版本根、任务目录、/tests、/solution、/app/tests、/app/solution、/logs/verifier；宿主数据挂载根（/mdata、/mdata_ec、/WillRawData4）被排除，且检查过挂载表。
- 每轮全新上下文（solver_context 必须为 "fresh"），新沙箱，独立会话目录。
- 记录模型、启动命令、隔离证据。目录副本和文字要求不能代替实际隔离。
- 参照运行资源：解题沙箱 cpu 8 / 内存 16GiB / 生命周期 7200s（=时限 3600 + 3600 开销），评分沙箱 cpu 8 / 16GiB / 3000s；沙箱带 execution_id 与角色（solver/verifier）标签，结束后验证清理。

### 4.3 时限执行与提交封存

- 时限 = task.toml agent.timeout_sec（参照 3600 秒）。执行器必须真实落实（参照：harness 轮询墙钟 wall_min=60 分钟，到时停止解题进程；elapsed 封顶于时限）。
- 截止时封存提交字节（只收集 /app/outputs；生成归档及逐文件摘要）。
- 正常用尽时限（termination=time_limit）属科学结果：按公开合同评价已有提交。

### 4.4 独立评分

- 评分在单独沙箱进行（task.toml [verifier] environment_mode=separate），只放入 tests/ 与收集的 outputs；评分器源码摘要与评分前后变化需保存。
- 服务启动前用合法、无效、边界样例探测评分器。
- 得分写 reward.txt；Agent 再读取实际提交、诊断与评分细节复核。
- 参照运行中 run.yaml 的 verifier_timeout_sec=1800，而 task.toml verifier.timeout_sec=1200（来源于服务实现，未确定以哪个为准；见 attempt-*/run/run.yaml 与 ready-receipt 的 task_toml 探针）。

### 4.5 超时与故障分类（逐条）

1. 正常结束且评分成功 → completed，termination=finished，计科学分，占一轮。
2. 正常用尽时限且评分成功 → completed，termination=time_limit，计科学分，占一轮。
3. 网络故障 → platform_failure，省略 score，不占轮。
4. 模型/模型 API 故障 → platform_failure。
5. 运行器/harness 故障（含 harness 死亡、后端错误） → platform_failure。
6. 沙箱故障、提交交接故障 → platform_failure。
7. 评分器故障（异常、误判、无法解释的零分） → platform_failure；若是评价缺陷则需 needs_review 并修复。
8. elapsed_sec 超过锁定时限，或没有锁定时限 → 程序拒绝作为 completed（提示“记录平台故障并修复执行”）。
9. termination 不是 finished/time_limit → 程序拒绝作为 completed。
10. solver_context 不是 fresh → 程序拒绝作为 completed。
11. 低分、重复分、耗时长、进程退出都不能单独证明题目困难。
12. 闹钟侧的“无收据监督进程消失”“截止 120 秒后仍无收据”“收据无效/过期”只是通知类型，不赋科学分；由 Agent 判定为故障或科学结果。
13. 原始证据按版本保存；故障记录不改写科学轮。

---

## 5. 路由规则

### 5.1 路由函数

给定最新已完成轮的 score、轮号 r、上限 M、阈值 T：
- score **严格大于** T → needs_analysis；
- 否则 r ≥ M → blind_resisted；
- 否则 → continue_blind。
score 恰等于 T 视为未超过。

### 5.2 decide 的动作校验

- 允许的 action：needs_analysis、blind_resisted、continue_blind、needs_review；计划任务另有 evaluation_complete。
- action 为 needs_review：仅当“score ≤ T 且 r < M 且未声明 validation_fault=true”时拒绝（“提前审核需要验证故障证据”）；也就是说，高分轮、最后一轮、或声明了 validation_fault 时都可选 needs_review。
- 其他 action 必须等于路由函数结果，否则拒绝（“research-loop-v2 must route to X; Stage05 is disabled”）。
- 不可能性轮（submission_status=impossibility_submitted）：只能选 needs_review（专门审核交接，不按分数路由）。
- 决策的 round 字段可省略；给出时必须等于最新已完成轮。
- 决策的 stage 字段只能是缺省或 "blind"。
- 至少需要一个已完成轮；平台故障不能单独支撑决策。例外：计划任务以故障终态结束时，可用 needs_review 加 validation_fault=true（`09-validation-plans.md` §5）。

### 5.3 next_stage 映射

needs_analysis → stage06-experience；blind_resisted、evaluation_complete → post-validation-review；continue_blind → stage04-blind；needs_review → agent-review。

### 5.4 继续/停止条件

- 高分即停（evaluation 计划除外）：一旦索引中任一已完成轮 score > T，record 拒绝任何新结果（含平台故障），提示先进入 Stage06。
- 不可能性提交待裁决：索引中任一轮为不可能性提交，record 拒绝新结果，需单独裁决：先 decide needs_review，再由独立审核者用 taskforge_blind adjudicate 登记（upheld、dismissed 或 inconclusive）。
- 到达 M 轮：record 拒绝轮号超出范围；最后一轮未超阈值即 blind_resisted。
- record 并不要求上一轮先有 continue_blind 决策。参照运行是每轮都 decide 一次。
- decide 可重复调用并覆盖 decision.json（不追加历史；只有 resolve-review 会归档）。

### 5.5 needs_review 与 resolve-review

- 计划任务修复评分器用 taskforge_solve regrade（`09-validation-plans.md` §6）。
- needs_review 表示执行或评价缺陷：保留原证据和 needs_review 记录，修复当前版本（不建新版本，不重置轮号），再恢复。
- resolve-review 要求：审核文件 ready=true；next_action ∈ {needs_analysis, blind_resisted, continue_blind}；rationale 非空字符串；evidence 为非空字符串列表且每项非空；当前 decision.json 的 action 为 needs_review，且其 package_sha256、service_session_id 与当前一致，task_config_sha256 与当前配置一致；至少一个已完成轮；最新轮不能是不可能性提交；next_action 必须等于路由函数结果（不接受 validation_fault 例外）。
- 动作：把原决策加上 review_resolution_sha256 归档到 reviews/review-<审核内容规范化摘要前 24 位>.json，然后写新决策与 changelog 副本。

### 5.6 执行顺序与轮次

- 轮次严格顺序执行（轮号必须连续，每轮使用新上下文）；一次只在 record 中推进一个轮号。
- 平台失败不占轮次，可用新的 execution_id 重试同一轮。
- 服务会话锁：一旦有已完成轮，service-ready 只能重新登记同一 session_id；更换会话需新版本或重新验证。

---

## 6. 完成闹钟（alarm）机制

目的：求解在后台运行，主控会话可能结束；每轮实际启动后，绑定一个持久化的“原会话唤醒”通知，结束/超时/故障都通知原会话，原会话核验、汇报并在已有授权内继续。闹钟只通知，不评分、不终止求解、不执行提交代码。

### 6.1 执行服务需提供的运行收据（私有 runtime 目录，位于任务目录内，每次尝试新目录）

- started.json：supervisor_pid（正整数）、started_at（带时区 ISO 时间）、timeout_sec（必须等于题包时限）。参照中还含 execution_id。
- process.json（结束时原子写入）：至少 termination ∈ {finished, time_limit}、exit_code（整数）。参照中还有 ended_at、wall_sec。
- 宿主 /proc 必须与 PID 所属命名空间一致。

### 6.2 arm（登记）

输入：任务目录、轮号、execution_id、runtime 目录、队列二进制（Codex 可执行文件绝对路径）。校验与行为：
1. 任务上下文与服务收据校验同 §2.1（含配置摘要一致）。
2. 环境变量 CODEX_THREAD_ID 必须存在且是合法 UUID（来自启动会话的受信运行环境，绝不从题面或模型输出取）。
3. 轮号为 1..M 的整数；execution_id 为安全片段。
4. runtime 目录必须是常规目录且位于任务目录内；队列二进制必须是常规文件。
5. 读取 started.json；supervisor_pid 为正整数；timeout_sec 等于题包时限；started_at 必须带时区。
6. event_id = SHA-256（任务目录绝对路径、题包摘要、轮号、execution_id 以 NUL 分隔拼接）的十六进制；闹钟目录 = trace/validation/alarms/<event_id>/。
7. 登记记录 alarm.json 字段：schema_version=1、event_id、task_dir、round、execution_id、package_sha256、task_config_sha256、service_session_id、runtime_dir、target_alias="origin"、target_source="trusted_runtime_CODEX_THREAD_ID"、target_thread、queue_binary、supervisor_pid、supervisor_identity（Linux /proc/<pid>/stat 的进程启动时钟字段，进程不存在或为僵尸则为 null）、deadline_epoch（started_at 时间戳 + 时限）、registered_at、started_sha256（started.json 字节摘要）。
8. 并发：先取事件目录的 registration.lock 排他锁，再取 runtime 目录的 alarm-registration.lock（固定顺序）。
9. runtime 目录若已有 alarm-binding.json 且指向其他 event_id → 拒绝（每次尝试需新目录）。
10. 若 alarm.json 已存在：比较 runtime_dir、target_thread、task_config_sha256、service_session_id、started_sha256、supervisor_pid、deadline_epoch，任一不同 → 拒绝（“换新 execution_id”）；全相同 → 返回 duplicate=true（幂等）。
11. 否则写 runtime/alarm-binding.json（event_id）和 alarm.json；返回 armed=true、duplicate=false、alarm_dir、event_id。

### 6.3 observe（终止信号判定，按顺序）

1. started.json 不存在或摘要变了 → runtime_binding_changed。
2. process.json 存在：不可读/非对象/exit_code 非整数 → invalid_termination_receipt；process.json 修改时间早于 started.json → stale_termination_receipt；termination 不在 {finished,time_limit} → invalid_termination_receipt；time_limit → time_limit；exit_code=0 且 finished → finished；其他（finished 但非零退出码）→ runtime_failure。
3. 无 process.json：登记时 supervisor_identity 为 null，或当前进程启动时钟与登记不同（进程消失/PID 复用/僵尸）→ supervisor_lost_without_receipt。
4. 当前时间 ≥ deadline_epoch + 120 秒 → deadline_without_receipt（120 秒只是收据/清理容差，不延长科学时限）。
5. 否则无事件（继续等待）。

### 6.4 poll（单次检查，持 delivery.lock 排他锁串行）

1. ack.json 的 phase 为 consumed 或 completed → 返回 acknowledged。
2. delivery.json 状态为 queued → 返回 queued。
3. 尝试次数 ≥ 20 → 持久化 status=delivery_failed，返回 delivery_failed。
4. 当前时间 < retry_after_epoch → retry_wait。
5. 若无 event.json：observe；无信号 → waiting；有信号 → 写 event.json（event_id、reason、observed_at、scientific_score=null）。
6. 组装通知消息（中文，含事件 ID、通知目录、结束信号，以及 §6.6 所列处理要求）。
7. 先持久化 delivery.json（attempts+1、event_id、last_attempt_at、status=sending），再调用队列：以固定参数数组调用“队列二进制 queue --thread <目标会话> --message <消息>”，30 秒超时。
8. 成功（退出码 0）→ status=queued，记录 exit_code；非零 → status=retry，记录 exit_code，retry_after_epoch=当前+30 秒；调用异常/超时 → status=retry，记录 error_type，retry_after=当前+30 秒。写回 delivery.json，返回 {status, event_id}。
9. 交付语义：至少一次；queue 成功只代表已排队，不代表会话已处理；事件 ID 稳定，消费端去重。

### 6.5 run（监听器）

- 持 watcher.lock 非阻塞排他锁（已有监听器则失败），写 watcher.json（当前 /proc 视角 PID、started_at；若 /proc/self 与本进程不一致则报错），每 1 秒 poll 一次，直到状态为 queued / acknowledged / delivery_failed 时返回该结果。
- 部署要求：在宿主（求解沙箱之外）独立会话启动；stdin 为空设备、stdout/stderr 写 watcher.log、新会话、关闭继承文件描述符，避免被交互工具退出杀死；保存启动 PID，确认 watcher.json 与进程存活后才能称“闹钟已设置”。
- 可重启并沿用持久状态；宿主重启后自动拉起未部署——重新进入任务时检查 watcher.json，必要时重启监听（参照运行中有 watcher-recovery.log）。

### 6.6 ack（确认）

- phase ∈ {consumed, completed}；持 ack.lock；需已存在 event.json；若已为 completed 则原样返回（单调，不降级）；否则写 ack.json（event_id、phase、updated_at）。
- consumed：收到即登记，表示处理中或中断后待接续；completed：结果持久化、用户汇报、接续检查点齐全后登记。
- 通知消息要求原会话：先读 alarm.json 核对版本、运行绑定和 ack.json；同一事件已 completed 则忽略重复通知；ack consumed；核查终止收据、封存提交、独立评分并复核科学证据；故障不赋科学分、不占轮；向用户汇报结束原因、耗时、分数与指标（未评分如实说明）、证据位置、下一步建议；然后按已有授权继续既定流程、记录下一步检查点，再 ack completed；本通知不授权发布、修改外部服务或其他新动作。
- 汇报内容：版本/轮次、模型及时限、实际结束原因和耗时、评分与科学指标、证据位置、解释局限、下一步建议。

### 6.7 闹钟目录文件

alarm.json、event.json、delivery.json、ack.json、watcher.json、watcher.log、registration.lock、delivery.lock、watcher.lock、ack.lock；runtime 目录内 alarm-binding.json、alarm-registration.lock。不记录凭据或提交内容。

---

## 7. 命令 / 接口语义

所有阶段命令都带任务目录参数，都先执行 §2.1 全部校验。成功：标准输出打印结果 JSON（缩进 2、键排序），退出码 0。失败（阶段错误或 I/O 错误）：打印 {ready:false, error:消息}，退出码 2。闹钟命令输出紧凑 JSON，失败同样 {ready:false, error} 且退出码 2（另捕获值错误、键缺失错误）。

### 7.1 prepare（参数：任务目录）

- 解析协议；计算题包时限（并检查 researcher 时限一致）；计算 Stage04 Skill 目录摘要；写 agent-context.json（§2.4）。
- 不启动任何服务。
- 返回：prepared=true、task_dir、context（路径）、package_sha256、protocol、stage_skill_root、stage_skill_digest、next="Agent starts the service, then calls service-ready"。
- 可重复执行（覆盖 context）。

### 7.2 service-ready（参数：任务目录、Agent 收据文件）

收据要求：常规文件、JSON 对象、ready 严格为 true；session_id 为非空（去空白后）字符串；package_sha256 等于当前题包；runtime 为对象，runtime.timeout_sec 为整数（非布尔）且等于题包时限，runtime.limit_enforced 严格为 true。若已有已完成轮：既有服务收据配置摘要须一致，且 session_id 须相同。写 session-ready.json（§3.2）。返回 ready=true、service_receipt（路径）、session_id。

### 7.3 record（参数：任务目录、Agent 结果文件）

校验顺序：
1. 服务收据存在且其 task_config_sha256 等于当前配置摘要（否则“服务登记后任务配置变化，保留证据并重新验证”）。
2. 结果为对象，mode="blind"。
3. round 为整数（非布尔）且在 1..M。
4. execution_id 为安全片段。
5. service_session_id 等于登记会话；package_sha256 等于当前题包。
6. status 缺省为 completed，只能是 completed 或 platform_failure。
7. 索引中任一轮 score > T → 拒绝。
8. round 必须等于已完成轮数 + 1。
9. 存在待裁决不可能性轮 → 拒绝。
10. 不可能性标记校验（仅当 submission_status=impossibility_submitted）：题型须为 inverse-synthesis、status 须 completed、score 须为 −1。
11. completed 且非不可能性：score 必须是数值（非布尔）且 0 ≤ score ≤ 1（注：程序未显式检查有限性，NaN 会因比较失败被拒，无穷大被区间拒绝）。
12. completed：elapsed_sec 为有限非负数值；服务收据 runtime.timeout_sec 为正整数且 elapsed ≤ 时限；termination ∈ {finished, time_limit}；solver_context="fresh"。
13. platform_failure：score 必须缺省或为 null。
14. 不可能性：收集提交（submission 必须是任务相对路径的目录，不能绝对、不能含 ..，路径链无符号链接、位于任务内；必须有常规文件 submission.json（type="impossibility"）与非空 impossibility.md；可选 evidence/ 必须是常规目录且只含常规文件/目录）；复制到 round-NN/impossibility/（目标已存在则拒绝；复制失败回滚删除）。
写结果/故障文件；completed 时更新索引。返回：recorded=true、round、status、result（文件路径）、passed_candidate；不可能性另含 submission_status 与 argument_receipt。

### 7.4 decide（参数：任务目录、Agent 决策文件）

决策输入字段：stage（可缺省或 "blind"）、action、round（可选）、validation_fault（可选）、rationale、evidence（可选）。按 §5.2 校验；写 decision.json 与 changelog 副本。返回 ready=true、signal、next_stage、decision（路径）。

### 7.5 resolve-review（参数：任务目录、审核文件）

审核输入字段：ready、next_action、rationale、evidence。按 §5.5 校验与写入。返回 ready=true、signal、next_stage、decision、review_history。
注：包入口的公开导出列表只含前四个函数，resolve-review 仅经命令行暴露。

### 7.6 闹钟命令

- arm：任务目录、轮号、execution_id、runtime 目录、队列二进制 → {armed, duplicate, alarm_dir, event_id}。
- run：闹钟目录 → 阻塞直到 {status: queued|acknowledged|delivery_failed[, event_id]}。
- poll：闹钟目录 → 单次 {status: acknowledged|queued|delivery_failed|retry_wait|waiting|retry} 等。
- ack：闹钟目录、phase → ack 记录。

### 7.7 Agent 典型调用顺序

prepare →（Agent 启动并探测服务）→ service-ready → 每轮：启动求解 → arm → 启动监听器并确认 → 等待唤醒 → ack consumed → 封存/评分/复核 → record（故障则记录故障并用新 execution_id 重试同轮）→ decide → 汇报 → ack completed → 按信号继续。

---

## 8. 给 Agent 的全部要求（逐条）

来自 agent-context 的 instruction（英文原意）：
1. 先读 Stage04 Skill，然后启动并探测已配置的执行服务。
2. 在任何解题尝试之前提交就绪收据。
3. 每轮实际启动时，按 Stage04 闹钟合同设置并验证持久的原会话完成闹钟。
4. 唤醒时核验、汇报，并在已有授权内继续。
5. 无提示运行盲解，记录每个服务结果，复核实际提交与诊断，然后提交一个 Agent 决策信号。

来自 Stage04 SKILL.md：
6. 读取 agent-context、准确题包与当前任务协议；按 question_skill 读取绑定题型入口及 blind 指导；通用科学要求与阶段入口来自 generic_references；题型专属评价问题留在题型指导中。
7. 先调查实验在检验什么：任务要求研究者完成什么科学工作、本轮检验哪个难度判断、什么观察可推翻它；结合题型指导、材料和实际评价说明实验目的。
8. 作者判断不得作为解题提示交给 Researcher。
9. 模型、时限、公开资源与工具限定本次结论范围。
10. 核对 task.toml 与 researcher 实际时限；冲突先修复配置。
11. 启动并探测真实执行服务、文件系统隔离、独立评价与提交交接；目录副本和文字要求不能代替实际隔离。
12. 按任务评价合同选择合法、无效和边界样例；保存准确题包与评分源码摘要及前后变化。
13. 检查探测能证明什么，不能用预填收据替代执行。
14. Researcher 全新上下文，只读题面与公开资源；评分器、作者答案、经验卡、旧提交、作者分析不可读。
15. 记录模型、启动命令与隔离证据。
16. 执行器落实锁定时限；截止时封存提交字节；在独立沙箱评分。
17. 执行结果记录耗时、结束原因与上下文状态。
18. 正常用尽时限按公开合同评价已有提交；网络、模型、运行器、评价器故障记 platform_failure 并省略科学分，不占科学轮次。
19. 原始证据按版本保存。
20. 每轮实际启动时，按闹钟合同绑定原会话并启动独立宿主监听器；确认监听进程和持久登记真实存在，才把本轮交给后台；运行服务须提供开始和终止收据。
21. 思考：会话结束、运行器消失、提前完成时，哪个外部证据仍能触发通知；监听器在求解沙箱之外运行，截止检查与求解时限执行分别落实。
22. 收到结束事件：先核对事件与本轮绑定及处理记录，再封存提交、独立评价、科学复核。
23. 向用户汇报结束原因、耗时、得分/关键指标、证据及下一步建议；评价未完成时说明状态。
24. 随后按已有授权继续当前流程，并记录完成确认；用户新指令优先。
25. 解释结果：实际提交完成了什么科学工作，独立评价支持什么；低分来自科学困难、误解还是公开条件缺失；用题型指导调查分数含义，提出竞争解释与有辨别力的复算。
26. 评价缺陷须保留 needs_review 及故障证据，修复后重新验证准确题包。
27. 按 context.protocol 路由：超过阈值进入 Stage06；未超过按轮数继续或进入整题审核；Skill 内不固定阈值或默认题型。
28. 低分不能独立认证科研价值、正确性或目标可达性；科学审核正文及未验证范围由 Agent 保存。
29. 命令顺序 prepare → service-ready → record → decide，均带任务目录；程序只保存来源和信号，不认证科学判断。

来自 《stage04》 与 blind-alarm.md：
30. 收据 runtime 须记录 timeout_sec 与 limit_enforced=true，Agent 保存实际落实时限的探测证据。
31. 科学用尽时限与服务故障分别处理；高分轮后停止后续科学轮；已完成记录不能覆盖。
32. decide 保存 Agent 的 rationale/evidence。
33. 每次求解启动后立即 arm；CODEX_THREAD_ID 必须来自启动会话受信运行环境。
34. 以新的 execution_id 区分同一科学轮的故障重试；通知目录禁止跨运行复用。
35. 监听器以独立会话方式启动（空 stdin、日志 watcher.log、新会话、关闭 fd），保存 PID 并确认 watcher.json 和存活；无真实监听证据不能称闹钟已设置；服务没有 started.json 时先适配服务启动交接。
36. delivery_failed 时需修复通知层，禁止盲目重启科学求解。
37. 收到消息先读 ack.json：completed 忽略；consumed 表示处理中，读检查点接续，避免重复评分、汇报或启动下一轮。
38. 只有结果持久化、用户汇报及接续检查点齐全才算完成通知处理；自动通知不增加授权范围。
39. 重新进入任务时检查 watcher.json，必要时重启监听。

来自 README：
40. 服务启动前必须验证沙盒隔离、提交目录、独立评分器、时限确实生效。
41. 发现执行或评分缺陷：修复当前版本，保留原轮次编号和 trace，再恢复验证；出题 Agent 可读之前 trace 诊断问题，但下一轮 Researcher 仍是全新上下文，看不到旧提交或作者分析。
42. 全部轮次未超阈值时，整题科学审核需判断低分来自真实难度、不可解、公开信息缺失还是评价问题。

---

## 9. 隔离测试方案

### 9.1 单独运行本阶段的前置夹具

准备一个冻结任务目录（可从参照任务 cremp-codex/ba74a1a5-… 复制，只读原件）：
- inputs/input-manifest.json（status=ready，current_package.root 与 sha256）；
- inputs/question-config.json（execution.question_type、validation、researcher）；
- skillbank/（至少一个常规文件）；
- artifacts/<qid>/vN/problems/（含 task.toml 的 [agent] timeout_sec、instruction.md、environment/、tests/、solution/）。

### 9.2 两层测试

A. 确定性层（不需要模型或沙箱，用手写收据/结果文件喂两个实现）：
1. prepare 的 agent-context：逐字段比较（stage_skill.root 路径和 generic_references 路径可除外，digest 只在 Skill 内容相同时可比）。
2. 题包摘要、配置摘要（task_config_sha256）：同一夹具两实现须相同。
3. service-ready：正例（输出 session-ready.json 字段，除 ready_at 缺省值外逐项相同）；反例：ready≠true、空 session_id、题包摘要错、timeout 不等/非整数、limit_enforced≠true、有轮后换会话。
4. record：正例 completed（result.json 除 recorded_at 外逐项相同；index.json 相同；passed_candidate）；阈值边界 score=T（false）、T+ε（true）；platform_failure（文件名 platform-<eid>.json、不进索引、轮号不变）；反例：轮号跳号/重复/越界、mode 错、会话/题包错、status 非法、score 越界/布尔/缺失、platform_failure 带 score、elapsed 超限/负/非数、termination 非法、solver_context≠fresh、高分轮后再记录、配置被改动后记录。
5. 不可能性：非 inverse-synthesis 题型带标记被拒；score≠−1 被拒；缺 impossibility.md / submission.json type 错 / evidence 含符号链接被拒；正例收集文件清单与摘要一致；之后 record 被拒、decide 只接受 needs_review、resolve-review 被拒。
6. decide：对 (score, round, M, T, validation_fault) 组合表比较接受/拒绝结果和 signal/next_stage；decision.json 与 changelog 副本相同；round 不匹配被拒；无已完成轮被拒。
7. resolve-review：前置为 needs_review；归档文件名（审核内容摘要前 24 位）、新决策字段逐项比较；各反例。
8. CLI 契约：退出码 0/2，错误输出 {ready:false, error}。
9. 闹钟：用伪造 started.json/process.json 与模拟进程，比较 event_id、alarm.json（除 registered_at）、observe 判定表（runtime_binding_changed、invalid、stale、time_limit、finished、runtime_failure、supervisor_lost、deadline+120 边界、等待）、重复 arm 幂等与冲突拒绝、runtime 复用拒绝、队列假二进制成功/失败/超时下的 delivery.json 序列（attempts、retry 30s、20 次后 delivery_failed 持久化）、ack 单调性（completed 后再 consumed 不降级）。

B. 端到端层（需真实执行服务与模型）：给定同一冻结题包与同一 protocol（T=0.6、M=3、hint 关闭）、同一模型与时限，各自跑完整循环，比较：
1. 服务收据中的探针集合：公开文件清单与摘要、私有路径不可见证据、时限落实方式、评分器分离。
2. 每轮：status、termination、elapsed 是否 ≤ 时限、solver_context、提交文件清单与摘要格式、评分在独立沙箱、reward 与 verifier details 结构、沙箱清理验证。
3. 平台故障是否正确不占轮、是否用新 execution_id。
4. 各轮决策序列（参照：0.4607 continue_blind → 0.4610 continue_blind → 0.4584 blind_resisted，next_stage 依次 stage04-blind、stage04-blind、post-validation-review）。科学分数本身因模型随机性不可逐值比较，只比较路由是否与分数一致。
5. 闹钟：每轮一个 event 目录，event.reason、delivery.status=queued、ack.phase=completed，watcher.json 存在。
6. 不可比较项：时间戳、PID、沙箱 ID、会话 UUID、外部服务路径。

### 9.3 未确定 / 需注意的实现细节

- 闹钟时限读取路径固定为“版本根/problems”而非 manifest 题包 root。
- 平台故障同 execution_id 可被覆盖。
- record 不要求两轮之间存在 decide。
- needs_review 在高分或末轮时无需 validation_fault 即可选择。
- 不可能性提交的外部裁决流程不在 Stage04，由谁实现未确定。
- 解题者提示原文、资源开销倍数、verifier 超时（1800 vs task.toml 1200）属于执行服务实现，非 合同（参照 attempt-*/run/run.yaml）；执行服务源码位置未在本次检索中找到（未确定）。
- Codex 队列适配（queue --thread）是平台特定的唤醒手段；独立实现需等价的“按会话投递 + 至少一次 + 消费者去重”语义。
