# 行为规格：整体流程、Stage08 冻结与发布、整题科学审核

> 计划任务的交付目录、质量复核、轨迹与引文要求见 `09-validation-plans.md` §7。

参考系统：/mdata/lijichen/（只读）。本文只描述行为，不含代码。路径均相对该仓库根目录；"任务目录"指单次出题任务的产物根目录（下称 TASK）。"vN"指当前题目版本目录 `artifacts/<question-id>/vN/`。

主要来源：README.md（全文）、AGENTS.md、taskforge_publish/、《stage08》、《review-questions》、《review-dialogue》、实现（review/require，约 280–345 行）、实现（required/require/archive，约 88–355 行）、《stage04》、实现、《scientific-question-quality》、《type-skill-format-v1》、skillbank/*/v*/review.md。

---

## 1. 整体流程

### 1.1 阶段图

节点：
- A 启动检查
- B Stage01 输入与环境就绪
- C Stage02 科学研究与设计简报
- D Stage03 初版题包与整题审核
- E 执行范围分支
- F Stage08 冻结（只出题）
- G Stage04 隔离限时盲解
- H Stage06 调查为什么被解出
- I Stage07 科学重构并创建新版本
- J 整题科学审核（盲解后）
- K 修复当前版本
- L Stage08 正式发布

注意：没有 Stage05。

### 1.2 路由边与条件

| 边 | 条件 |
|---|---|
| A → B | 启动检查通过（见 1.4 启动规则）；不通过则停在 A，只输出缺口清单 |
| B → C | Stage01 检查任务目标、材料、题型、大纲、产物位置、执行范围、题型 Skill、验证协议、Researcher 配置、时间边界全部通过；材料、配置、Skill 被复制进任务目录形成稳定输入。缺失/矛盾/验证环境无法证明可用 → 停在 B 并列出问题，不得写题 |
| C → D | Brief（QuestionDesignBrief.json 与 .md）在实时研究过程完成后生成 |
| D → E | 完整初版题包经整题审核接受 |
| E → F | 执行范围 = 只出题（execution.mode = author-only） |
| E → G | 执行范围 = 出题并验证（author-and-validate）或 复评现有题包（validate-only） |
| G → H | 某轮有效科学得分**严格大于**分析阈值（决策信号 needs_analysis）；高分后停止后续盲解轮 |
| G → G（继续） | 得分 ≤ 阈值且当前轮号 < 最大轮数（continue_blind），下一轮使用全新上下文 |
| G → J | 所有配置轮次得分均 ≤ 阈值（当前轮号 ≥ 最大轮数且未超阈值，信号 blind_resisted；程序把其下游命名为 post-validation-review） |
| G → K | 发现执行或评价缺陷（needs_review）。若得分 ≤ 阈值且轮次未用完，提前进入 needs_review 必须有验证故障证据 |
| K → G | 修复当前版本后恢复验证；保留原轮次编号和 trace，轮次继续计数，不创建新版本 |
| H → I | Stage06 形成来源绑定的经验卡（只分析，不改题包） |
| I → G | 完整新题包审核通过并登记为下一个 vN，从第一轮盲解重新开始，使用全新上下文与服务收据 |
| J → L | 整题科学审核结论：科学上可接受 |
| J → I | 整题科学审核结论：需要重构 |

平台故障（网络、模型、执行器、沙盒、评分器）记为 platform failure：不产生科学分数，不消耗盲解轮次。默认阈值 0.6、默认最多 3 轮，实际值以任务配置为准；阈值须为 [0,1] 内有限数，Hint 必须关闭，workflow 必须为 research-loop-v2。

### 1.3 执行范围对流程的影响

- **只出题**：执行 Stage01–03 的研究、生成和审核，再由 Stage08 冻结（freeze-prepare → 编辑与审阅 → freeze），信号 frozen。不启动盲解；可省略验证配置，但必须保留执行范围与时间边界；Agent 必须明确声明不会启动盲解，不能把冻结题包描述为已验证。验证状态记录为"未执行"。
- **出题并验证**：完整研究循环，直到当前题包经有效盲解证据和整题科学审核后发布（prepare → 编辑与审阅 → finalize，信号 published），或明确停在需要用户决策的位置。
- **复评现有题包**：现有标准题包作为不可变输入（Stage01 复制源包，Stage03 以该源包作为交接）；发现格式或评价缺陷时在任务产物中修复副本，不改写原始输入；之后进入 Stage04，路由与"出题并验证"相同。
- 报告必须区分"已出题""已冻结""已验证""已发布"四种状态。

### 1.4 启动规则

快速开始提示词要求用户提供：
- 任务目标（固定文案：从参考材料提炼研究背景和目标判断，生成可独立作答、可验证、具有明确科学难度目标的题目）
- 本次配置：参考材料目录、题目类型（不确定时填"请根据材料推荐"）、题目大纲文件、产物位置、执行范围（只出题/出题并验证）、代码仓库
- 验证配置（仅出题并验证时）：Researcher harness、模型来源、模型标识、单轮解题时限、分析阈值、最大盲解轮数

快速开始中的启动规则（6 条）：
1. 先检查材料、题型、大纲、产物位置、验证配置和时间边界；题型未定时先根据材料推荐，向用户解释预期题目、确认方向；不要直接写题。
2. 信息缺失或互相矛盾时，先列出问题并等待用户补充。
3. 检查通过后，先输出设计简报，再生成初版题包。
4. 验证时区分科学解题失败与平台、网络、模型或运行环境故障。
5. 题目过于简单或不可解时，先解释证据和原因，再提出修改方案；任何修改都必须重新验证。
6. 只有题包、验证证据、必要的提示或修订记录都满足要求后，才报告完成。

首次回复必须包含：启动检查结果、仍需用户补充的信息、准备进入的下一阶段。

