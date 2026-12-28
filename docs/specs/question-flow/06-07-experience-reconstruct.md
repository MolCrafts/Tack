# Stage06 解题原因调查 / Stage07 科学重构 —— 行为规格

> 计划任务的 Stage07 另核对运行合同与 `max_versions`；没有已评分轮次的故障终态也可进入 Stage06，见 `09-validation-plans.md` §5。

参考系统：/mdata/lijichen/（只读）。本文只描述行为，不含代码。
路径均相对于"任务目录"（下称 TASK），除非另注。行号为大致位置。

覆盖来源：
- taskforge_experience/
- taskforge_reconstruct/
- 共享依赖（行为必须一并复现）：实现（basis/register/require_accepted）、实现（question/answer/followup/close）、实现（摘要、路径、锁）、实现（阈值政策）、实现（resource.json 结构检查）、实现（实时研究过程 prepare/require/archive）
- 《stage06》、stage07.md、interview-renewal.md、type-skill-format-v1.md、live-inquiry.md、research-interview.md
- README.md「核心原则」「完整流程」「Stage06」「Stage07」「题目版本与修复边界」
- skillbank：optimization-teacher/v9、method-selection-teacher/v11 的 stages/experience.md、stages/reconstruction.md、questions/experience.json、questions/reconstruction.json（v6–v8 也有同名文件；inverse-synthesis-teacher/v1、v2 没有 experience/reconstruction 文件）

---

## 1. 各阶段目的与位置

### 1.1 在 research-loop-v2 中的位置

Stage01 → Stage02 → Stage03 →（出题并验证）Stage04 隔离限时盲解 →
- 有效科学得分严格大于任务 analysis_threshold（默认 0.6）：Stage04 决策 needs_analysis，next_stage = stage06-experience；
- Stage06 完成后信号 experience_ready，next_stage = stage07-reconstruction；
- Stage07 完成后信号 difficulty_ready，next_stage = stage04-blind，新版本 vN+1 从第一轮全新上下文盲解开始；
- 再次严格高于阈值时，对新版本重新进入 Stage06。

此外，Stage04 中 action=needs_review 且 validation_fault=true 的决策（记录在案的执行/评价缺陷）也被 Stage06 接受为来源，路由标记为 validation_fault。

没有 Hint 路由（hint_enabled 必须为 false），旧编号的 Stage05 Hint、旧"06 difficulty / 07 experience"入口已退役。

### 1.2 Stage06 目的

调查盲解为什么得到高分：Researcher 实际完成了什么、利用了什么、高分是否来自预期科学推理，或来自设计/评价缺口。形成"来源绑定"的经验卡。**只分析原因，不修改题包。** 程序只核对来源绑定、记录与交接，不判断分析是否正确或透彻，不解析科学关键词。

### 1.3 Stage07 目的

依据同一来源的经验卡，重新论证研究背景、研究价值、已有方法、真实卡点、任务目标、评价意义与难度，产出完整新题包，审核后登记为下一版本 vN+1 并切换"当前题包"。新版本必须改变 Researcher 实际要完成的科学工作。程序只核对来源、问答（可选）、包结构和字节变化，**不把字节变化认证为科学加难**。

### 1.4 修题与新版本的边界

在当前 vN 直接修复（不走 Stage07、不建新版本、盲解轮次继续计数）：题包格式/路径/权限/运行配置错误；题面遗漏必需公开契约；参考解与题面不一致；verifier 异常、误判或无法解释零分；沙盒、网络、模型服务或提交交接故障。

只有 Stage07 完成整题科学重构、改变研究任务、方法比较、科学判断或评价对象时，才创建新 vN。版本号只表达科学设计版本，不细分快照或修复子版本。

---

## 2. 输入

### 2.1 共同前置：任务目录要求（Stage06 的"来源加载"，Stage07 复用）

来源加载按顺序检查，任一失败即拒绝：

1. TASK 存在、是目录、不是符号链接；随后解析为绝对路径。
2. 读取 inputs/input-manifest.json，必须是对象且 status = "ready"。
3. 读取 inputs/question-config.json，必须是对象，含对象 execution，且 execution.question_type 为字符串。
4. question_id 取 config.question_id，缺省取 manifest.question_id；必须匹配"首字符字母数字，其后字母数字或 . _ -"。
5. 选定题包记录：
   - 未指定 revision：取 manifest.current_package，缺省取 manifest.initial_package；必须为对象。
   - 指定 revision（仅 Stage06 支持）：必须形如 v 加正整数（无前导零）；在 initial_package、current_package、revision_history 各条中找"包根路径（root 或 package 字段）的父目录名等于该 revision"的记录，取其 root 与 sha256；找不到即拒绝。
6. 记录中的 root 必须恰为 artifacts/<question_id>/v<N>/problems 的形式。
7. 对该目录计算"包摘要"（见 2.6），必须等于记录中的 sha256。
8. TASK/skillbank 必须是目录且含至少一个非符号链接的普通文件（任务内冻结的题型 Skill 快照）。
9. Stage04 验证证据（位于 <vN 根>/trace/validation/）：
   - decision.json 必须是对象；
   - service/session-ready.json 必须可读；
   - 解析任务政策：validation.workflow 缺省 research-loop-v2 且只能是它；analysis_threshold 缺省 0.6，须为有限数值且在 [0,1]，布尔值不算数值；hint_enabled 缺省 false 且必须为 false（类型必须是布尔）；
   - 路由：若 decision.action = needs_review 且 decision.validation_fault 恰为 true，则路由 = validation_fault；否则 action 必须为 needs_analysis，路由 = needs_analysis；其他一律拒绝；
   - 若 action = needs_analysis：score 必须是数值（非布尔）且 analysis_threshold < score ≤ 1.0（严格大于阈值）；
   - decision.package_sha256 必须等于实测包摘要；
   - decision.task_config_sha256 必须等于当前 question-config.json 的规范 JSON 摘要（配置在打分后改变即拒绝："保留原始依据"）；
   - service 必须是对象，service.package_sha256 等于实测包摘要，service.task_config_sha256 等于当前配置摘要；
   - decision.service_session_id 非空且等于 service.session_id。
10. decision.task_id 与 decision.question_id 必须等于来源绑定中的对应值。

### 2.2 来源绑定（binding，8 个字段）

由来源加载得到，贯穿草稿、卡片、收据、索引和 Stage07：
- task_id：config.task_id，缺省 manifest.task_id
- question_id
- source_revision：vN 目录名
- source_package：包的任务内相对路径（artifacts/<qid>/vN/problems）
- source_package_sha256：实测包摘要
- source_decision：<vN 根>/trace/validation/decision.json 的相对路径
- source_decision_sha256：decision.json 内容的规范 JSON 摘要
- source_route：needs_analysis 或 validation_fault

### 2.3 Stage06 各子命令输入