"如何启动"模板是更完整的版本，差异：
- 执行范围三选一（含复评现有题包）；大纲没有时须写"由 Agent 生成"。
- 验证配置额外固定 workflow = research-loop-v2、Hint = 关闭，单轮时限单位为秒，阈值默认 0.6，最大轮数默认 3；还要求凭证变量。模型标识必须来自当前运行配置，不得依据示例猜测。
- 启动规则 7 条：(1) 检查材料、题型、大纲、产物位置、Skill、验证配置和时间边界，不直接写题；(2) 缺失/矛盾时列出并等待；(3) 先完成材料研究和设计简报，再生成初版题包；(4) 区分科学结果与平台、网络、模型、沙盒或评分器故障；(5) 题面、格式或评分器问题修复当前版本，不建新版本、不重置轮次；(6) 只有科学任务或评价对象实质重构才建新版本，新版本必须重新验证；(7) 题包、审核记录、验证证据和发布材料均满足本次执行范围后才报告完成。

启动检查应回答：材料和大纲是否存在可读、哪些是权威输入；题型对应 Skill 版本及任务内绑定位置；产物位置是否安全可写、是否会覆盖已有任务；执行范围与最终完成标准；是否使用 research-loop-v2、Hint 是否关闭；验证任务的 harness、provider、model、凭证变量、时限是否完整；作者时间与 Researcher 单轮时限是否分开；尚缺信息、冲突与下一阶段。检查未通过时只准备缺口清单，不生成题面，不伪造环境就绪记录。

题型未定或不合适时，使用题型选择与共创 Skill：先推荐，解释背景、解题任务、提交结果、评价依据、难度来源，与用户确认；复用已有明确版本或经对话生成新题型 Skill。题型维护在 skillbank/，任务使用自己绑定的版本，不自动改用最新版。

### 1.5 核心原则

1. **先说清希望得到什么题目。** 所有题面背景按共同质量要求回答研究问题、研究价值、已有研究、研究卡点四点。题型 Skill 定义解题者应完成什么工作；引导问题帮助设计；审核判断实际题包是否符合要求。
2. **研究过程实时发生并展示。** 按实时研究协议：先提问、调查后回答、复核后决定追问或结束；实际记录随每步更新到进度页。问题与次数由 Agent 决定；不能用事后补写的问答替代。
3. **Skill 是每阶段的主动指导。** Agent 在研究、出题、盲解复核和科学重构时都要读取本任务绑定的题型 Skill。代码不判断 Skill 的科学内容；Stage02 的集中适配器读取版本化 MANIFEST 提供 Brief 问题库；主控按实际疑问选用和追问。Stage06/07 使用 Agent 显式提交的问题与来源收据。
4. **题面、解题和评分分开。** Researcher 使用全新上下文，只能读题面与公开资源；作者答案、评分器、经验卡、旧提交和作者分析不能进入解题环境。提交封存后由独立环境评分。
5. **科学结果与平台故障分开。** 网络、模型、执行器、沙盒或评分器故障记为 platform failure，不产生科学分数，不消耗盲解轮次。
6. **修题不等于迭代版本。** 格式、公开契约、评分器或运行配置问题直接修复当前版本，保留已有盲解编号和证据。只有研究任务或评价对象实质重构才创建新 vN。
7. **解题时限只约束解题。** 材料阅读、Brief、作者审核和科学重构不能为了迁就 Researcher 单轮时限而简化。
8. **没有 Hint 路由。** 统一使用 research-loop-v2；盲解结果进入原因分析或整题科学审核。

总原则：流程代码只负责固定输入、身份、版本、摘要、运行证据和阶段边界；研究问题是否成立、题面是否忠实于材料、评分是否区分科学进展、下一步修题还是重构，必须由 Agent 读实际材料、题包和 trace 判断。任何程序状态都不能代替科学审核。

### 1.6 版本与修复边界

当前 vN 直接修复的情形：题包格式/路径/权限/运行配置错误；题面遗漏解题必需的公开契约；参考解与题面不一致；verifier 异常、误判或无法解释零分；沙盒、网络、模型服务或提交交接故障。修复后盲解轮次继续计数；出题 Agent 可读此前 trace 诊断，下一轮 Researcher 仍用全新上下文。只有 Stage07 改变研究任务、方法比较、科学判断或评价对象时才建新版本，新版本从第一轮盲解开始。旧版本及证据保留但不能为新版本背书。

### 1.7 完成标准

输入、Skill、环境边界可追溯；Brief 对材料、证据、反例、未知项交代完整；题包通过整题审核、公开信息足够、评分契约可解释；若含验证，每个有效结果来自真实隔离服务，平台故障未被当作零分；结论与实际模型、时限、工具、证据范围一致；新版本来自科学重构并有独立验证记录；最终题面、problem/interpretation.md、trace、材料按规范交付；报告准确区分四种状态。

---

## 2. Stage08：冻结与发布

### 2.1 角色划分

Stage08 是"Agent 编辑 + 程序核验交接"：程序不翻译、不评判文字质量，只负责上下文生成、编辑范围核验、文件完整性、摘要绑定和原子交付。冻结/发布仅是本地产物整理，平台上传由独立流程处理；不生成压缩包。

### 2.2 命令与语义

四个子命令，均通过模块入口调用，全部要求任务目录参数：
- `prepare`（任务目录、输出目录）：发布模式生成 Agent 交接上下文。
- `freeze-prepare`（任务目录、输出目录）：冻结模式（只出题）生成交接上下文。
- `finalize`（任务目录、候选题包目录、输出目录）：发布模式核验并交付，信号 published。
- `freeze`（任务目录、候选题包目录、输出目录）：冻结模式核验并交付，信号 frozen。

输出：成功时向标准输出打印按键排序、缩进 2、非 ASCII 原样的 JSON，退出码 0；失败（阶段错误或文件系统错误）打印 `{"ready": false, "error": <消息>}`，退出码 2。参数解析错误按参数库默认行为。

操作路径：
- 只出题：freeze-prepare → 双语编辑与审阅 → freeze。
- 已完成盲解与整题科学审核：prepare → 双语编辑与审阅 → finalize。

### 2.3 输入

所有路径以 TASK 为根解析，不允许绝对路径、`..` 或路径上任何一段为符号链接（fs.within）。

1. **TASK 本身**：必须是存在的真实目录，不是符号链接。
2. **inputs/input-manifest.json**：普通文件（非链接）；对象，status 必须为 "ready"。题包记录取 `current_package`，没有则取 `initial_package`；记录须含字符串 root 与 sha256。
3. **inputs/question-config.json**：对象，必须含对象型 `execution`。question_id 取配置中的值，缺省取 manifest 中的值；必须匹配"首字符字母数字，其后仅字母数字、点、下划线、连字符"。task_id 同样配置优先、manifest 兜底。
4. **当前源题包**：manifest 记录的 root 必须严格等于 `artifacts/<question-id>/v<正整数，无前导零>/problems`；是普通目录且内部无任何符号链接；其包摘要必须等于记录的 sha256。
   - 包摘要定义：对目录下所有文件（不含目录本身、空目录不计），按相对 POSIX 路径排序，依次喂入"相对路径 UTF-8 字节 + 一个零字节 + 文件内容 + 一个零字节"，取 SHA-256 十六进制。`__pycache__` 与 `.pyc` 不计入（与 Stage03 相同；旧记录按全部文件计算的摘要仍接受）。
5. **终态验证依据（两种模式不同）**：
   - 发布模式：
     - 配置的验证协议必须有效（workflow=research-loop-v2、阈值合法、Hint 关闭）。
     - 读取 `<vN>/trace/validation/decision.json`（普通文件）：对象，action 必须是 blind_resisted；package_sha256 必须等于当前源包摘要；task_config_sha256 必须等于"question-config 原始对象"的规范 JSON 摘要（键排序、紧凑分隔符、非 ASCII 原样、UTF-8 后 SHA-256），否则提示协议在终态验证后已变化需重新验证；question_id 与 task_id 必须与上述一致。
     - 终态记录 = {decision: decision.json 内容, path: 其相对 TASK 路径}。
   - 冻结模式：
     - execution.mode 必须为 author-only。
     - 若任务启用实时研究（配置 research_process = "live-inquiry-v1"，或 inputs/research-process/journal.json 存在）：研究阶段取 "author"（源包父目录名为 v1）或 "difficulty"（其他 vN）。author 阶段的依据为 inputs/brief/QuestionDesignBrief.json 与 .md 的文件 SHA-256；须该阶段实时研究已完成、为真实轮次执行模式、执行未在进行中、依据未变、最终 finished 记录的交付物摘要覆盖当前源包。取该阶段最后一条 review 事件的正文。终态记录 = {kind: author-review-only, round: 空, review: {decision: accept, text: 该 review 正文}, research_process: 研究收据（protocol、stage、run_id、journal 路径、末事件 head 摘要、finished_at）, validation_status: not_performed}。即新任务复用 Stage03 的实时研究与题包复核凭据，不再初始化空访谈登记接受。
     - 否则（历史任务）：校验 inputs/authoring-loop/state.json 中各轮快照未被改动，读取其最后一轮；终态记录 = {kind: author-review-only, round: 最后一轮编号, review: 最后一轮的 review 对象, validation_status: not_performed}。state.json 不存在时报"author freeze requires a current accepted review"。
     - 未确定：历史路径并未显式检查最后一轮 review 的 decision 是否为 accept。重写实现时建议按契约语义要求 accept，但如追求行为一致则需复现"不检查"。