- prepare：--task-dir，可选 --revision vN（用于对已知历史版本做补录；缺省当前版本）。
- interview-ready：--task-dir、--plan PLAN_JSON、可选 --revision。
  - 计划 JSON 必须是对象；questions 为非空列表，每项为非空白字符串；guidance_sources 为非空列表，每项为对象，含 path（字符串）与 sha256；path 第一段必须为 skillbank；路径须在任务内且不经符号链接；必须是存在的普通文件；sha256 必须等于该文件字节的 SHA-256（否则"过期来源"）。
  - 先要求 inputs/experience/agent-context.json 存在，且其中 8 个绑定字段与当前来源完全一致，否则"context changed; prepare first"。
- question / answer / followup / close：--task-dir，非 question 命令还需 --entry ENTRY_JSON（必须是 JSON 对象）。
  - answer 的 entry：number（当前待答题的 1 起序号）、text（非空白）。
  - followup 的 entry：question（非空白）。
  - close 的 entry：decision 必须为 "accept"，text 非空白（Agent 的接受理由）。
- finalize：--task-dir、--card CARD_DRAFT_JSON、可选 --revision。草稿字段：
  - source_revision、source_package_sha256、source_decision_sha256：必须分别等于当前来源绑定（只校验这三项；草稿中的其他多余字段被忽略）；
  - summary：非空白字符串；
  - content：JSON 对象，内部格式由 Agent 决定，程序不解析；
  - evidence：非空列表，每项为非空白字符串（证据引用；程序不检查引用目标是否存在）；
  - 三者组合必须可做规范 JSON 编码（不能含 NaN/Infinity）。

Stage06 Agent 应读取（由 context 指明，程序不强制）：context 文件本身、实际提交、盲解 trace（<vN>/trace/validation/blind）、评价诊断、必要代码、Brief（inputs/brief）、材料、题型 Skill 的 experience 指导与问题、generic_references。

### 2.4 Stage07 各子命令输入

- prepare：--task-dir（无 --revision，只针对当前版本）。
- interview-ready：--task-dir、--plan。计划校验同 Stage06。另要求 inputs/difficulty/agent-context.json 是普通文件，其中 source_package_sha256 等于当前包摘要，experience 等于当前 Stage06 卡片引用。
- question / answer / followup / close：同 Stage06，但作用于 difficulty 阶段的问答。
- finalize：--task-dir、--package-dir NEW_PACKAGE（候选新题包，任意位置的目录；但启用实时研究时必须在任务内，见 4.4）、--design DESIGN_JSON（设计收据）。
  - 设计收据：普通文件、JSON 对象、summary 为非空白字符串；其余字段自由组织（研究依据、检查、审核引用等）。

Stage07 所有子命令（除问答四命令）都要求：来源加载（2.1）通过，且 Stage06"已就绪"检查（4.3）通过。

### 2.5 题型 Skill 的使用方式

- 任务内 skillbank/ 是 Stage01 复制的冻结快照；context 中 question_skill.root = "skillbank"。程序**不解析** MANIFEST 布局，不自动加载题型问题；Agent 自己按题型入口读取。
- Agent 在 interview-ready 计划中显式列出实际读取的文件（guidance_sources），例如 skillbank/<绑定路径>/SKILL.md、stages/experience.md、questions/experience.json、common.md、review.md 等。
- 阶段自带的通用起始问题（taskforge_experience/skill/questions.json、taskforge_reconstruct/skill/questions.json）与题型问题都只是"调查入口"，不要求机械拼接，不按数量认定充分。
- 通用引用 generic_references（四个合同文件的绝对路径）：scientific_quality → 《scientific-question-quality》；external_resources → 《external-resources》；interview → 《research-interview》；review → 《review-dialogue》。

### 2.6 摘要算法（两实现逐项对比时必须一致）

- 规范 JSON 摘要：键排序、紧凑分隔（逗号、冒号无空格）、不转义非 ASCII、UTF-8 编码后 SHA-256 十六进制；拒绝 NaN/Infinity（Stage07 的本地版本未显式拒绝，但输入已被前序检查约束）。
- 包摘要：目录本身及树中任何位置不得有符号链接；对树中全部普通文件按相对路径（POSIX 形式）排序；依次喂入"相对路径 UTF-8 字节 + 0 字节 + 文件内容 + 0 字节"；取 SHA-256 十六进制。目录本身不计入；空目录不影响摘要。`__pycache__` 与 `.pyc` 不计入（与 Stage03 相同；旧记录按全部文件计算的摘要仍接受）。
- 文件摘要：文件字节 SHA-256。

### 2.7 路径与安全规则

- 任务内路径：不能是绝对路径、不能含 ..，逐段检查不能经过符号链接。
- 所有 JSON 写入为原子写（临时文件后替换），格式为缩进 2、键排序、不转义非 ASCII、末尾换行。
- 任务级记录锁：文件 inputs/experience/.record.lock 上的排他锁；Stage06 prepare 写 context、finalize 全程、问答各操作、问答初始化、Stage07 finalize 全程均在锁内。Stage07 prepare 与两阶段的 interview-ready 也在锁内。锁文件写明持有者（进程、主机、令牌），跨进程互斥，同一进程内可重入；持有者已退出时可以接管。

---

## 3. 输出

### 3.1 Stage06 prepare

1. 实时研究过程 prepare（见 3.5），阶段名 experience，依据 = 8 字段来源绑定。
2. 在锁内写 inputs/experience/agent-context.json，字段：
   - schema_version = 1；stage = "experience"
   - generic_references（四项绝对路径）
   - 8 个绑定字段
   - research_process（实时研究 prepare 的返回）
   - question_type（config.execution.question_type）
   - interview_plan_required = false
   - stage_skill = {root: 阶段 Skill 目录绝对路径, digest: 该目录包摘要}
   - question_skill = {root: "skillbank"}
   - brief = "inputs/brief"
   - blind_trace = "<vN 根相对路径>/trace/validation/blind"
   - experience_index = "inputs/experience/index.json"
   - card = 卡片相对路径（<vN>/trace/experience/card.json）
   - instruction（英文固定指令）：读 Stage06 Skill 与适用题型指导；在修改题目前诊断实际求解与评分证据；向 finalize 提交 summary、evidence、不透明 content 对象和三个来源绑定字段；只有 experience_ready 之后 Stage07 才可 prepare。
3. 标准输出（JSON）：prepared = true、context 绝对路径、8 个绑定字段、stage_skill、card 绝对路径、next 提示（用实时研究调查求解证据、复核经验卡、finish 后 finalize；问题由 Agent 选择）。
4. 重复 prepare：覆盖 context 文件（内容相同则等价）；不触碰卡片。

### 3.2 Stage06 finalize 产物

成功时写出：

**(a) 经验卡** <vN 根>/trace/experience/card.json，字段：
- schema_version = 1；stage = "experience"；ready = true；signal = "experience_ready"；next_stage = "stage07-reconstruction"
- card_id = "experience-" + 8 字段绑定的规范 JSON 摘要前 24 个十六进制字符
- 8 个绑定字段
- summary、evidence（原样）
- content：Agent 的 content 对象，若启用实时研究则加入键 research_process（实时研究 require 返回的收据：protocol、stage、run_id、journal 路径、head 事件摘要、finished_at）；若存在问答记录则加入键 dialogue（见下）
- stage_skill = {root, digest}
- created_at：UTC ISO 时间