6. **inputs/publish/agent-context.json**（finalize/freeze 时读取，由 prepare 写入）。
7. **候选题包目录**（finalize/freeze 参数）：Agent 编辑后的题包副本，普通目录、内部无符号链接。
8. **inputs/publish/editorial-review.json**：Agent 写入的编辑审阅记录（见 2.5）。
9. **inputs/materials/**（可缺省）、`<vN>/trace/`（可缺省）：交付时复制。

### 2.4 prepare / freeze-prepare 输出

写入 `inputs/publish/agent-context.json`（原子写：先写同目录隐藏临时文件再替换；JSON 键排序、缩进 2、结尾换行），字段：
- schema_version = 1
- stage = "publish"
- mode = "freeze"（freeze-prepare）或 "publish"（prepare）
- task_id、question_id
- question_type = execution.question_type
- source_package = 源包相对 TASK 路径；source_package_sha256；source_revision = vN 目录名
- terminal_validation = 2.3 第 5 项的终态记录
- delivery_path = 输出目录的绝对解析路径
- delivery_layout = ["problem", "source_materials", "trace"]
- interpretation_file = "problem/interpretation.md"；required_interpretation_file = "interpretation.md"
- required_language_files = ["instruction_ch.md", "instruction_en.md"]
- stage_skill = {root: Stage08 skill 目录绝对路径, digest: 该目录包摘要}
- instruction：给 Agent 的英文指令

命令返回：prepared=true、task_dir、context 路径、source_package_sha256、delivery_path、terminal_validation。prepare 不创建交付目录、不改题包。

### 2.5 editorial-review.json 字段

- source_package_sha256：源包摘要
- candidate_package_sha256：候选包摘要
- equivalence_review：科学等价性审阅正文（非空字符串）
- readability_review：读者可读性审阅正文（非空字符串）
- resource_addition_review：仅当源包缺少 environment/resource.json、本次补录时必填（非空字符串），确认只整理已有公开信息、科研条件未变
- decision：契约写 accept 或 rewrite；程序只放行 accept，rewrite 或其他值一律报"尚未接受候选"

### 2.6 finalize / freeze 核验顺序与规则

1. 重新执行 2.3 的上下文校验（源包摘要、终态依据）。
2. 读取 agent-context.json，以下任一不符即报"publish context is stale; run prepare again"：source_package_sha256 不等于当前源包摘要；terminal_validation 与重新计算的终态记录不完全相等；mode 与命令不符；delivery_path 解析后与本次输出目录不同。
3. 候选目录须为普通目录且无符号链接。
4. editorial 检查（2.7）。
5. 题包结构检查（2.8）。
6. 两个语言文件再次检查 UTF-8 且去空白后非空；interpretation.md 须为普通文件。
7. 计算候选包摘要。
8. 若任务启用实时研究，把完整研究日志（journal）写到 `<vN>/trace/research-process.json`（覆盖写）。
9. 原子交付（2.9）。
10. 写冻结/发布记录与 manifest（2.10）。

### 2.7 editorial 检查规则

1. 可编辑集合 = {instruction.md, instruction_ch.md, instruction_en.md, interpretation.md}（相对题包根，仅顶层这四个文件名）。
2. 若源包中不存在 environment/resource.json，则视为"历史资源补录"，把该路径加入可编辑集合。
3. 分别对源包和候选包计算"可编辑集合之外所有文件的相对路径→文件 SHA-256"映射；两映射必须完全相等（不允许新增、删除或修改任何其他文件）。否则报"编辑阶段只能改动题面文字或补录缺失的历史资源说明"。注意：空目录不参与比较；可编辑文件在源包中可以不存在（候选可新建）。
4. 候选中四个题面/解读文件都必须是普通文件（非链接、存在），UTF-8 可解码，去空白后非空。
5. inputs/publish/editorial-review.json 必须是普通文件、合法 JSON 对象，decision 等于 accept。
6. source_package_sha256 必须等于源包摘要；candidate_package_sha256 必须等于候选包摘要；否则报"stale editorial review"并指出键名。
7. equivalence_review、readability_review 必须是非空字符串。
8. 若为历史资源补录，resource_addition_review 必须是非空字符串。
9. 返回 editorial 摘要：{path: 审阅文件相对 TASK 路径, sha256: 审阅文件 SHA-256, review: 审阅对象全文}。

程序不按标题、章节数或审阅关键词判断质量；科学等价性与可读性由审阅正文承担。

### 2.8 题包结构检查（pipeline._validate_package）

候选题包必须包含（均不得为符号链接）：
- 文件：instruction.md、instruction_ch.md、instruction_en.md、interpretation.md、task.toml、environment/resources.yaml、environment/resource.json、tests/test.sh
- 目录：environment、tests

另外：
- environment/resource.json：environment 与该文件不得为链接；UTF-8 JSON 对象；schema_version 必须为整数 1；resources 为数组（无资源时为空数组）；每项为对象，且 name、source、usage、conditions、access 均为非空字符串。程序不抓取、不安装、不执行资源。
- 题包根不得存在 high、medium、midium、miduem、low 任何一个（难度分级目录禁止）。
- task.toml 须可读 UTF-8，存在独占一行的 `[task]` 段头，且存在一行 name = 引号包裹的非空值（按逐行模式匹配，不做 TOML 解析，也不验证 name 是否位于 task 段内）。
- tests/test.sh 须有任一执行位。

### 2.9 原子交付（fs.atomic_deliver）

- 交付路径若存在，必须是真实目录（非链接、非文件）。
- 若交付路径存在且非空，先计算其"目录摘要"（含空目录：对所有条目按相对路径排序，目录写"D+零字节+路径+零字节"，文件写"F+零字节+路径+零字节+内容+零字节"）。
- 在交付路径的父目录下建临时目录，在其中组装 bundle：创建 problem、source_materials、trace 三个子目录；分别把候选包、inputs/materials、`<vN>/trace` 的**子项**复制进去（源不存在则留空目录；源须为无链接的普通目录；保留文件元数据）。
- interpretation 复核：候选中的 interpretation.md 须为非空 UTF-8；若 bundle 的 problem/interpretation.md 已存在且与之不同则报错，然后复制。
- 计算 bundle 目录摘要作为 delivery_sha256。
- 交付路径原本非空时：内容摘要相同则视为幂等成功（不替换，直接返回）；不同则报"交付路径已含不同内容"，不覆盖。
- 原本不存在或为空目录：删除空目录后，把 bundle 整体改名为交付路径。
- 无论成功与否清理临时目录。
- 最终根目录只有 problem、trace、source_materials 三个子目录。trace 内容是 `<vN>/trace` 的全部（含 validation、final、research-process.json 等当前存在的内容）。

最终交付布局：problem/ 下含 instruction.md、instruction_ch.md、instruction_en.md、interpretation.md、task.toml、environment/（resource.json、resources.yaml 及其他）、tests/ 及题包其他所有文件；trace/；source_materials/。

### 2.10 冻结摘要 / 发布记录与 manifest 更新

记录对象字段：
- schema_version = 1；stage = "publish"
- signal = "frozen"（freeze）或 "published"（finalize）
- task_id、question_id、source_revision（vN）、source_package（相对路径）、source_package_sha256
- delivery_path（绝对）、delivery_layout（三目录名）、interpretation_file = problem/interpretation.md
- delivery_sha256（交付目录摘要）
- package_sha256（候选包摘要）
- terminal_validation（终态记录）
- editorial
- language_files：{instruction_ch.md: 交付后文件 SHA-256, instruction_en.md: 同}
- frozen_at（冻结）或 published_at（发布）：当前 UTC 时间 ISO 8601（含时区偏移）

写入位置（原子写，覆盖）：
- `<vN>/trace/final/freeze.json` 或 `<vN>/trace/final/publish.json`
- `<vN>/changelog/freeze.json` 或 `<vN>/changelog/publish.json`
- 注意：这两份记录在交付之后写入，因此不包含在本次交付的 trace/ 中。

manifest 更新：复制原 manifest，增加/覆盖键 final_freeze 或 final_publication = 上述记录；删除旧 manifest_sha256 后，以其余内容的规范 JSON 摘要重新计算 manifest_sha256；原子写回 inputs/input-manifest.json。current_package 与 initial_package 不变，仍指向源设计版本；编辑后的题包只通过冻结/发布记录追溯。

命令返回：ready=true、signal、delivery_path、delivery_sha256、record（trace/final 记录路径）。

幂等：同内容重试成功（交付不动，但记录与时间戳会被重写）。"新内容使用新版本记录"在契约中声明，程序层面对同一交付路径的不同内容直接拒绝；未确定是否另有"新版本记录"机制，代码中未见。

### 2.11 只出题时的冻结行为（汇总）

- 前提：execution.mode = author-only；Stage03 题包审核已接受（新任务以实时研究 author/difficulty 阶段的完成凭据为准）。
- 不需要 decision.json、不校验验证协议。
- 用 freeze-prepare / freeze；记录 signal=frozen、manifest 键 final_freeze、文件名 freeze.json、时间键 frozen_at；terminal_validation.validation_status = not_performed。
- 编辑、双语、interpretation、交付布局要求与发布完全相同。
- 结果不得宣称通过盲解。

### 2.12 Stage08 Skill 的编辑与审阅要求

- 开始前读取 agent-context.json、源题包、用户要求和本题科学审核；先确认背景、研究卡点、任务目标、评价指标、评分含义、可作答依据及结论范围；题型判断按绑定题型 Skill 复核。
- 题面编辑：按 Stage03 通用题面规范"阅读结构"（taskforge_author/skill/instruction-authoring-standard-v1.md 15–21 行：可辨识章节让读者找到背景、任务、条件与资源、约束、提交、评价；先讲科学场景再展开条件公式接口；术语首次出现即解释；不拼接 Brief 与审核答复；读者无需读作者问答、代码或 interpretation 即可理解题意）从头阅读实际题面；可重排段落、设置章节、拆长句、去重复、解释术语；科学含义一致即可，不要求措辞、段落顺序或字节不变。
- 必须保留：符号、单位、参数、数据范围、边界条件、预算、容差、概率语义、基准职责、输出格式、评价时序。
- 中文 instruction_ch.md 与正文 instruction.md 一致；英文 instruction_en.md 与中文语义等价；科学设计、难度、算法空间、物理模型、评分器、提交规则保持原样。原题面已清楚可保留，但接受理由须来自实际阅读，不能把逐字节复制当质量保证。interpretation 不能替正文承担任务说明。
- interpretation.md：在候选题包中生成或更新，交付于 problem/interpretation.md；面向领域外读者，讲清研究问题、研究价值、已有研究、研究卡点，再解释本题让解题者做什么、怎样评价答案、结果能说明什么；涉及比较、复现或性能改进时才按实际内容解释 baseline、指标和结果；不为补齐解读新增研究任务或虚构未做的实验；非空 UTF-8；纳入包摘要与编辑审阅；缺失不能冻结或发布。
- 资源说明：交付前按 《external-resources》 核对 resource.json；仅历史源包缺该文件时允许补录已有公开资源的来源与用法，并写 resource_addition_review；新增工具、改版本或改科研条件须返回设计修订；已有资源文件保持原字节；本阶段不安装或实现工具。
- 两项审阅。
- 验收后：科学含义变化时回到科学设计或验证阶段。使用 taskforge_research 时按进度页规则提供浏览器预览入口并说明实际展示状态，再报告题包路径、冻结/发布信号和验证范围；未确认的渲染或预览故障不阻塞冻结、发布或交付，不等待用户确认。

---

## 3. 整题科学审核

"整题审核"在系统中出现在两处，用同一套审核依据。

### 3.1 何时进入

1. **Stage03 初版题包审核**：完整初版题包生成后、交接前；Stage07 新版本完整题包登记前同样要审核。只出题任务以此审核结论作为冻结依据。
2. **盲解后整题科学审核**：Stage04 所有配置轮次有效得分均 ≤ 阈值，决策 blind_resisted，程序下游名 post-validation-review。由 Agent 执行，程序没有专门的命令或记录文件；Stage08 发布前程序仅检查 decision.json 为 blind_resisted 并绑定当前包与配置，不检查盲解后审核记录是否存在。未确定：盲解后审核结论应写在何处，代码与契约均未规定固定文件；Stage04 Skill 只说"科学审核正文及未验证范围由 Agent 保存"。

### 3.2 审核什么

依据：用户要求、原始材料、绑定题型 Skill（common.md 定义 + review.md 审核标准）、共同质量要求、实际完整题包（盲解后还包括盲解提交、trace、评分证据）。

Stage03 完整题包的科学判断重点：
- 研究目标是否忠实于材料和大纲；
- 公开信息是否足以独立作答；
- 评分是否识别真正科学进展并接受合理等价解；
- 是否存在高分绕过核心研究目标的提交；
- 参考解、题面、评分器是否使用同一契约；
- 未决问题是否阻碍交付。

盲解后审核额外判断：低分来自真实难度、不可解、公开信息缺失还是评价问题。低分、重复分数、耗时长、进程退出都不能单独证明题目困难；低分不认证科研价值、正确性或可解性；模型、资源与时限限定结论范围。

审核方法：
- 以实际成品为起点：先读题面，判断研究动机、任务、条件、评价能否被理解；再查作者理由与证据核对科学成立性。
- 报告引用对应章节、句子或文件位置；作者访谈、Brief 与解读文件不能替题面补全缺失信息；已知限制披露得诚实不等于剩余任务有足够价值。
- 主控自主选择直接审核、逐问审核或委派；无必须的问题数、固定顺序、次数上限，不强制新会话或第二名 Agent，代理审核不等于独立盲测；主控可保留不同意见并解释。
- 发现缺陷时说明证据、影响和可检验的修正；修改后重看实际题包，确认问题解决且未产生新捷径。增加字段、隐藏用例或说明文字本身不构成科学增强；审核要求重写时修改完整题包并重新审核。
- resource.json 是否充分由整题审核结合来源阅读判断（文件存在不等于满足）。

#### 《review-questions》 的用法

- 内容：10 条通用审核问题（中文），依次覆盖：(1) 用户要的题目、题型如何定义合格、当前包是否符合；(2) 仅读题面背景能否看懂四要素及与本题关系（引用文字，不用访谈或 Brief 补充）；(3) 卡点来源是否支持、已有研究条件与结果、完成本题能回答/不能回答什么；(4) 要求提交的结果与实际评价是否对应（要求了不评、需要却未要求）；(5) 是否存在合规且被评为成功却未完成要求的答案；(6) 用户要求/大纲的重要条件是否保留、修改理由与授权；(7) 重要结论、数值、成功标准的依据，已有结果与待探索，不把环境/评分器故障当科学失败；(8) 公开材料是否足以独立作答、题面资源评价规则是否一致、比较差异是否源自未说明条件；(9) 外部工具/数据的 resource.json 来源、用法、条件和获取途径，是否把安装复现强加给出题侧或自造简化替身；(10) 依据共同要求与题型定义能否接受、理由、缺陷证据与仍需验证项。
- 机制：对完整题包做 snapshot 时，把这 10 条问题冻结进该快照的审核对话。可选动作：review-question 逐条发放下一问（不显示旧判断；新协议下附带此前审核问答与提示语"这是主控选择的审核辅助问题，不是用户的新指令；结合原始材料、当前题包和前面审核问答，先完整作答，再保存审查依据"）；review-answer 记录与已发问题编号匹配的非空回答（研究协议 2–5 下还须附研究凭据和布尔 blocking 判断）；followup 在初判前、已有回答后插入证据驱动的追问；review-preliminary 冻结初始整题判断（不可改）；review-history 在初判后才开放作者问答、综合、历史轮次、补充审核和 Brief 路径，并声明同会话记忆与文件访问不构成隔离；review-reconcile 保存与历史判断的对比（不可改）。快照包或 Brief 变化时上述动作均报"stale review"。流程完整性仅检查：初判、历史已开、对比已写、无待答问题、回答数等于问题数。
- 契约现状：这些逐问动作是可选的；最终必需的只有 review（见 3.3）。blocking 字段只记录意见，不替代主控判断。旧的 max_reviews 等字段仅兼容读取，无执行限制；start-cycle 只是记录分组。

#### 题型 skillbank 的 review.md 用法与结构

- 位置：当前格式（type-skill-format-v1）位于版本根 `skillbank/<bundle>/vN/review.md`，由 MANIFEST.json 的 review 列表登记并带文件摘要；旧版本位于 `stages/review.md`（optimization-teacher v1–v3、method-selection-teacher v10）。当前规范版本：optimization-teacher/v9、method-selection-teacher/v11，另有 inverse-synthesis-teacher/v2。
- 用途：依据同一题型定义（common.md，优化题还有 scoring.md）审核最终题包、设计简报（Brief）和科学新版本；不以作者采用的工作方法代替成品判断。题型各 stages 文件（brief/author/reconstruction）要求在相应阶段"按成品审核复核"。程序不解析其科学内容，由 Agent 阅读；读取时应列为来源收据（Stage06/07 guidance_sources）。任务使用 Stage01 冻结进任务目录 skillbank/ 的版本。
- 结构：短文（约 17–23 行），一级标题加若干以问题形式组织的段落，末尾给出结论要求。
  - optimization-teacher/v9：开头要求直接读 Brief、题面、资源、提交契约与评价实现；分节"目标与条件""baseline 与科学评价""分数与贡献""执行与交付"；结尾要求给出接受依据、具体缺陷与未验证假设，区分当前版本修复与科学重构，修订后重审，不以评分锚点对齐替代科学审核。
  - method-selection-teacher/v11：无小节，问题覆盖背景连贯性、候选差异、能否靠名称/标签高分、证据效力、等价方法与部分分、迁移条件、误差分类、Hint（仅任务开启时）；接受理由引用完整题包与检查结果；初判与历史读取顺序遵循通用审核规范。
  - inverse-synthesis-teacher/v2：先读题面再核对公开材料、提交契约与验证器；覆盖可读性、构造性、等价方案、可行性依据、独立核验证明力、部分分与捷径、二元评分可接受、增难时的捷径变化、科学重设计与实现修复的区分；最后核对构造/论证两条提交路径（论证返回 -1，只审收件契约，不评判论证）。

### 3.3 产出

- Stage03/Stage07 审核（历史 taskforge_research 路径）：review 动作必须附包摘要（须与快照、Brief 一致）、decision ∈ {accept, rewrite, stop}、非空书面理由；状态相应变为 accepted / draft / stopped；返回中注明"Agent 审核，非程序认证"。新快照保留旧审核，不改写历史。
- 新任务（实时研究）：审核体现为 author（v1）或 difficulty（vN>1）阶段实时研究的 review 事件（decision ∈ followup / next / sufficient，附正文、设计影响、检查过的工件），并以 finish 绑定实际交付物（包括题包）的摘要；Stage08 冻结引用最后一条 review 正文与研究收据。
- 盲解后整题科学审核：Agent 保存的审核正文与未验证范围（无固定文件，见 3.1 未确定项）；其结论决定走 Stage08 发布还是 Stage07。
- Stage08 的 editorial-review.json 中两项审阅属于发布编辑审阅，不是整题科学审核。

### 3.4 决定选项

- 题包审核（Stage03/07）：accept（交接；只出题则进入 Stage08 冻结）/ rewrite（修改完整题包并重新审核）/ stop（停止，报告需要用户决策的位置）。
- 盲解后整题科学审核：科学上可接受 → Stage08 正式发布；需要重构 → Stage07 科学重构并建新 vN；发现执行或评价缺陷 → 修复当前版本（保留轮次与 trace）后恢复验证。《stage08》 3 行另述"依据审核结论选择冻结、发布或返回科学重构"——未确定"冻结"在盲解后的具体适用情形。

---

## 4. 给 Agent 的全部要求（逐条复述）

### 4.1 agent-context.json 的 instruction

1. 阅读 Stage08 Skill 和源题包。
2. 为非专业读者改写题面，不改变科学设计、难度、公式、参数或提交规则。
3. 按需组织便于导航的章节；保持含义，不必保持措辞或段落顺序。
4. 先从实际候选评估可读性，引用具体段落或章节；作者记录和 interpretation.md 不能弥补令人困惑的题面。
5. 除题面文件和 interpretation.md 外，其他所有文件逐字节不变。
6. 历史源包缺 environment/resource.json 时，只按 《external-resources》 为其已有公开资源补一份说明，并对该补录做等价性审阅；新工具或新科学条件须走设计修订。
7. 在候选题包内写面向大众的科学问题解读 interpretation.md（交付为 problem/interpretation.md），涵盖研究问题、研究价值、已有工作、剩余局限、任务目标、评价方式、结果能确立什么。
8. 仅当实际任务包含 baseline、复现或性能改进时才解释它们；不为填满解读而添加研究要求或声称未做的实验。
9. 把等价性审阅与可读性审阅写入 inputs/publish/editorial-review.json，并绑定源与候选摘要。
10. 只出题范围用 freeze，已验证发布路线用 finalize，把完整 bundle 交付到 delivery_path。

### 4.2 Stage08 Skill

1. 读取 agent-context.json、源题包、用户要求和本题科学审核；先确认背景、研究卡点、任务目标、评价指标、评分含义、可作答依据和结论范围；题型判断按绑定题型 Skill 复核。
2. 新任务只出题冻结复用 Stage03 实时研究及实际题包复核凭据，不再初始化空访谈登记接受；历史任务按原依据读取。
3. 只出题：freeze-prepare → 双语编辑与审阅 → freeze，记录 frozen；完成盲解与整题科学审核：prepare → 双语编辑与审阅 → finalize，记录 published。
4. 冻结或发布只是本地产物整理，平台上传由独立交付流程处理。
5. problem/ 是唯一运行与评分边界，含完整双语题面、环境、数据、脚本和测试；除三个题面文件和 interpretation.md 外与源包逐字节一致。
6. 交付前核对 resource.json 规范；仅历史源包缺失时补录已有公开资源来源与用法，写 resource_addition_review；新增工具、改版本或改条件须返回设计修订；已有资源文件保持原字节；不安装或实现工具。
7. trace/ 保存解题过程追踪记录；source_materials/ 保存实际使用的参考材料；解读文件统一为 problem/interpretation.md。
8. 必须生成或更新 interpretation.md，内容要求见 2.12；非空 UTF-8；纳入包摘要与编辑审阅；缺失不能冻结或发布；最终根目录只保留三个子目录；不生成压缩包。
9. 双语编辑：按阅读结构从头读实际题面，判断背景如何引出任务、条件提交评价是否易定位；可重排、分节、拆句、去重、解释术语；保留符号、单位、参数、数据范围、边界条件、预算、容差、概率语义、基准职责、输出格式、评价时序。
10. instruction_ch.md 与正文一致，instruction_en.md 与中文语义等价；科学设计、难度、算法空间、物理模型、评分器、提交规则保持原样；原题面清楚时可保留但理由须来自实际阅读；interpretation 不能替正文承担任务说明。
11. 读者可读性审阅：先读实际候选，引用具体章节或句子说明背景、任务、条件、提交、评价如何衔接，关键术语是否解释；发现跳跃、缺层次或难定位处，指出位置、修改并重读；保留必要专业要求，但不能用"需要专业背景"解释组织缺陷；接受结论须有正文依据，不能只复述作者意图或列文件。
12. 科学等价性审阅：再与源题面、公开资源、评价契约核对，确认编辑未改变科学含义；保留的条件与消除的歧义可定位；发现科学缺陷返回设计修订，不能靠润色、补局限说明或作者自述消除。
13. 两项审阅连同 source_package_sha256、candidate_package_sha256、decision 写入 editorial-review.json；decision=accept 后进入冻结或发布。
14. 科学含义变化时回到科学设计或验证阶段；冻结记录保留源版本、源验证状态和编辑审阅；仅作者审核为 frozen，完成科学审核后为 published。
15. 使用 taskforge_research 时按进度页规则提供浏览器预览入口并说明实际展示状态，再报告题包路径、冻结/发布信号和验证范围；未确认的渲染或预览故障不阻塞，不等待用户确认。

### 4.3 《stage08》 额外要求

1. 阶段八读取当前题包、科学审核、用户要求和 editorial-review.json；低分盲解进入整题科学审核后，依据结论选择冻结、发布或返回科学重构。
2. 题面按通用阅读结构实际编排；可读性先从候选正文判断，再核对作者依据。
3. 不强制改写清楚的原文，也不以原样复制、解读文件齐全或一句自评替代审阅。
4. 最终交付必须包含 problem/environment/resource.json；已有资源文件不可在本阶段改写；不通过编辑补录绕过验证。
5. 现有同内容产物支持幂等重试；新内容使用新版本记录；current_package 与 initial_package 继续指向源设计版本。
6. 阶段八保存源版本、源验证状态、编辑审阅、候选摘要、双语文件摘要和最终信号；产物整理与外部平台上传分开。

### 4.4 README 对 Stage08 的要求（151 行）

1. 只出题任务完成题包审核后冻结；完成盲解和整题科学审核的任务才正式发布。
2. 实际编辑题面并审阅阅读结构，保持科学含义而非原段落不变；可读性结论引用实际章节或句子。
3. 生成中英文题面和面向领域外读者的科研问题解读。
4. 除题面和 interpretation.md 的编辑外，运行题包其他内容与被审核版本一致。
5. 历史源包缺少 resource.json 时仅允许补录已有公开信息并单独审核科学条件未变，不能借此更换工具或改变题意。
6. 最终目录根部只保留三个子目录；不生成压缩包。

### 4.5 整题审核对 Agent 的要求

1. 依据用户要求、材料、题型 Skill（common.md + review.md）和实际完整题包判断；程序交接成功不代表通过科学审核。
2. 以成品为起点，先读题面再查作者依据；引用章节、句子或文件位置；访谈、Brief、解读文件不能替题面补全。
3. 自主选择审核方法（直接、逐问、委派），无固定问题数、顺序或次数；可选使用 review-questions.json 的 10 问与"初判→开放历史→对比"顺序。
4. 给出接受依据、具体缺陷与证据、未验证假设；区分当前版本修复与科学重构；修改后重审实际题包并检查新捷径。
5. 盲解低分时区分真实难度、不可解、公开信息缺失、评价问题与平台故障；低分不单独证明困难或价值。
6. 新旧审核都保留，不改写历史；审核只对其绑定的字节与依据有效。

### 4.6 AGENTS.md 中与总流程相关的要求

1. 出题与科学迭代按实时研究与追问执行，过程随发生写入记录并展示，事后整理的问答不能替代。
2. 工具故障使流程无法推进时，记录故障并修复或换用能保留真实交互与证据的执行方式，继续原目标；故障例外不把必经流程变为可选。
3. 程序管理记录顺序、文件、历史、证据归属和用户明确的验证约束；科学判断由 Agent 依据目标、材料和绑定 Skill 作出；不统一要求参考解、baseline 复现、双代理或固定实验数量。
4. 历史任务按原始证据解释，不补造实时过程；作者上下文不能作为盲解证据。
5. 上下文读取按开销指导使用短收据、按编号查历史、按需读取，不以反复展开全文当作遵循规范。

---

## 5. 隔离测试方案：用固定输入单独运行 Stage08

### 5.1 固定输入夹具（手工构造，不依赖前序阶段）

建立一个最小任务目录 TASK，包含：
- inputs/input-manifest.json：status=ready，task_id、question_id（如 q1），current_package = {root: artifacts/q1/v1/problems, sha256: 该目录包摘要}。
- inputs/question-config.json：task_id、question_id、execution = {mode: author-only 或 author-and-validate, question_type: optimization}，validation = {workflow: research-loop-v2, analysis_threshold: 0.6, hint_enabled: false}。冻结场景不设 research_process 且不建 journal（走历史路径）或建完整 journal（走实时路径，夹具较复杂，建议历史路径）。
- 历史冻结路径：inputs/authoring-loop/state.json 含 rounds 列表（最后一轮含编号、review={decision: accept, text: …}、digest、brief），以及对应 round-N/package 快照与 brief 文件（快照摘要须与记录一致）。
- 发布路径：artifacts/q1/v1/trace/validation/decision.json = {action: blind_resisted, package_sha256: 源包摘要, task_config_sha256: 配置规范 JSON 摘要, question_id, task_id}。
- 源题包 artifacts/q1/v1/problems/：instruction.md、task.toml（含 [task] 与 name）、environment/resources.yaml、environment/resource.json（schema_version 1，resources 至少一项五字段齐全）、tests/test.sh（可执行），可选其他数据文件。
- inputs/materials/ 若干材料；artifacts/q1/v1/trace/ 若干文件；artifacts/q1/v1/changelog/ 可为空。
- 候选目录：源包副本 + 编辑后的 instruction.md、新增 instruction_ch.md、instruction_en.md、interpretation.md（固定文本）。
- inputs/publish/editorial-review.json：decision=accept，两摘要，两审阅正文。

固定时间：为可对比，需在新系统中注入固定"当前时间"，或对比时忽略 frozen_at/published_at。

### 5.2 运行步骤

1. prepare（或 freeze-prepare）→ 对比 agent-context.json（去掉 stage_skill.root/digest 与绝对路径后逐字段对比）和命令输出 JSON。
2. 计算候选摘要并写 editorial-review.json（摘要须在候选最终定稿后计算）。
3. finalize（或 freeze）→ 对比输出与产物。
4. 再次运行同一命令（幂等）→ 应成功、delivery_sha256 不变。

### 5.3 可逐项对比的产出

1. 命令标准输出 JSON（键集合、ready/prepared、signal、delivery_sha256）与退出码（成功 0，失败 2 且输出 ready=false 与错误消息）。
2. agent-context.json 各字段（mode、source_package、source_package_sha256、source_revision、terminal_validation、delivery_layout、interpretation_file、required_*、instruction 文本）。
3. 包摘要算法：对同一目录两系统给出相同 source_package_sha256、package_sha256。
4. 目录摘要算法：delivery_sha256 一致（含空目录行为）。
5. 交付目录树：根下恰为 problem、source_materials、trace；problem 中逐文件字节等于候选；source_materials 等于 inputs/materials 子项；trace 等于 vN/trace 子项（时点为交付前）。
6. trace/final/{publish|freeze}.json 与 changelog 同名文件内容（除时间戳）；language_files 摘要；editorial 摘要（path、审阅文件 sha256、review 原文）。
7. input-manifest.json：新增 final_publication / final_freeze，manifest_sha256 按规则重算，current_package 不变。
8. 实时研究场景：vN/trace/research-process.json 与 journal 一致。

### 5.4 负向用例（每条应失败且错误语义一致，产物不变）

- manifest status 非 ready；question_id 不安全；package root 不符合 vN/problems 模式；包摘要与 manifest 不符；任务目录或路径含符号链接。
- 发布：decision.json 缺失 / action 非 blind_resisted / package_sha256 不符 / task_config_sha256 不符（修改配置任一字段）/ question_id 或 task_id 不符；协议无效（hint_enabled=true、workflow 不对、阈值越界）。
- 冻结：execution.mode 非 author-only；历史路径 state.json 缺失；快照被改。
- agent-context 过期：prepare 后改源包、换输出目录、用 prepare 生成却执行 freeze（mode 不符）。
- editorial：候选改动非可编辑文件（如 task.toml、tests 下文件）、新增或删除文件；四个文本文件缺失/空白/非 UTF-8；decision=rewrite；两摘要任一不符（审阅后又改候选）；审阅正文为空；源包缺 resource.json 时候选补录但无 resource_addition_review；源包已有 resource.json 而候选改动它。
- 结构：缺任一必需文件/目录；resource.json 字段缺失或 schema_version 非 1；存在 high/medium/midium/miduem/low；task.toml 无 [task] 或 name；test.sh 不可执行。
- 交付：输出路径是文件或链接；输出路径已含不同内容（应拒绝且不覆盖）。
- 正向补充：源包缺 resource.json，候选补录且给出 resource_addition_review → 成功。

### 5.5 不可由程序对比的部分

题面改写质量、双语等价、interpretation 内容、两项审阅正文的充分性，以及整题科学审核结论，均为 Agent 判断，只能用人工或评审 Agent 对比，不应纳入逐字节比对。