content.dialogue（仅当 inputs/experience/dialogue.json 存在）：{path: 归档副本相对路径, sha256: 问答状态规范摘要, accepted: 问答 closed 是否为 true, applies_to_current_basis: 问答绑定是否覆盖当前依据的全部键值}；归档副本写到 <vN 根>/trace/experience/dialogue-<sha 前 24 位>.json，内容为当时的问答状态原样。

**(b) 收据** <vN 根>/changelog/experience.json：schema_version = 1、stage = "experience"、signal = "experience_ready"、8 个绑定字段、experience（卡片引用）、recorded_at = 卡片 created_at。

卡片引用 = {card_id, path: 卡片相对路径, sha256: 卡片全文规范摘要, source_decision_sha256}。

**(c) 索引** inputs/experience/index.json：每次 finalize 全量重建。扫描 artifacts/<qid>/v*/trace/experience/card.json；每张卡必须属于同一 task_id/question_id，card_id、summary、created_at 为非空白字符串，content 为对象，evidence 为列表，否则整个 finalize 失败。条目字段：card_id、path、sha256（卡片规范摘要）、source_revision、summary、created_at；按 source_revision 的数字部分升序。顶层：schema_version = 1、task_id、question_id、cards。

**(d) 研究过程归档** <vN 根>/trace/research-process.json：仅在启用实时研究时，写入整份研究日志（inputs/research-process/journal.json，包含所有阶段的运行）。

**(e) 标准输出**：ready = true、signal = "experience_ready"、next_stage = "stage07-reconstruction"、card 绝对路径、index 绝对路径、experience（卡片引用）。

### 3.3 Stage06 卡片身份、重试与旧卡保留

- 卡片已存在且其 source_decision_sha256 与当前决策不同（例如该版本的 needs_review 经 resolve-review 后产生新决策）：先把旧卡原样写入 <vN 根>/trace/experience/history/card-<旧决策摘要前 24 位>.json，然后生成新卡（新 card_id/created_at）并覆盖规范位置。
- 卡片已存在且决策相同：比较"8 个绑定字段 + summary + content（含追加的 research_process/dialogue）+ evidence"；全部相同则**原样沿用旧卡**（card_id、created_at、stage_skill 都不变），并重写收据、索引（"相同交接保持卡片身份与时间"，可用于修复缺失的收据/索引）；任一不同即拒绝："已存在不同的经验快照，替换历史证据前先审阅"。注意：stage_skill 与 created_at 不参与比较。
- 不同版本的卡片互不覆盖；历史卡与证据保留为研究记录。

### 3.4 Stage07 prepare 产物

写 inputs/difficulty/agent-context.json（在锁内，每次覆盖），字段：
- schema_version = 1；stage = "difficulty"
- research_process（实时研究 prepare，阶段名 difficulty，依据 = {package_sha256: 当前包摘要, experience: Stage06 卡片引用}）
- generic_references；interview_plan_required = false；question_skill = {root: "skillbank"}
- task_id；question_id；question_type；profile（config.execution.profile，缺省 "default"）
- source_package、source_package_sha256、source_revision
- target_revision = vN+1；target_package = artifacts/<qid>/vN+1/problems
- stage_skill = {root, digest}
- source_decision（决策相对路径）
- difficulty_trace_root = artifacts/<qid>/vN+1/trace/difficulty
- experience（Stage06 卡片引用）
- instruction（英文固定指令）：先读已记录的 Stage06 经验卡，再读 Stage07 Skill、绑定题型入口与当前 reconstruction 指导、Brief、当前题包和已完成盲解证据；用主控选择的方法设计来源支撑的科学重构，重建研究问题、卡点、任务与评价意义；在外部路径生成修订包和设计收据，再调用 finalize；**本阶段不要创建高/中/低难度变体**。

标准输出：prepared、task_dir、context、source_package_sha256、source_revision、target_revision、target_package、stage_skill_root、stage_skill_digest、next 提示。

prepare 不检查目标版本目录是否已存在（只在 finalize 时检查）。

### 3.5 实时研究过程（live-inquiry-v1）在两阶段中的作用

- 是否"启用"：question-config.json 中 research_process = "live-inquiry-v1"，或 inputs/research-process/journal.json 已存在。未启用（历史任务）时 prepare 返回 {required: false, legacy: true}，finalize 不检查、不归档。
- prepare：计算依据 = {inputs: 阶段来源依据, config: 配置文件字节 SHA-256, skill: skillbank 包摘要, materials: inputs/materials 包摘要或 null}。若该阶段最近一次运行不存在、依据不同、或执行模式不是 native-turns-v1，则新建运行（新 UUID、status = open，追加 started 事件），旧运行保留；否则续接。返回 run_id、journal 路径、进度页 TASK/出题过程.html。
- 过程中的 ask / dispatch / bind / investigate / complete / review / finish / reopen 由 taskforge_research 的 research 子命令完成。
- finalize 时 require：该阶段最近运行必须 status = complete 且执行模式为 native-turns-v1；每个 answer 事件必须对应一次真实完成的回答轮次；没有仍在进行的轮次；运行依据等于当前依据；每个交接物（Stage06：经验卡草稿文件；Stage07：候选包目录与设计收据文件）的摘要与类型必须出现在 finished 事件的 deliverables 中。交接物必须位于任务内。
- 归档：finalize 成功时把整份 journal 写到对应版本根的 trace/research-process.json。

### 3.6 Stage07 finalize 产物与新版本 vN+1 创建规则

设 vN 为当前版本，目标为 artifacts/<qid>/vN+1/problems。

1. 新版本号 = 当前版本目录名数字 + 1；当前目录名必须是 vN 形式。
2. 目标目录（problems）已存在即拒绝（"保留其证据后再准备另一版本"）——**禁止覆盖已有目标版本**。
3. 复制：拒绝源树中任何符号链接；__pycache__ 与 .pyc 不进入新版本；源与目标不能相同或目标位于源内；先复制到同级临时目录（保留文件时间戳等元数据）再原子替换为目标；复制后重算目标包摘要，必须等于候选摘要。
4. 写 <vN+1 根>/trace/difficulty/design.json：schema_version = 1、stage = "difficulty"、task_id、question_id、source_package_sha256、candidate_package_sha256、source_decision_sha256（决策规范摘要）、source_design_sha256（设计收据文件字节 SHA-256）、experience（卡片引用）、design（设计收据对象，追加 research_process 收据与 dialogue 引用，见下）、recorded_at。
   - design.dialogue（仅当 inputs/difficulty/dialogue.json 存在）：先取 {path, sha256, accepted, applies_to_current_basis}，再把问答状态原样复制到 <vN+1 根>/trace/difficulty/dialogue.json，并把 path 改为该归档路径。
5. 写修订记录，同一内容两份：<vN+1 根>/changelog/difficulty.json 与 <vN+1 根>/trace/difficulty/revision.json。字段：schema_version = 1、stage = "difficulty"、action = "difficulty_ready"、task_id、question_id、source_revision、revision（vN+1）、source_package、source_package_sha256、package（新包相对路径）、package_sha256、design（design.json 相对路径）、experience（卡片引用）、stage_skill {root, digest}、next_stage = "stage04-blind"、recorded_at。
6. 归档实时研究日志到 <vN+1 根>/trace/research-process.json（启用时）。
7. 更新 inputs/input-manifest.json（原对象复制后修改）：
   - current_package = {root: 新包相对路径, sha256: 新包摘要, revision: vN+1, parent: {root: 旧包相对路径, sha256: 旧包摘要}, difficulty: {design: design.json 相对路径, stage_skill: 阶段 Skill 摘要}}
   - revision_history 追加 {revision: vN+1, package: 新包相对路径, sha256: 新包摘要, parent_sha256: 旧包摘要, reason: source_route（needs_analysis 或 validation_fault）}（原 revision_history 不是列表时视为空列表）
   - updated_at = 当前 UTC 时间
   - manifest_sha256 = 去掉 manifest_sha256 键后整份清单的规范摘要
   - initial_package 与其他字段保留不变
8. 标准输出：ready = true、signal = "difficulty_ready"、next_stage = "stage04-blind"、task_dir、package（新包绝对路径）、package_sha256、revision、design（绝对路径）。

### 3.7 旧版本与证据保留

- vN 的 problems、trace/validation（盲解轮次、结果、决策、服务收据）、trace/experience（卡、问答归档、history）、changelog 均不修改、不移动。
- 新版本拥有独立目录与独立验证记录；旧版本证据"保留但不能为新版本背书"。
- Stage07 设计更新 Brief 时须保留原文，新 Brief 与审核作为可追溯工件引用（Agent 要求，程序不检查）。
- 不自动迁移已有题包；旧编号入口仅供历史数据。

---

## 4. 程序检查与拒绝条件（逐条）

所有拒绝以 JSON {ready: false, error: 原因文本} 输出，退出码 2；成功退出码 0。拒绝不改变题目状态（但见 4.6 关于部分写入的说明）。

### 4.1 Stage06 prepare

1. 来源加载 2.1 的全部条件（任务目录、manifest ready、配置、question_id、包记录与路径形式、包摘要一致、skillbank 非空、决策与服务绑定、阈值与路由、task/question 一致）。
2. revision 参数格式与可查性（若给出）。
3. 实时研究日志存在但协议不是 live-inquiry-v1 或事件链被改动（序号、前序摘要、事件摘要不连续）→ 拒绝。

语义：只建立/续接实时研究运行并保存 agent-context；**不自动加载题型问题、不初始化问答**。

### 4.2 Stage06 / Stage07 interview-ready --plan（可选记录方式）

语义：登记 Agent 自选的问题清单及实际读取的指导来源，初始化"来源绑定"的问答记录。它**不是** finalize 的前置条件（context 中 interview_plan_required = false）。

检查：
1. 来源加载通过（Stage07 还需 Stage06 就绪）。
2. 阶段 context 存在且与当前来源一致（Stage06：8 个绑定字段；Stage07：source_package_sha256 与 experience 引用），否则"context changed; prepare first"。
3. 计划格式（见 2.3）：对象；questions 非空且均为非空白字符串；guidance_sources 非空，每项 path 在 skillbank 下、任务内、无符号链接、为普通文件、sha256 与实际字节一致。

成功效果：
- 规范化计划 {questions, guidance_sources（只保留 path 与实测 sha256）} 写到 inputs/<stage>/plans/plan-<计划规范摘要>.json（stage 为 experience 或 difficulty）。
- 问答绑定 = 依据（basis）+ plan 引用 {path, sha256}。依据字段：source（Stage06 为 8 字段绑定；Stage07 为 {package_sha256, experience}）、question_config_sha256（配置规范摘要）、question_skill_sha256（skillbank 包摘要）、generic_guidance_sha256（四个通用合同文件"名称→文件 SHA-256"映射的规范摘要）、materials_sha256（inputs/materials 包摘要或 null）、stage_skill_sha256（阶段 Skill 目录包摘要）。
- 初始化 inputs/<stage>/dialogue.json：若已存在且绑定完全相同 → 原样续接（不重置答案）；若存在但绑定不同 → 先把旧状态归档为同目录 dialogue-<旧状态规范摘要前 24 位>.json，再新建；新状态 = {stage, binding, closed: false, questions: 每题 {question, answer: null}}。
- 输出 {prepared: true, plan: 引用, next: "question"}。

### 4.3 Stage06 "已就绪"检查（Stage07 每个子命令前置）

1. vN 的卡片与收据文件都存在，否则提示先完成 Stage06。
2. 卡片 schema_version = 1、stage = experience、ready = true、signal = experience_ready、next_stage = stage07-reconstruction，且 8 个绑定字段与当前来源完全一致（包、决策、路由任一变化都会失败）。
3. card_id、summary、created_at 为非空白字符串；content 为对象；evidence 为列表。
4. card_id 等于由当前绑定重算的身份。
5. 收据中的 experience 等于重算的卡片引用（含卡片全文摘要），否则提示重试 Stage06 finalize。
6. 收据 8 个绑定字段一致且 signal = experience_ready。

### 4.4 问答子命令 question / answer / followup / close

作用于 inputs/<stage>/dialogue.json（不存在即报错）；在任务锁内执行。"待答题"= 第一个 answer 为空的题。
- question：只读。有待答题时返回 {number: 1 起序号, question, answer: null}；全部答完时返回 {all_answered: true, closed: 当前关闭状态}。
- answer：无待答题、或 number 不等于待答题序号 → 拒绝；text 为空白 → 拒绝；成功则写入答案。
- followup：question 为空白 → 拒绝；把新题插入到当前待答题之前（无待答题时追加到末尾）；同时 closed 置为 false 并删除已有 review。
- close：仍有待答题 → 拒绝；decision 不是 "accept" 或 text 为空白 → 拒绝；成功则 closed = true，review = 整个 entry。
- 未知命令 → 拒绝；非 question 命令缺少 entry 对象 → 拒绝。
- 成功输出 {recorded: true, dialogue: 路径, closed}。
- 问题数量不认证科学判断；程序不评价答案内容。

### 4.5 Stage06 finalize

顺序（全部在任务锁内，锁内重新加载来源）：
1. 来源加载 2.1。
2. 读取已有问答（可选）：若 inputs/experience/dialogue.json 不存在则视为无问答；存在则只记录其引用及 accepted/applies_to_current_basis 标志，**不因未关闭或依据不符而拒绝**。
3. inputs/experience/agent-context.json 必须存在、为对象且 8 个绑定字段与当前来源一致，否则"context is stale; run prepare"。
4. 实时研究 require（启用时）：运行完成、真实轮次、依据未变、草稿文件字节与 finish 交接物一致；草稿须在任务内。任一失败即拒绝。
5. 草稿校验：对象；三个绑定字段一致（否则"stale <字段>"）；summary 非空白；content 为对象；evidence 非空且元素均为非空白字符串；可规范编码。
6. 追加 research_process 与 dialogue 到 content；归档问答副本。
7. 旧卡处理与身份规则（3.3），不同内容拒绝。
8. 归档研究日志 → 写卡（相同时重写同一内容）→ 写收据 → 重建索引（任何卡片不合格则失败）。

明确不做：不解析科学关键词，不判断原因是否正确，不消费 Hint 或旧阶段路由。

### 4.6 Stage07 finalize

顺序（全部在任务锁内）：
1. 来源加载 2.1 + Stage06 就绪检查 4.3（因此 Stage07 finalize 成功后再次重试会失败：当前版本已切到 vN+1，而 vN+1 还没有 Stage04 决策——不是幂等操作）。
2. 读取已有问答（可选），同 Stage06，不因未关闭拒绝。
3. inputs/difficulty/agent-context.json 必须为普通文件、对象，source_package_sha256 与 experience 引用一致，否则"context is stale; run prepare after recording Stage 06 experience"。
4. --package-dir 必须存在、是目录、不是符号链接。
5. 必需路径（依据当前源包决定）：instruction.md（文件）、task.toml（文件）、environment（目录）、environment/resources.yaml（文件）、environment/resource.json（文件）、tests（目录）、tests/test.sh（文件）；另外，源包中存在的 instruction_ch.md、instruction_en.md、VALIDATION_CONTRACT.json 在候选中也必须存在且为文件（"保留已有语言文件和 VALIDATION_CONTRACT 的存在"，不比较内容）。缺失、是符号链接或类型不对即拒绝。
6. environment/resource.json 结构检查：environment 与该文件都不能是符号链接；必须是可读 UTF-8 JSON 对象；schema_version 必须恰为整数 1；resources 必须是列表（可为空）；每项为对象，name、source、usage、conditions、access 均为非空白字符串。不联网、不安装、不执行资源。
7. 实时研究 require（启用时）：交接物 = 候选包目录（包摘要）与设计收据文件（字节摘要），二者都须在任务内并与 finish 记录一致。
8. 候选包摘要（同时拒绝任意深度的符号链接）不得等于源包摘要（"修订必须改变包字节"）。
9. 设计收据：普通文件、JSON 对象、summary 非空白。
10. 目标 vN+1/problems 已存在 → 拒绝。
11. 复制后摘要必须与候选一致。
12. 写 design.json、changelog/difficulty.json、trace/difficulty/revision.json、research-process.json，更新 manifest。

部分写入风险（未确定是否属于设计意图）：第 11 步之后的写入不是事务性的；若中途失败，目标目录已存在，再次 finalize 会被第 10 步拒绝。

明确不做：不把字节变化认证为科学加难；不比较新旧题面语义；不运行评分器；不检查语言版本内容是否同步。

### 4.7 interview-renewal

- 合同立场：配置、指导或目标变化时，保留旧研究记录并向主控报告差异；**不自动阻断交付，也不要求整轮访谈重开**；主控按实质影响选择局部复核、直接修改设计或主动重新研究。
- renew-interview 是显式可选操作（taskforge_research 的子命令，作用于 Stage02 的 authoring-loop 访谈记录，而非 Stage06/07 的 dialogue.json）：请求只允许字段 reason（必填非空白）、specification、live_agents、pending_dispatch、retired_completed_run；需核验原生代理全部已完成（或"已退役运行"证据完整）、已准备但未绑定的派发已对账（not_sent，或 completed 且代理一致并被观测完成），否则拒绝；在控制器锁内把旧 inputs/authoring-loop 整体移入 inputs/authoring-loop-history/<随机 id>/authoring-loop，并复制 inputs/brief，写 renewal.json（时间、理由、宿主状态、旧/新指导收据、"旧记录不是新接受"说明）；建立新的空访谈（允许空问题列表）；安装失败时回滚。它不继承旧答案的接受状态。
- 对 Stage06/07 的对应行为：没有 renew 命令；依据（配置、skillbank、通用合同、材料、阶段 Skill、来源）变化后，重新 prepare 与 interview-ready 时，dialogue 初始化会自动把旧问答归档为 dialogue-<摘要>.json 并新建；实时研究 prepare 会为新依据建立新运行，旧运行保留。finalize 中依据变化只反映在 applies_to_current_basis 标志里，不阻断（但实时研究 require 的依据变化会阻断）。

### 4.8 与合同文字的出入（标"未确定"）

1. 《stage06》 第 9 行称"程序要求当前来源问答完成并关闭"，《stage07》 第 11 行称"程序检查……已关闭的当前问答"；但实现中问答读取函数从不拒绝，两份合同首行和两个 SKILL.md 首行也声明"问答工具为可选记录方式，未使用、未完成或依据改变不会成为 finalize 前置"。**本规格以代码为准：问答可选，仅记录 accepted/applies_to_current_basis 标志**。真正的硬前置是实时研究过程（启用时）。未确定：独立实现是否需要提供"严格模式"。
2. README 流程图（约 79–94 行）有"整题科学审核 → 需要重构 → Stage07"一边；但 Stage07 要求 Stage06 卡片，Stage06 只接受 needs_analysis 或 needs_review+validation_fault 的决策。blind_resisted 后进入重构的程序路径未确定。
3. Stage06 草稿只校验三个绑定字段（source_revision、source_package_sha256、source_decision_sha256），合同写"卡片沿用"这三个字段，一致；其余 5 个绑定字段由程序从来源填入。
4. Stage06 --revision 历史补录：查找逻辑同时扫 initial_package、current_package、revision_history；对 revision_history 条目使用其 package 字段。历史版本补录仍要求该版本决策绑定"当前"配置摘要，配置后改则无法补录——是否有意未确定。
5. 问答 dialogue 在 finalize 时，Stage06 归档路径名带摘要前缀（trace/experience/dialogue-<24>.json），Stage07 为固定名（trace/difficulty/dialogue.json），属实现差异，照此复现。

---

## 5. 给 Agent 的全部要求

### 5.1 两阶段共同

1. 研究、访谈与审核方法由主控依据用户与 Skill 选择；问答工具为可选记录方式，未使用、未完成或依据改变不成为 finalize 前置；源码仍验证实际来源绑定和工件真实性。
2. 新任务按实时研究与追问协议逐次记录提问、调查、回答和复核，按实际缺口追问；问题与次数由 Agent 决定；研究与修改同时推进；最终复核读取实际产物；**不能事后补写问答**。
3. 实时研究顺序：ask（公布问题与原因）→ dispatch（按返回的宿主调用要求真实执行）→ bind（保存实际调用身份）→ investigate（问题发出后实际读取任务内证据文件相关行，每次最多 200 行）→ complete（提交回答者原样完整回复与证据 ID，程序生成 answer）→ review（核查并写设计影响，决定 followup/next/sufficient）→ finish（对实际产物复核后说明理由并绑定文件/目录摘要；最终 review 的 artifacts 必须包含这些产物）。必须补充研究时 reopen，保留旧结论。主控同轮自问自答不能替代真实分轮交互。
4. 可结合阶段通用起始问题与题型问题组织访谈；二者是调查入口，不机械拼接，不按数量认定充分。
5. 逐问展示判断、证据与影响；回答留下缺口时插入 followup 继续调查；**不把问题交给用户逐问填写**。
6. 读取通用引用 generic_references（共同科学质量、外部资源、研究访谈、审核对话）。
7. 问题数量、加载记录、文件与来源检查都不能认证科学质量。

### 5.2 Stage06 专属要求

1. 只产出原因分析和经验，**不修改题目**。
2. prepare 后读取 context、实际提交、trace、评价诊断及必要代码、Brief 和材料；按 question_skill 进入本题型 experience 指导；程序不猜题型内部布局。
3. 让回答产生下一问：
   - 本轮真实完成了什么，哪些步骤推动结果？哪些工作已由公开内容提前完成？
   - 提出竞争解释，什么观察、复算或反例能区分它们？因果判断应由实际证据支持。
   - 依据题型指导进一步调查，不能以概括性形容词代替原因分析。
4. 高分可能来自完整且正确的研究工作：承认实际进展，再审视旧难度假设；也可能来自设计或评价缺口，按实际证据定位。区分直接观察、解释假设、检查结果及仍未排除的反例；**未执行的检查不能写成结论**。
5. 经验与接受说明：读回全部问答——哪些原因已成立、哪些仍不确定、哪些原设计判断应重新研究？把本题事实与可迁移经验分开；**不从一次成功推断所有模型或所有题目**。通过 close 记录有理由的接受说明，再形成引用问答和原始证据的经验卡。
6. 只消费当前 Stage04 needs_analysis 或明确记录的验证缺陷，不消费 Hint 或旧阶段路由。

Stage06 通用起始问题（taskforge_experience/skill/questions.json，原样）：
1. 实际完成了什么科学工作，哪些独立证据支持结果？
2. 哪些关键步骤推动了成功，哪些工作已由公开内容提前完成？
3. 有哪些竞争原因解释，什么检查能区分它们？
4. 哪些反例能推翻当前解释，哪些不确定性仍未排除？
5. 哪些旧设计判断失效，下一阶段需要重新研究什么？

### 5.3 Stage07 专属要求

1. prepare 读取同一来源的经验卡与完整访谈、原题包、Brief 和材料；按 question_skill 读取本题型 reconstruction 指导，需要审核时读取该题型 review；经验指出需要重新研究什么，**不预定新方案**。
2. 重新论证研究任务：哪些旧设计判断被成功证据推翻，哪些仍有依据？材料支持什么值得研究的问题？研究价值、已有方法、卡点如何自然引出新任务？完成任务增加哪项认识，评价怎样识别它？尝试构造满足任务却不能支持研究主张的结果，检查设计和评价缺口。
3. 允许重选研究切入点及评价；以完整新论证贯穿重构；**不以局部参数变化或旧提交降分证明科学难度提升**。
4. 新任务要求研究者完成什么必要科学工作？旧解题路线为什么不足，哪些检查支持？**分别考虑旧答案回放与旧路线适应新条件后的表现**，按科学问题选择检查。公开材料仍须支持独立作答，资源约束需要与研究目标相符的依据。
5. 完整候选与反复审核：展示实际写出的背景、面向人的任务目标与评价意义，按题型指导审核；发现科学联系不足时回到调查与重构；对完整候选检查研究主张、提交证据与评价是否一致；保存初判、历史对照、修改理由与最终接受说明，不能只查旧缺陷。
6. 新候选同步更新公开 environment/resource.json（遵循外部工具与资源规范）；保留真实工具和算法的必要条件，不用简化替身降低准备成本，也不要求作者先完成解题侧的安装、复现与优化。
7. 按本任务评价合同校准评分器，解释目标依据和未验证范围。背景与任务改变时**同步全部语言题面和评价定义**。
8. 更新 Brief 前保留原文；新 Brief 与审核作为可追溯工件引用，避免覆盖旧论证。
9. 在外部路径生成修订包与设计收据；访谈 close（若使用）后 finalize 登记完整下一版本。
10. 本阶段不生成高/中/低难度变体。
11. 新版本按任务协议回到 Stage04 重新验证；旧包、原提交和证据保留。

Stage07 通用起始问题（taskforge_reconstruct/skill/questions.json，原样）：
1. 成功证据推翻哪些旧判断，哪些仍有来源支持？
2. 什么研究问题和卡点值得重新构建任务？
3. 完成新任务增加什么认识，评价如何识别？
4. 哪些反例会暴露任务与科学主张之间的缺口？
5. 新任务增加什么必要科学工作，公开信息是否充分？
6. 实际完整候选及检查证据是否支持研究价值、难度和可作答性？

### 5.4 什么算科学重构，什么不算

算：
- 改变研究任务、方法比较、科学判断或评价对象，使 Researcher 实际需要完成的科学工作发生改变；
- 从材料重新论证研究背景、研究价值、已有方法、真实卡点、任务目标和评价意义；
- 重新界定参照/baseline、固定条件、校准与独立测试证据（优化题）；重新论证候选前提、可观测证据、真实决策后果和评价（方法选择题）。

不算：
- 只增加字段、阈值、隐藏用例或背景篇幅；
- 局部参数变化、压低旧提交分数（"更低分不能单独证明重构成功"）；
- 只修补上一条猜测规则；
- 格式、公开契约、评分器或运行配置修复——这些在当前 vN 直接修复，不建新版本；
- 字节变化本身（程序只检查有变化，不认证科学加难）。

### 5.5 题型 skillbank 用法与问题清单（照列）

使用方式：任务绑定的冻结版本；SKILL.md 为入口 → MANIFEST.json 的 stages.experience / stages.reconstruction 给出 guidance 与 questions 路径 → 先读 common（优化题还有 scoring.md），再读当前阶段 guidance 与 questions，审核时读 review.md。Agent 把实际读取的文件列入 guidance_sources；程序只核对摘要。新任务当前规范版本：optimization-teacher/v9、method-selection-teacher/v11；inverse-synthesis-teacher 无 experience/reconstruction 指导（此时只用阶段通用指导）。

**optimization-teacher/v9 stages/experience.md 要点**：读取实际提交、解题 trace、科学指标、评分及运行证据，依据题型定义和评价与评分重建结果；研究者哪些选择推动改善、哪些来自公开材料或已有工具、哪些现象可能来自评价缺陷；提出竞争解释并针对性取证；审视参照强度、固定条件、信息边界、统计分辨率和分数含义；区分旧提交回放与旧方法适应新条件后的潜力；高分、低分与长耗时均不单独构成难度结论；把本题事实、可迁移经验和未验证假设分别写清；实现与交付缺陷按当前版本修复，科学任务是否重构交给后续判断；保留历史规则和结果。

optimization-teacher/v9 questions/experience.json：
1. 研究者看到了什么、提交了什么，实际完成哪些决策或计算？原始科学量、相对 baseline 的变化和最终得分分别是多少？
2. 按实际 trace 重建结果的因果路径：哪些贡献来自研究者、公开材料或已有方法，哪些竞争解释需要证据排除？
3. 高分与所声明的改善是否一致？参照强度、共同条件、数据独立性、统计误差或映射中的哪一项影响结论？
4. 故障来自非法答案、模型中断、交接还是评分环境？旧提交回放与旧方法重新求解各能证明什么？
5. 多案例或多指标的实际变化是否支持聚合分数的解释？哪些贡献得到保留，哪些难度或可达性判断仍未验证？
6. 本轮哪些设计成立，哪些是实现修复，哪些需要科学重构？把实际反例、可迁移经验和未决项交给下一阶段。

**optimization-teacher/v9 stages/reconstruction.md 要点**：先读上版实际提交、评分证据与经验，再读题型定义、评价与评分及阶段问题；判断需要改变的是科学任务、评价契约还是运行实现，按任务协议选择修订方式；从材料重新论证研究价值、比较能力和固定条件；说明旧基准与证据仍支持什么，新条件下哪些科学量及评分判断需重验；旧结果参与设计后重新界定校准和独立测试证据；压低旧提交分数、增字段或改阈值本身不构成有价值的新任务；构造合法高分却未完成新目标的反例，检查旧提交直接回放与旧方法重新适应的不同含义；按成品审核审核完整候选；优化空间、满分可达性和新版本盲解难度分别记录。

optimization-teacher/v9 questions/reconstruction.json：
1. 旧证据推翻了哪项研究假设？需要改变的是科学任务、参照与评价意义，还是本版运行或评分实现？
2. 重新读材料后，什么能力仍值得改善，哪些条件固定，新任务要求研究者完成什么不同的科学工作？
3. 新的完整 baseline 与比较条件是什么，旧来源和结果仍支持什么？哪些科学量、评分依据和优化空间需要重新校准？
4. 新规则如何区分原始质量与优化贡献，落实基础分、改善与满分含义？构造一个合法高分却未完成目标的反例。
5. 哪些旧结果已参与新设计，最终评价如何保持独立或限定有限实例结论？旧提交回放与旧方法适应后分别能做到什么？
6. 依据新指导审核完整候选，说明接受依据、运行验证范围和历史保留方式。哪些科学判断、可达性或盲解难度仍未核验？

**method-selection-teacher/v11 stages/experience.md 要点**：沿起始问题调查实际判断路径——哪项观测使候选被支持或排除；题面、标签、示例是否提前消除了应由研究者辨别的不确定性；候选前提和失效方式是否真正不同，方法选择是否对研究结果产生后果；提出竞争解释（如公开证据确实充分且研究者正确比较，或某一标识使比较不再必要），选择能区分解释的案例回放或证据变化并说明科学含义；高分若代表有效判断，承认实际进展并审视旧难度假设，**不强行寻找泄漏**。

method-selection-teacher/v11 questions/experience.json：
1. 研究者在什么条件下完成了哪些方法判断，哪些独立证据支持结果？
2. 解题路径中哪些观测推动了选择，哪些判断已经由公开内容提前完成？
3. 候选方法的前提和失效方式是否真正不同，选择对研究结果产生什么后果？
4. 提出成功原因的竞争解释，什么检查能区分有效比较、预先给定规则和线索泄漏？
5. 哪些反例会推翻当前解释，哪些旧设计判断需重新研究？

**method-selection-teacher/v11 stages/reconstruction.md 要点**：回到研究对象、已有方法与卡点；当前成功使哪些设计判断失效，还有哪个有价值的不确定选择值得研究；重新论证候选前提、可观测证据、真实决策后果和评价，不仅修补上一条猜测规则；旧候选可能只有参数差别或原任务没有实际取舍，调查什么科学条件使不同方法承担不可互换的作用；若某关键词足以选择，什么额外有效条件可能改变合理结论；收敛性、模型适配、诊断复现性与不确定性是否共同影响选择，哪些精度/鲁棒性/可行性/成本取舍由研究目标支持；若考察迁移，不同案例族的观测或生成机制应有何科学差异、公共原理为什么仍足够（这些是调查方向，不要求全部加入一题）；重写实际背景与任务，检查完成选择仍无法支持研究目标的反例；所需诊断、排除证据、预测或误差如何评价其有效性；旧答案和旧判断路线分别检验；新增工作是否进入题面、数据、提交与评价；公开信息仍须支持独立判断；按题型审核审核完整新包，记录支持与未支持的主张；候选与大纲同步，按任务协议重新验证；更低分不能单独证明重构成功。

method-selection-teacher/v11 questions/reconstruction.json：
1. 成功证据使哪些旧设计判断失效，材料仍支持什么有价值的研究问题？
2. 什么卡点自然引出新的方法判断任务，完成任务能增加什么认识？
3. 候选差异、观测证据和决策后果如何关联，现成规则是否已经解决任务？
4. 怎样构造完成任务但没有支持研究主张的结果，评价能否识别证据缺口？
5. 新任务要求哪些必要科学工作，公开材料是否充分，旧路线检查支持什么难度判断？
6. 审核实际背景、目标及完整题包：哪些主张已有依据，哪些需继续调查和重构？

（optimization-teacher v6–v8 的同名文件为历史冻结版本，绑定旧版本的任务继续使用；内容本规格未逐条复述。）

---

## 6. 状态与路由、交接物

### 6.1 状态机

| 起点状态 | 动作 | 结果状态 / 信号 | 下一阶段 |
|---|---|---|---|
| vN 决策 needs_analysis（得分 > 阈值）或 needs_review + validation_fault | Stage06 prepare | context 就绪；实时研究运行 open | （Agent 调查） |
| 同上 | 实时研究 finish（交接物=卡片草稿） | 运行 complete | — |
| 同上 | Stage06 finalize | 卡片 + 收据 + 索引；experience_ready | stage07-reconstruction |
| experience_ready | Stage07 prepare | difficulty context 就绪（target vN+1） | （Agent 重构） |
| 同上 | 实时研究 finish（交接物=候选包+设计收据） | 运行 complete | — |
| 同上 | Stage07 finalize | vN+1 登记，manifest.current_package 切换；difficulty_ready | stage04-blind |
| current = vN+1，无决策 | Stage04 | 全新上下文、隔离服务、时限收据、第 1 轮盲解 | 再次 > 阈值 → Stage06（vN+1） |

### 6.2 回到 Stage04 的条件

- Stage07 finalize 成功（signal = difficulty_ready，next_stage = stage04-blind），且 manifest.current_package 已指向 vN+1。
- Stage04 对新版本必须：新 prepare（按新包摘要）、新服务收据（package_sha256 为新摘要、新 session_id）、新的全新上下文盲解轮次，轮次从 1 开始；旧版本盲解结果不能记入新版本（例如用旧 result 记录轮次会被拒绝，因包摘要不符）。
- 发布阶段（Stage08）在新版本未完成验证前拒绝准备。

### 6.3 交接物清单

- Stage04 → Stage06：<vN>/trace/validation/decision.json、<vN>/trace/validation/service/session-ready.json、盲解 trace 目录、当前包、inputs/question-config.json、inputs/input-manifest.json、skillbank/。
- Stage06 → Stage07：<vN>/trace/experience/card.json、<vN>/changelog/experience.json、inputs/experience/index.json、（可选）trace/experience/dialogue-*.json、<vN>/trace/research-process.json。Stage07 用"卡片引用"{card_id, path, sha256, source_decision_sha256} 作为身份。
- Stage07 → Stage04：artifacts/<qid>/vN+1/problems、<vN+1>/trace/difficulty/{design.json, revision.json, dialogue.json?}、<vN+1>/changelog/difficulty.json、<vN+1>/trace/research-process.json、更新后的 inputs/input-manifest.json。

### 6.4 阶段内可续接性

- Stage06 prepare/interview-ready/finalize（相同输入）均可安全重复；不同卡片内容会被拒绝。
- Stage07 prepare 可重复；finalize 成功后不可重复。
- 依据变化（配置、skillbank、材料、阶段 Skill、来源）后：重新 prepare；实时研究建立新运行；问答重新 interview-ready 时旧问答自动归档。

---

## 7. 隔离测试方案

目标：不运行真实模型、容器或盲解服务，用固定输入单独驱动每个阶段，比较两个实现的产物。

### 7.1 固定输入夹具（一份"已有盲解结果"）

构造任务目录 TASK：
1. artifacts/q1/v1/problems：instruction.md、instruction_ch.md、instruction_en.md、task.toml（agent.timeout_sec = 10）、environment/resources.yaml、environment/resource.json（schema_version 1、resources 空列表）、tests/test.sh、VALIDATION_CONTRACT.json。内容固定字节。
2. inputs/question-config.json：task_id t1、question_id q1、execution.question_type optimization、researcher.timeout_sec 10、validation.max_blind_rounds 3（可另设 research_process = live-inquiry-v1 做第二组）。
3. inputs/input-manifest.json：status ready、task_id、question_id、initial_package {root, sha256 = 包摘要}。
4. skillbank/：至少一个普通文件（可直接复制 optimization-teacher/v9 用于真实来源测试）。
5. 盲解证据：既可通过参考实现的 Stage04 生成（prepare、register-service、record-round score 0.7、decide needs_analysis），也可直接写入固定的 <v1>/trace/validation/decision.json 与 service/session-ready.json（字段：action、score、package_sha256、task_config_sha256 = 配置规范摘要、service_session_id、task_id、question_id；服务收据 package_sha256、task_config_sha256、session_id）。为使两个实现比较稳定，推荐**直接写入固定字节的决策文件**，这样 source_decision_sha256 与 card_id 可预先计算。

为了时间相关字段可比，对比时把 created_at、recorded_at、updated_at、research_process（含 UUID 与时间）、stage_skill.root 绝对路径、manifest_sha256（因含 updated_at）排除或归一化。

### 7.2 Stage06 单独运行

1. prepare → 比较 inputs/experience/agent-context.json 中除 research_process、generic_references 绝对路径、stage_skill 外的全部字段；比较标准输出的 8 个绑定字段。
2. （问答组）interview-ready 固定计划 → 比较 plans/plan-<摘要>.json 文件名与内容；dialogue.json 的 binding（除 stage_skill_sha256、generic_guidance_sha256 这两个依赖各自实现文件的项）和 questions。
3. question/answer/followup/close 固定序列 → 比较每步输出与 dialogue.json 最终状态（含 followup 插入位置、closed、review）。
4. finalize 固定草稿 → 比较 card_id（应 = "experience-" + 绑定摘要前 24 位）、卡片中绑定字段、summary、evidence、content（去除 research_process 后）、content.dialogue 的 sha256/accepted/applies_to_current_basis 与归档文件名；收据中 experience.card_id、path、source_decision_sha256；索引条目（排除 sha256 与 created_at，或在相同 created_at 下比较 sha256）。
5. 重试同一草稿 → 卡片字节不变（card_id、created_at 保持）。
6. 修改草稿 summary 再 finalize → 两实现都应拒绝。

逐项可比清单（Stage06）：8 个绑定字段值；source_route；card_id；卡片路径；收据路径；索引排序；拒绝/接受结果及退出码（0/2）。

### 7.3 Stage07 单独运行

前置：在 7.2 完成后的 TASK 副本上运行（或直接放入固定的 card.json 与 changelog/experience.json，二者须满足 4.3 的一致性）。
1. prepare → 比较 difficulty context 的 source_revision、target_revision（v2）、target_package、difficulty_trace_root、source_decision、experience 引用、profile、question_type。
2. 候选包 = v1 包副本 + 修改 instruction.md 固定新内容；设计收据 {summary: 固定文本}。
3. finalize → 比较：新包路径与包摘要；design.json 中 source_package_sha256、candidate_package_sha256、source_decision_sha256、source_design_sha256、experience、design（去除 research_process）；changelog/difficulty.json 与 trace/difficulty/revision.json 字段（排除 recorded_at、stage_skill）且二者相同；manifest.current_package（root、sha256、revision、parent）、revision_history 末条（reason = needs_analysis）；v1 包摘要与 v1 盲解 result 字节未变。
4. 之后对新版本运行 Stage04 prepare，两实现返回的 package_sha256 都应等于候选摘要。

### 7.4 拒绝用例矩阵（两实现结果应一致：均拒绝）

Stage06：
- 决策 action = continue_blind / blind_resisted；needs_analysis 但 score = 阈值（如 0.6）；score = 0.600001 应接受；
- needs_review 且 validation_fault 缺失 → 拒绝；validation_fault = true → 接受且 source_route = validation_fault；
- 包被改动（摘要与 manifest 不符）；决策 package_sha256 不符；配置在决策后改动；服务 session_id 不符；skillbank 为空；
- context 缺失或过期时 finalize；草稿 source_decision_sha256 过期；summary 空白；content 非对象；evidence 为空或含空白项；
- 已有不同内容的卡片；
- --revision 格式不合法或未登记。
- interview-ready：guidance_sources 不在 skillbank 下 / sha256 不符 / questions 为空；context 未 prepare。
- 问答：answer 序号错、close 时仍有待答、close decision 不是 accept。

Stage07：
- 无 Stage06 卡片时 prepare；卡片被改动（收据引用不符）；
- 候选缺少 tests/test.sh；源有 instruction_ch.md 而候选缺失；候选含符号链接；
- resource.json 缺失、schema_version 为 2 或为 true、resources 非列表、条目缺 access；
- 候选与源包字节相同；设计收据 summary 空白或非对象；
- 目标 v2/problems 已存在；
- 成功 finalize 后立即重复 finalize。

实时研究组（research_process = live-inquiry-v1）：
- 未 finish 的运行时 finalize → 拒绝；finish 后修改草稿/候选/设计收据 → 拒绝（交接物摘要不符）；依据变化（改 skillbank 文件）后 finalize → 拒绝。

### 7.5 需注意的不可直接比较项

- 实时研究的 run_id（UUID）、事件时间与事件摘要；进度页 HTML。
- 绝对路径（generic_references、stage_skill.root、标准输出中的路径）。
- 阶段 Skill 摘要（若另一实现的阶段 Skill 文件不同字节，则 stage_skill_sha256、问答 binding 均会不同）；若要逐字节一致，需让两实现使用相同字节的阶段 Skill 目录与通用合同文件。
