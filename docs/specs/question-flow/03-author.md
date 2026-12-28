# Stage03 初版题包 —— 行为规格（独立重写用）

> 计划任务另需对照、构建收据、评分样例与 terminal-v1 检查，见 `09-validation-plans.md` §3。

参考系统：/mdata/lijichen/（只读）。本文件只描述行为，不含代码。所有"路径"均为相对任务目录（task_dir）的路径，除非特别说明为绝对路径。
覆盖来源：taskforge_author/，《stage03》、external-resources.md、review-dialogue.md、review-questions.json、scientific-question-quality.md、authoring-quality-repair.md，README.md Stage03 段，skillbank/*/*/stages/author.md；并读取了被调用的依赖 实现（generic_references）、实现（require/snapshot/review/reassess）、实现，以及 Stage01 中产生输入字段的 实现。

---

## 1. 阶段目的与位置

1.1 目的：把 Stage02 产出的设计简报（QuestionDesignBrief.json / .md）实现为一个**完整、可独立作答、可独立评分**的初版 Harbor 题包，并完成作者侧整题审核；程序只负责"交接"（固定输入、绑定摘要、结构检查、复制到唯一位置、写回 manifest），不做科学判断。

1.2 位置：Stage01（输入与环境就绪）→ Stage02（科学研究与设计简报）→ **Stage03（初版题包与整题审核）** → 依执行范围分流：
- 执行范围"只出题"（author-only）：Stage03 交付后进入 Stage08 冻结；未验证事项如实说明。
- "出题并验证"（author-and-validate）：进入 Stage04 隔离限时盲解。
- "复评现有题包"（validate-only）：Stage03 对 Stage01 复制的只读源包快照做结构交接（必要时在工作副本上修复），之后进入 Stage04。


1.3 本阶段**只有一个初版题包**：目的地固定为 artifacts/<question_id>/v1/problems/，没有难度子目录，不拆分难度变体。

1.4 "结构 ready 不等于科学接受"：finalize 返回 ready 仅表示程序交接完成。

---

## 2. 输入

### 2.1 前置文件（全部位于 task_dir 内）

| 路径 | 来源 | 本阶段读取/要求 |
| --- | --- | --- |
| inputs/input-manifest.json | Stage01 finalize | 必须是普通文件（非符号链接）、可解析 JSON 对象，且 status 等于 "ready"。读取 task_id、question_id（作为后备），finalize 时会被改写（见 3.4）。Stage01 写入的其余字段：schema_version=1、execution、requirements、validation、researcher、files、file_sha256、source_package、artifacts{revision_root, problems, trace, changelog}、manifest_sha256。 |
| inputs/question-config.json | Stage01 prepare | 必须是普通文件、JSON 对象；必须有 execution 对象且 execution.question_type 为字符串。读取字段：task_id、question_id、execution.question_type、execution.profile（缺省视为 "default"）、execution.mode（"author-only" / "author-and-validate" / "validate-only"）、materials（数组，元素含 source/stored/files）、source_package（validate-only 时为对象 {source, stored="inputs/source-package", files}，否则 null）、research_process（新任务由 Stage01 固定写 "live-inquiry-v1"）。其余 Stage01 字段（schema_version、requirements、validation、researcher、brief、skillbank{root, manifest, sha256}）本阶段代码不读取，但其文件字节进入实时研究的依据摘要。 |
| skillbank/ | Stage01 复制（每个题型 Skill 来源放入 skillbank/NNN-<源目录名>/，并写 skillbank/manifest.json） | 必须是真实目录（非符号链接），且递归至少含一个非符号链接的普通文件；内容对代码是"不透明"的，不解析其布局。 |
| inputs/skillbank-manifest.json（可选）或 skillbank/manifest.json（可选） | Stage01 | 用于计算 skill_digest：优先取前者的文件 SHA-256；不存在则取后者；都不存在则 skill_digest 为 null。 |
| inputs/brief/QuestionDesignBrief.json | Stage02 | 必须为普通文件；内容不解析。 |
| inputs/brief/QuestionDesignBrief.md | Stage02 | 必须为普通文件；内容不解析。 |
| inputs/research-process/journal.json | Stage02 及实时研究工具 | 若"实时研究必需"（见 2.3），brief 阶段的研究运行必须已完成并绑定这两份 Brief 的当前字节；author 阶段的运行由本阶段 prepare 建立/续接。 |
| inputs/authoring-loop/state.json（可选，旧式访谈/审核状态） | taskforge_research 旧工具 | 仅在存在时于 finalize 中做字节完整性核对（见 4.3）。 |
| inputs/materials/ | Stage01 | 代码不直接校验；其目录摘要进入实时研究依据；agent-context 只列出 materials[].stored 路径。 |
| inputs/source-package/ | Stage01（仅 validate-only） | 必须是真实目录；只读快照。 |

### 2.2 命令参数（"请求字段"）与校验

- prepare：唯一参数 task_dir（必填）。校验：task_dir 本身不能是符号链接；解析为绝对路径后必须是已存在目录，否则拒绝"task directory is missing or invalid"。
- finalize：参数 task_dir（必填，同上校验）与 package_dir（必填，Agent 写好的候选题包目录）。package_dir 不能是符号链接，解析后须为已存在目录，否则拒绝"initial package source must be an existing regular directory"。
- 两者都会重新执行 Stage01 前置校验与 Brief 校验，finalize 不依赖 prepare 写过 agent-context.json（但若实时研究必需，author 研究运行只有 prepare 才会建立，所以实际上必须先 prepare）。

### 2.3 "实时研究必需"的判定

当 question-config.json 的 research_process 等于 "live-inquiry-v1"，**或** inputs/research-process/journal.json 已存在时，视为必需；否则视为旧任务（legacy），跳过所有实时研究门。

### 2.4 agent-context.json（prepare 产出，供作者 Agent 读取的全部字段）

写入位置：inputs/author/agent-context.json。编码：UTF-8 JSON，2 空格缩进、键名排序、保留非 ASCII 字符、末尾换行；先写同目录临时文件 ".agent-context.json.tmp" 再原子替换。字段：

| 字段 | 值与来源 |
| --- | --- |
| schema_version | 常量 1 |
| stage | 常量 "author" |
| generic_references | 对象，四个**绝对路径**：scientific_quality → 《scientific-question-quality》；external_resources → 《external-resources》；interview → 《research-interview》；review → 《review-dialogue》（相对参考系统根目录） |
| task_id | config.task_id，缺省取 manifest.task_id（可能为 null） |
| question_id | config.question_id，缺省取 manifest.question_id |
| question_type | config.execution.question_type |
| profile | config.execution.profile，缺省 "default" |
| brief | 对象 {json: "inputs/brief/QuestionDesignBrief.json", markdown: "inputs/brief/QuestionDesignBrief.md"}（相对 task_dir） |
| materials | config.materials 中每个对象元素的 stored 字符串列表（非对象或 stored 非字符串的元素被忽略；无 materials 时为空列表） |
| source_package | 非 validate-only：null；validate-only：{path: 源包相对 task_dir 路径, source: config.source_package.source（原始来源，可能为任意值）, sha256: 源包目录摘要（算法见 3.3）, immutable_snapshot: true} |
| skill_root | 常量字符串 "skillbank" |
| skill_digest | 见 2.1 skillbank manifest 规则（十六进制 SHA-256 或 null） |
| question_skill | {root: "skillbank", digest: 同 skill_digest} |
| stage_skill | {root: 本阶段内置 Skill 目录的绝对路径（taskforge_author/skill）, digest: 该目录的目录摘要（算法见 3.3）} |
| common_specs | {instruction: {path: skill/instruction-authoring-standard-v1.md 绝对路径, sha256: 文件 SHA-256}, artifact: {path: skill/artifact-contract-v1.md 绝对路径, sha256: 文件 SHA-256}} |
| authoring_focus | 常量：{background: {required: true, same_instruction_file: true, source_grounded: true, must_not_contain: ["answer mapping", "method recommendation", "solver steps", "hidden grader labels"]}} |
| package_destination | "artifacts/<question_id>/v1/problems"（相对 task_dir，question_id 取自 config） |
| required_package_paths | 常量列表（顺序固定）：instruction.md、task.toml、environment、environment/resources.yaml、environment/resource.json、tests、tests/test.sh |
| required_package_directories | 常量列表：environment、tests |
| review_protocol | 《review-dialogue》 的绝对路径 |
| instruction | 常量英文指令文本（逐字，作为字段值而非代码）："Read the stage Skill, shared quality requirements, bound question-type definition, Brief and sources. Deliver a complete standalone scientific package with consistent resources and evaluation. Write for a scientifically literate reader unfamiliar with this specialty, following the shared background guidance: develop the Brief research setting into an understandable statement and explain necessary terms on first use, while preserving scientific difficulty and solver freedom. The main agent chooses investigation, reproduction, reference solutions and review methods according to the user request and Skill. Live inquiry is required for new tasks: ask, investigate, answer and review in order, deciding follow-ups from the evidence. Final review must inspect the actual package; finish with its path. Legacy dialogue tools are optional aids; there is no authoring review cap or Oracle prerequisite. Explain changes to research claims and preserve truthful evidence. Structural ready is not scientific acceptance." |
| research_process | 实时研究 prepare 的回执：不必需时为 {required: false, legacy: true}；必需时为 {required: true, protocol: "live-inquiry-v1", run_id: <UUID>, stage: "author", journal: "inputs/research-process/journal.json", progress_page: "<task_dir 绝对路径>/出题过程.html", next: "research ask, dispatch, actual host call, bind, investigate, complete, then controller review; follow up as needed"} |

注意：agent-context 中未出现 required_package_paths 之外的可选项（solution/solve.sh 不在其中）。

---

## 3. 输出

### 3.1 题包目录结构（Agent 产出、finalize 复制）

Agent 在**任务目录内**的一个工作目录（package_dir）写完整候选，再由 finalize 复制到 artifacts/<question_id>/v1/problems/。要求（程序检查 = 【程序】；仅对 Agent 的要求 = 【Agent】）：

- instruction.md【程序：存在且为普通文件】【Agent：完整题面，详见第 5 节；必须含独立、可溯源的"题目背景/Problem background"小节，与题面其余部分在同一次写作中生成，不得含推荐方法、答案映射、求解步骤、隐藏评分标签；必须说明目标、输入、输出、约束、可验证验收标准，并指向 resource.json 与 resources.yaml；不得泄漏隐藏数据、阈值、参考值或标准答案实现】。
- task.toml【程序：可解析 TOML 且满足 4.5 全部条件】【Agent：必须声明 [task].name（组织/题目格式）、可拉取的不可变预构建镜像、真实绝对工作目录、资源上限、Agent/Verifier 超时；顶层 name 不会被当作题目名；Harbor-LBG 使用 schema_version = "1.3"；[agent].timeout_sec 是 Researcher 执行阶段墙钟上限，必须在执行前锁定，不是出题时限；metadata.target_solution_time_sec 如存在只是解题目标元数据，不进入 Brief、不参与出题约束、不要求小于 agent 时限；平台只校验实际执行上限的安全范围，不把 1800/3600/7200 写死为唯一合法值；必须有 [verifier] environment_mode = "separate" 与 timeout_sec；top-level artifacts 列表，source 为题面约定的实际答案目录（绝对路径），destination 为相对名；artifacts 整目录收集，不允许排除提交文件或覆盖评分器路径；不声明 /logs/artifacts（这是 Harbor verifier 运行时发布目录，不属于题包输入或提交物，也不为 regrade 创建它）】。
- environment/【程序：存在且为目录】【Agent：Agent（解题者）可见的初始工作目录，唯一公开文件装载源；不得含 Dockerfile、Compose、标准答案、检查器、隐藏参考、提示或凭证】。
- environment/resources.yaml【程序：存在且为普通文件，内容不解析】【Agent：完整声明捆绑、外部、预安装资源（记录装载状态：外部获取/已捆绑/已预装）；凭证只能引用环境变量名；不得与 resource.json 矛盾；列出不代表已安装；不得含密码、令牌、私有评分数据】。
- environment/resource.json【程序：见 4.4】：UTF-8 JSON 对象，schema_version 为整数 1，resources 为数组（无外部资源时为空数组）；每条记录为对象且以下五个字段均为去除空白后非空的字符串：name（真实名称）、source（官方地址/原作者仓库/论文定位等准确来源）、usage（本题用途、是否必须使用、相关用法文档与输入输出说明）、conditions（影响结果的适用条件、必要版本参数及与原研究差异）、access（获取方式、安装或运行文档、已知权限/许可/资源限制）。可附加 version、documentation、verification 等字段；依据不足时标明未知及影响，不得虚构版本或验证结果；具体安装命令非必填；使用说明可写在其他公开文件中并从条目引用。必须放在 environment/ 下（最终交付路径 problem/environment/resource.json），只放题包根目录会漏装。
- tests/【程序：存在且为目录】【Agent：仅送入独立评分沙盒】。
- tests/test.sh【程序：存在且为普通文件；不检查可执行位、不运行】【Agent：成功和失败路径都输出有限 reward；评价科学结果而非某个固定实现；无作者参考解时仍须用已知性质样例、无效提交和边界案例校准 grader（这些不是目标题参考答案）；区分无效提交、结果不佳与环境故障】。
- solution/solve.sh【可选，程序不检查】：仅供出题侧 Oracle 使用；若提供，须真实说明来源、公开输入依赖及验证范围；只能使用公开科学输入。
- 其他任意文件允许存在（整树复制）；整树内任何位置不得有符号链接。
- 预构建镜像必须是不含本题评分器、答案、私有数据的干净基础环境；不接受题包内 Dockerfile/Compose；不得把完整题包或个人存储挂载到解题沙盒。

### 3.2 记录文件（本阶段写入的全部文件）

prepare：
- inputs/author/agent-context.json（见 2.4）。
- 实时研究必需时：inputs/research-process/journal.json 可能新增 author 运行（含 "started" 事件），重新渲染 <task_dir>/出题过程.html；创建锁文件 inputs/experience/.record.lock。

finalize（成功时）：
- artifacts/<question_id>/v1/problems/：候选题包整树副本（替换原有内容）。
- artifacts/<question_id>/v1/trace/research-process.json：实时研究必需时，把**完整** journal（所有运行）原样写入；否则不写。
- inputs/input-manifest.json：改写（见 3.4）。

### 3.3 摘要计算（可逐字节复现）

- 文件摘要：文件原始字节的 SHA-256 十六进制小写。
- 目录摘要（"package digest"，本阶段用于 initial_package.sha256、stage_skill.digest、source_package.sha256）：对目录递归下所有普通文件，按相对 POSIX 路径排序；**排除**路径中含 "__pycache__" 段或扩展名为 ".pyc" 的文件；对每个文件依次喂入"相对路径的 UTF-8 字节 + 一个 0x00 字节 + 文件全部字节 + 一个 0x00 字节"，最终 SHA-256。目录本身、空目录不参与。计算前拒绝根或任一后代为符号链接。Tack 中已发布的题包在各阶段都用这一种摘要；旧任务里按全部文件计算的摘要仍能通过核对。
- 注意差异：实时研究模块的目录摘要算法相同但**不排除** 实现c；它用于 finish 交付物与 finalize 时的比对（见 4.3）。
- JSON 摘要（manifest_sha256）：把 JSON 值按"键排序、紧凑分隔符（逗号、冒号无空格）、保留非 ASCII"序列化为 UTF-8，再 SHA-256。

### 3.4 finalize 行为（按顺序）

1. 校验 task_dir；执行 Stage01 前置校验（4.1）；执行 Brief 校验（4.2，含 brief 阶段实时研究门）。
2. 计算内置 Stage Skill 目录及其摘要。
3. 校验 package_dir 为真实目录。
4. 旧式访谈状态核对（4.3a）。
5. author 阶段实时研究门（4.3b），以 package_dir 作为交付物、以两份 Brief 的当前 SHA-256 作为依据输入。
6. 必需路径检查（4.4a）、resource.json 结构检查（4.4b）、task.toml 运行合同检查（4.5）。
7. 复制：目的地为 task_dir/artifacts/<config.question_id>/v1/problems（question_id 须为安全路径成分）；若源与目的地相同或目的地位于源之内 → 拒绝"overlap"；源树有符号链接 → 拒绝；在目的地父目录下建临时目录，整树复制（保留时间戳/权限元数据），删除已存在的目的地（文件、链接或目录），再把暂存树原子改名为目的地；临时目录总被清理。
8. 对目的地再次做必需路径检查。
9. 若实时研究必需：把完整 journal 写到 artifacts/<question_id>/v1/trace/research-process.json（JSON，2 空格缩进、键排序、保留非 ASCII、末尾换行、原子写）。
10. 改写 manifest：在原 manifest 基础上新增/覆盖 initial_package 对象：
    - root："artifacts/<question_id>/v1/problems"
    - sha256：目的地目录摘要（3.3 算法，排除 pycache）
    - brief_json_sha256、brief_markdown_sha256：两份 Brief 文件摘要
    - skill：{root: "skillbank", digest: skill_digest, loaded_for_stage: "author"}
    - stage_skill：{root: 内置 Stage Skill 绝对路径, digest: 其目录摘要}
    - difficulty_layout：常量 "none-at-initial-authoring"
    - research_process：实时研究门的回执（不必需时为 null；必需时为 {protocol: "live-inquiry-v1", stage: "author", run_id, journal: "inputs/research-process/journal.json", head: 该运行最后一个事件的 sha256, finished_at: finished 事件时间}）
    并设置 updated_at 为当前 UTC 时间 ISO-8601（带 +00:00）；删除旧 manifest_sha256 后对整个对象计算 JSON 摘要写回 manifest_sha256；status 保持 "ready"（单一 ready 状态）。写法同 agent-context（临时文件 ".input-manifest.json.tmp" 原子替换）。
11. 返回（stdout，JSON，2 空格缩进，键排序，保留非 ASCII）：{ready: true, task_dir: 绝对路径, package: 目的地绝对路径, package_sha256, manifest: manifest 绝对路径, question_type}。

重复 finalize：允许；每次整体替换目的地、刷新 initial_package 与 updated_at。

### 3.5 prepare 返回值

stdout JSON：{prepared: true, task_dir, context: agent-context 绝对路径, question_type, skill_root: "<task_dir>/skillbank" 绝对路径, skill_digest, stage_skill_root, stage_skill_digest, common_specs, package_destination: 目的地绝对路径, required_package_paths, required_package_directories, source_package（同 2.4）, next: "conduct live inquiry while authoring in the task; review and finish against the actual package, then finalize"}。prepare 可重复调用；实时研究依据未变时续接原运行，不清空历史。

### 3.6 validate-only 行为

- prepare：要求 config.source_package 为对象且 stored 为字符串，否则拒绝"validate-only task has no source package handoff"；task_dir/stored 必须为真实目录；在 agent-context.source_package 中记录路径、来源、目录摘要和 immutable_snapshot=true。
- 规则（Agent 侧）：inputs/source-package 保持只读；若源包不能通过结构检查，Agent 在 inputs/source-package **之外**复制工作副本修复后 finalize；快照不变；不创建难度变体；按既有目录合同 finalize。
- finalize 本身不区分模式：同样要求 package_dir（可直接传源包快照路径，此时源≠目的地，允许）；实时研究门仍按 2.3 判定。程序**不**在 finalize 时复核源包快照是否被改动。
- Stage04 在 finalize 返回 ready 后开始。

---

## 4. 程序检查与拒绝条件（逐条）

所有拒绝在 CLI 中统一表现为：stdout 打印 {ready: false, error: <消息>}（2 空格缩进），退出码 2——前提是异常属于"阶段错误"或操作系统 I/O 错误。其他异常类型（见 4.7）以未捕获异常退出。

### 4.1 Stage01 前置（prepare 与 finalize 都做）
1. task_dir 是符号链接，或解析后不是目录 → "task directory is missing or invalid: <path>"。
2. inputs/input-manifest.json 是符号链接或不是普通文件 → "input manifest must be an existing regular file: <path>"。
3. 该文件非 UTF-8 / 非法 JSON / 读失败 → "invalid JSON: <path>"。
4. manifest 不是对象或 status ≠ "ready" → "Stage 01 input manifest must have status=ready"。
5. inputs/question-config.json 不是普通文件 → "question config must be an existing regular file: …"；非法 JSON → "invalid JSON: …"；不是对象 → "question config must be a JSON object"。
6. execution 不是对象或 execution.question_type 不是字符串 → "question config has no question_type"。
7. question_id（config 优先，缺省取 manifest）不是字符串或不匹配"首字符为字母数字，其余为字母数字、点、下划线、连字符"的完整匹配 → "question_id is not a safe path component"。
8. skillbank 是符号链接或不是目录 → "the Stage 01 Skill snapshot directory is missing"；其中无任何非符号链接普通文件 → "the Stage 01 Skill snapshot is empty"。

### 4.2 Brief 前置（prepare 与 finalize 都做）
9. inputs/brief/QuestionDesignBrief.json、QuestionDesignBrief.md 任一不是普通文件 → "<文件名> must be an existing regular file: …"。
10. 实时研究必需时，brief 阶段门（同 4.3b 规则，stage=brief，交付物为两份 Brief 文件，依据输入沿用该运行原记录的输入）：无 brief 运行或未完成 → "brief requires live inquiry before handoff; Markdown or empty legacy interview is not evidence"；运行不是 native-turns-v1 执行模式 → "self-recorded historical inquiry cannot satisfy real-turn handoff; prepare and investigate again"；任一回答事件无法对应真实完成的研究轮次或文本不一致 → "answer requires an actual completed research turn; prose is not execution" / "recorded answer differs from its actual research completion"；仍有活动轮次 → "research turn is still active"；依据（question-config.json 文件摘要、skillbank 目录摘要、inputs/materials 目录摘要、记录的输入）改变 → "inquiry basis changed; prepare and investigate affected claims"；任一 Brief 文件的当前摘要不等于 finished 事件绑定的任一同类（文件）交付物摘要 → "deliverable changed after inquiry review; reopen and review the affected work"；journal 协议不符 → "unsupported inquiry journal"；事件链被改（编号、前驱哈希、自身哈希不符）→ "inquiry event history changed"。这些均包装为阶段错误（退出码 2）。

### 4.3 finalize 研究/审核门
11. （a）旧式访谈状态 inputs/authoring-loop/state.json 存在时：inputs 或 inputs/authoring-loop 是符号链接 → "linked state directory"；state.json 是符号链接 → "linked state file"；对每个已快照审核轮次，归档包 inputs/authoring-loop/round-N/package 的摘要（该模块自有算法：每个文件 相对路径→SHA-256 的映射，按键排序 JSON 序列化后再 SHA-256；空包或含符号链接拒绝）与记录不符 → "reviewed snapshot was modified"；归档 brief 副本缺失或摘要不符 → "archived review basis was modified"；若有原生执行存储，则逐轮核对执行凭据（细节属实时研究/原生证据规格）。此门**不**要求任何审核存在、不要求 accept、不限审核次数。
12. （b）实时研究必需时，author 阶段门：规则同第 10 条，stage=author，依据输入为 {brief_json: Brief JSON 当前摘要, brief_markdown: Brief MD 当前摘要}，交付物为 package_dir。额外：package_dir 必须在 task_dir 之内，否则 "inquiry evidence and deliverables must be inside the task"；package_dir 的目录摘要（3.3 算法；旧记录按全部文件计算的摘要也接受）须与 author 运行 finished 事件中某个 kind=directory 的交付物摘要相等，否则 "deliverable changed after inquiry review; …"。
   

### 4.4 题包结构
13. （a）必需路径（按 2.4 列表顺序逐一检查，第一处失败即报）：路径为符号链接或不存在 → "initial package is missing required path: <相对路径>"；应为目录（environment、tests）却不是 → "initial package path must be a directory: <p>"；应为文件却不是普通文件 → "initial package required path is invalid: <p>"。
14. （b）resource.json：environment 是符号链接、resource.json 是符号链接或不是普通文件 → "environment/resource.json must be a regular public file; see 《external-resources》"；非 UTF-8 或非法 JSON → "… must contain readable UTF-8 JSON"；不是对象，或 schema_version 不是整数类型（布尔值、浮点 1.0 都不算）或不等于 1 → "… requires schema_version=1"；resources 不是数组 → "… requires a resources array (empty when none are used)"；某条不是对象 → "…: resources[i] must be an object"；某条的 name/source/usage/conditions/access（按此顺序）不是字符串或去空白后为空 → "…: resources[i].<field> must be a nonempty string"。不检查地址真实性、内容充分性、不联网、不安装。

### 4.5 task.toml 运行合同（每条失败消息均以 "; repair the external package" 结尾）
15. 读取失败、非 UTF-8 或非法 TOML → "task.toml is not valid TOML; …"。（Python ≥3.11 用标准 TOML 解析；3.10 有一个子集回退解析器，行为可能不同——重写时以标准 TOML 语义为准。）
16. 顶层 schema_version 不是**字符串** "1.3" → 拒绝。
17. [task] 不是表，或 [task].name 不是字符串，或不完全匹配"一个或多个非斜杠非空白字符 / 一个或多个非斜杠非空白字符"（恰好一个斜杠）→ "requires [task].name in organization/name form"。
18. [environment] 不是表 → 拒绝。
19. environment.workdir 不是以 "/" 开头的字符串 → "must be absolute"。
20. environment.docker_image 不满足"版本化镜像"→ 拒绝。版本化判定：非空字符串、不含任何空白；若含 "@"，以最后一个 "@" 切分，前半非空且后半恰为 "sha256:" 加 64 个十六进制字符（大小写均可）；否则取最后一个 "/" 之后的部分，须以最后一个 ":" 切成非空名称与非空标签，且标签不等于 "latest"（区分大小写；例如 "image:v1" 通过，"host:5000/img" 不通过）。
21. [agent] 不是表 → 拒绝；agent.timeout_sec 不是正整数（布尔不算整数，浮点不行，≤0 不行）→ "agent.timeout_sec must be a positive integer"。不检查上限。
22. [verifier] 不是表 → 拒绝；verifier.environment_mode ≠ "separate" → 拒绝；verifier.timeout_sec 不是正整数 → 拒绝。
23. **顶层** artifacts 不是非空数组 → "requires a non-empty top-level artifacts list"。
24. 任一 artifacts[i] 不是对象，或 source 不是以 "/" 开头的字符串，或 destination 不是字符串、去空白后为空、以 "/" 开头、等于 "."、或任一路径段为 ".." → "artifacts[i] must declare an absolute source and relative destination"。
不检查：资源上限、metadata、镜像是否可拉取、artifacts 的 source 是否与题面一致、其他字段。

### 4.6 复制
25. 源与目的地相同或目的地在源之内 → "initial package source and destination overlap"。
26. 源树（含根）有任何符号链接 → "symlinks are not allowed in the initial package: <path>"。
27. 复制后目的地缺必需路径 → 同第 13 条消息。

### 4.7 实现层面的未捕获异常（未确定是否为有意行为）
- prepare 中 author 实时研究 prepare 抛出的研究错误（如 journal 被篡改、协议不符）未被包装为阶段错误，会以未处理异常退出（退出码非 2，无 JSON）。见 实现与 实现。
- 任务内路径解析（拒绝 ".."、绝对路径或符号链接成分）抛出的 ResearchWorkflowError 与旧式 state.json JSON 解析错误，在 finalize 中也未被包装。重写时建议统一映射为 {ready:false} 退出码 2，但与参考实现对比时这些用例会不一致，应排除或单独记录。

### 4.8 程序明确**不**检查的内容
instruction.md 内容（包括"题目背景"小节是否存在、四问是否回答、是否泄露）、resources.yaml 内容、resource.json 条目真实性、tests/test.sh 能否运行或输出、solution 存在与否及正确性、任何科学字段、题目是否正确/可解/困难/可发布、审核次数、问题清单、Oracle 开关（旧 require_author_oracle 字段兼容读取但不控制验收；旧 max_reviews/max_author_reviews 及周期字段无执行限制）。

---

## 5. 给 Agent 的全部要求

（以下逐条复述；括号内为来源文件与行号。）

### 5.1 阶段 Skill
1. 新任务按实时研究与追问协议逐次记录提问、调查、回答和复核，按实际缺口追问；问题与次数由 Agent 决定。研究与修改同时推进，最终复核读取实际产物，不能事后补写问答（8 行）。
2. 读取 agent-context.json 指向的 Brief、材料、题型 Skill 和共用契约。必读：通用题面规范、科研真实性与运行限制、题包契约。通用规范 = 所有题都要满足；题型 Skill = 本题型希望的任务和结果（11 行）。
3. 交付：在当前任务目录中完成 instruction.md、公开资源、运行环境和独立评价。题面讲清背景与任务；材料足以独立作答；实际评价与题面相符。需要哪些算法、实验、复现、参考解，依据题型、任务合同和用户范围判断（15 行）。
4. 题面作为独立成品按"阅读结构"组织，不沿用研究记录顺序。实现与题面可交替完善；交接前从读者角度重新通读实际正文，检查章节层次、术语解释、背景到任务的衔接（17 行）。
5. Brief 的重要结论应影响题目设计；检查研究对象、任务目标、条件和评价是否保留这些结论。设计改变时记录改了什么、为什么、来源依据。研究目标实质变化时按 Stage02 要求更新设计和背景审核；不能用旧审核接受新研究目标（17 行，原文中此处含字面 "\n\n" 转义字符，属源文件瑕疵）。
6. 调查、计算、写作、实现方式由 Agent 决定。准备资源时发现条件缺失应补充或如实报告；不能为方便运行悄悄降低用户要求。使用合成数据时说明保留了哪些研究条件、结果能解释什么（19 行）。
7. 涉及外部软件、算法或仓库：读外部资源规范，在公开目录写 resource.json，说明来源、用法、科研条件。安装、复现与求解由解题侧完成，不要求作者预先准备所有工具；公开与私有评价都不能用简化替身冒充指定工具（21 行）。
8. 审核：依据通用要求和题型定义审核**实际完整题包**。先直接读题面判断任务是否清楚、值得做，再检查资源、评价和作者理由是否支持。指出正文具体位置与缺口；术语密集、背景薄弱或任务难定位时修订成品后再审。作者记录中的解释、文件齐全、实现测试通过、诚实披露局限都不能代替成品判断（25 行）。
9. 主控自主选择成品审核方法；旧 taskforge_research 访谈是可选辅助；实时研究过程仍须完成；可参考逐问审核。程序只检查过程先后与产物归属，不按固定问题、追问次数或科学关键词决定质量；主控仍须依 Skill 判断科学质量。作者侧检查与评价器校准不能冒充盲解结果或难度验证（27 行）。
10. 只出题时完成作者交付即止，未验证事项如实说明；启动盲解或发布以用户范围为准。现有任务在同一目录迭代，保留必要历史，不生成多套并列最终目录（29 行）。
11. 按进度页规则：研究开始前提供浏览器预览入口并请求打开；未确认渲染或预览故障如实记录，继续研究与交付，不等待用户确认；本地 .html 路径只作为可下载产物。
12. validate-only 下 inputs/source-package 只读；修订用工作副本，按既有目录合同 finalize，不创建难度变体（33 行）。

### 5.2 通用题面规范（instruction-authoring-standard-v1.md）
适用所有科学题；题型差异由题型 Skill 引导；通用内容要求不能被设计自由免除（3 行）。

背景与任务：
13. 写作对象：有基本科学素养但不熟悉该细分领域的读者。把 Brief 研究场景转成可独立阅读的背景：先解释对象、场景与实际目标，再引出困难和本题任务；术语解释深度以理解本题为准（7 行）。
14. 背景回答"背景四问"：研究问题、研究价值、已有研究、研究卡点；读者只看题面就应能理解这四点及其与任务的关系（9 行）。
15. 关键事实与卡点有可定位来源，区分已知结论、作者设定、待研究问题。材料缺少某结果≠领域未解决；方法名称清单≠已有研究综述。可保留必要公开论文引用；**内部路径、任务编号和私有信息不进入题面**（11 行）。
16. 任务目标面向人描述：从卡点引出要完成的科学任务，说明结果能回答什么问题、在什么条件下成立；读者无需看程序接口也能理解为何值得做。算法路线由解题者探索；公开必要条件与既有方法，**不泄露目标答案或预设唯一路线**（13 行）。

阅读结构：
17. 题面是解题者阅读入口；按内容设置可辨识的章节与小节，使读者能找到：研究背景、具体任务、已知条件与资源、约束、提交要求、评价方式。可合理合并或按题型调整，不规定统一标题、顺序或数量；长题面须有清楚层次，不能压成连续高密度段落（17 行）。
18. 先讲清科学场景与问题，再在相应位置展开条件、公式、接口。术语首次出现时解释；公式前说明用途。长技术定义可指向公开附件，但题面本身要让人理解核心任务、关键限制与成功含义。读者无需阅读作者问答、实现代码或 interpretation 即能弄懂题意（19 行）。
19. 从解题者需要出发重新编排成品，不把 Brief、实现契约和审核答复直接拼接成正文。作者迭代、修错理由、验证状态保存在 trace；影响作答、评价或结果解释的边界以清楚条件留在题面。按信息用途安排内容，不以增加免责声明代替解释（21 行）。

提交与评价：
20. 程序入口、命令、路径、JSON schema、单位、范围、容差、预算、随机性、输出文件、评分公式放在提交与评价部分。题面、数据、评价器一致；资源与数据依赖充分公开，使解题者能独立作答（25 行）。
21. 涉及外部工具：题面指向公开 resource.json，按资源规范交代来源、用法、必要条件；区分指定工具与可选参考方法；工具安装和具体解法由解题者安排（27 行）。
22. 评价重算可核验的科学结果，区分无效提交、结果不佳和环境故障。科学论证由 Agent 审阅；文件齐全、自报分数或关键词不能证明论证成立。针对题型选择有意义的合法、无效、边界样例校准。具体 baseline、反事实、参考解、评分分层由题型要求与研究目标决定（29 行）。

作者完成判断：
23. 审核最终题面、资源和评价实现是否满足共同要求与题型定义。背景或任务有问题时修订设计；实现测试通过不能抵消这个缺口。说明具体问题、证据和未验证内容。作者可自选写作与实现顺序；finalize 只表示完成程序交接（33 行）。

禁止泄露项汇总：推荐方法/路线、答案映射、求解步骤、隐藏评分标签、隐藏数据、阈值、参考值、标准答案实现、目标答案或预设唯一路线、内部路径、任务编号、私有信息；environment/ 中不得出现 Dockerfile、Compose、标准答案、检查器、隐藏参考、提示、凭证；resource.json/resources.yaml 不得含密码、令牌、私有评分数据。另：难度修订可用材料支持的、有科学意义的条件扩展背景节，但仅增加篇幅不算难度变化。

### 5.3 科研真实性与运行限制（research-fidelity.md）
24. 设计题目、准备数据、修改任务时使用；检查结论写入已有设计或审核记录，不要求固定表格；研究方法由问题决定（3 行）。
25. 说明题目研究什么、解题者能观察什么、需要判断什么、判断依赖哪些条件。使用合成数据或简化模型时说明保留与删去的条件，以及结论适用范围（7 行）。
26. 题面提到的现象必须能在数据或实现中找到（例：声称相关噪声，就检查生成器如何产生相关性；改字段名或同一数据的不同编码不能证明噪声变化）。某条件影响结论时用适当方法核查；证据不支持就修订结论（9 行）。
27. 涉及真实工具/论文算法按资源规范说明来源、用法、必要条件；出题侧不必替解题者安装或实现工具。已有实现或评价器使用论文方法名称时，检查是否保留必要状态、执行顺序、边界处理；自写简化替身再披露差异不能证明符合原研究。固定延迟或代理计算量不能冒充实测性能；接口出错不能直接算作科学方法失效（11 行）。
28. 指标、单位、误差、评分与任务目的对应。不能为让旧答案或某模型得低分而任意改标签、增加无依据失败概率或调整评分权重。最好结果恰来自固定策略时应承认；只有问题确实需要时才要求按条件选择方案（13 行）。
29. 区分研究问题中有科学意义的时间/精度/资源要求与验证平台的墙钟时限、工具能力、上下文长度等执行限制（17 行）。
30. researcher.timeout_sec 与 [agent].timeout_sec 只约束一次验证运行；研究目标与评分应有科学依据。运行不完时记录已完成工作和实际瓶颈，按授权调整资源或验证安排，不能悄悄降低用户要求或改成简单题（19 行）。
31. 解题所需的方法说明、条件、预算、评价原则应公开。隐藏测试可保留未来样本和参考答案，但不能藏起解题必需规则。要求推广到新条件时说明依据；材料只能支持区间、无法确定或需补实验时，评价应允许这样的科学答案（23 行）。
32. 需要作者参考解时，只用公开科学输入；运行时实际隔离私有答案并检查数据依赖。读取隐藏目标/标签/评测答案得到的解只能说明评分器接受这份构造，不能证明凭公开材料可作答（25 行）。
33. 分数、耗时、文件格式、进程结束都不能单独说明题目好坏；阅读实际提交，检查哪些推断与结果已完成；只检查字段形状就不能声称验证了字段描述的科学结论（29 行）。
34. 有具体疑问时可修改提交中相关证据，检查评价能否发现问题。概率加权时核对概率总和、单位和量级；评分器与参考解复用代码时，用独立计算检查关键结果，防止同一错误互证（31 行）。
35. 题意、数据生成或评分有确定缺陷时先修题再继续依赖它的验证；保留旧运行记录并说明哪些旧结论不再成立；评分器修复引起的分数变化不算难度提高；修复后重新验证，不靠耗尽验证轮次跳过正确性问题（33 行）。

### 5.4 题包契约（artifact-contract-v1.md）
36. 适用所有题型；题型差异写在 VALIDATION_CONTRACT.json，不为每种题型复制目录合同（3 行）。
37. 必需文件与各文件要求见 3.1（7–29 行）。
38. 主控依据用户要求与题型 Skill 决定是否准备参考解或复现实验；无 Oracle 开关、无"作者预求满分"前置；solution/solve.sh 始终可选，若提供须真实说明来源、公开输入依赖、验证范围（33 行）。
39. 无作者参考解仍需独立评分与有意义校准，不能把格式校准冒称满分解。挑战可达性、科学难度、科研价值由材料及实际验证证据判断；低分不能独立证明题目成立；结构齐全≠科学审核通过（35 行）。
40. 保留：结构与可见性检查、有效评分器、真实隔离的 Researcher 证据、用户规定的执行范围。访谈、逐问审核、参考解、复现是主控可选方法；无程序审核次数上限，不强制整轮重访谈；正式盲解的用户时限与轮数仍执行（39 行）。
41. 目录分工：environment/ 唯一公开装载源；tests/ 仅入独立评分沙盒；solution/ 仅供出题侧 Oracle；不得将完整题包或个人存储挂载到解题沙盒；预构建镜像须是无本题评分器、答案、私有数据的干净基础环境；不接受题包内 Dockerfile/Compose（43–45 行）。
42. task.toml 必含配置的示例（47–63 行）：schema_version "1.3"、[task] name、[environment] workdir 与 docker_image（digest 形式）、artifacts（source 与题面约定的实际答案目录一致）、[verifier] environment_mode "separate" 与 timeout_sec。**未确定/冲突**：该示例把 artifacts 行写在 [environment] 表之后，按标准 TOML 语义它属于 environment 表而非顶层，且示例缺 [agent] 表，因此**照抄示例会被第 23、21 条拒绝**。重写时以程序检查为准：artifacts 必须写在任何表头之前（顶层），并必须有 [agent] timeout_sec。
43. artifacts 是顶层字段；整目录收集，不允许排除提交文件或覆盖评分器路径（65 行）。
44. /logs/artifacts 不属于题包，不声明、不创建；regrade 只检查题包显式声明的提交产物（67–69 行）。
45. 提交物在宿主侧封存摘要，评分重试用相同字节的新评分沙盒，不重新执行解题；评分器异常、环境故障、证据缺失不属于科学失败、不增加科学轮次（70–71 行）。

### 5.5 外部工具与资源规范
46. 适用所有题型；涉及软件、特定算法、GitHub 仓库、数据或模型时说明真实来源、用法、影响结果的条件。下载、安装、复现、组合工具、具体求解由解题侧安排；作者提前完成这些不是通用前置（3 行）。
47. 出题侧须交代（7–11 行）：①名称与去处，优先官方文档、原作者仓库、论文算法章节、公开数据地址；论文无公开代码时如实说明，不编造官方实现；②本题中的用途，是指定工具还是可选参考方法；③怎么开始使用：相关文档章节、入口、输入输出含义或原论文实现说明；只链接首页不说明对应部分不足以回答"怎么用"；说明基本用法≠替解题者设计方案；④影响结论的版本、参数、数据、单位、硬件或物理条件，只固定有科学必要的条件，否则保留实现自由；⑤获取与运行限制（许可、账号、网络、依赖、算力）；区分"查阅过文档""检查过地址""实际运行过"，不能把未运行写成已验证。
48. 不要求资源都随包捆绑或预装；审核来源与说明是否可信、在声明环境与权限下是否有可行获取使用途径。必需资源不可获取时记录具体缺口并修订资源安排，不能当作解题者科学失败。允许联网安装的研究阶段与禁止联网的在线策略阶段分别说明，不能互相代替（13 行）。
49. 题目指定真实软件、算法或仓库时按其实际定义设计条件与评价；禁止为减少准备或让程序跑通而自写简化替身代替指定对象——适用于公开工具、数据生成器、检测器、私有评分器；所有方法共用一个替身也不能证明结果可信（17 行）。
50. 若题目本身研究某合成模型或近似，须有研究依据，明确研究的是该模型及结论范围，不冒充原工具或原实验。把真实对象换成简化模型是研究设计变更；写一句"使用简化版"不能自动合格；须检查是否仍满足用户目标，重新审核受影响的题面与评价（19 行）。
51. 只指定算法未指定软件时解题者可自行实现；指定具体软件行为或实验条件时不能用同名近似实现替代；审核关注结果是否遵守必要条件，不统一要求实现路线（21 行）。
52. resource.json 格式见 3.1；resources.yaml 保留，记录外部获取/已捆绑/已预装；JSON 说明去哪找、怎么用、科研条件，YAML 不得与之矛盾；列出≠已安装；两份都不得含密码、令牌、私有评分数据（25–48 行）。
53. 结构检查只查文件和基本字段；整题审核必须结合来源阅读条目内容，发现空话、失效来源、工具替身时追问并处理；文件存在≠资源要求满足（50 行）。
54. Stage03 初稿与 Stage07 修订候选都提供该文件；Stage08 保留已审核字节；历史源包缺该文件时只允许在编辑候选中新增并仅整理原有公开信息，记入等价性审核；引入新工具、改版本、补充影响解题条件或改变评价须返回设计修订与验证（54 行）。不修改旧题包和已封存结果，不把旧运行追认为满足新规范；新指导导致既有访谈依据变化时按 renew-interview 保留历史并更新访谈，不静默替换旧摘要（56 行）。

### 5.6 科研题共同质量要求
55. 背景面向有基本科学素养但不熟悉细分领域的读者：先让读者认识研究对象和实际使用场景，再解释想实现的结果、困难及其后果，最后连接已有方法与本题任务；术语首次出现时用足以理解本题的语言解释含义和作用；介绍方法先讲基本思路再给名称；解释服务本题，不要求补齐整个领域，不因易懂而简化科学任务或透露解题路线（5 行）。
56. 四问（9–12 行）：研究问题是什么（研究什么对象、要理解或解决什么问题）；研究价值是什么（有什么用、带来什么认识或能力）；已有研究有哪些（用了什么方法、在什么条件下做到了什么）；研究卡点是什么（已有研究受什么限制、有什么值得继续研究）。
57. 四点连起来让读者理解为何做这道题及与这些研究的关系；可写成连贯正文，不要求四个标题、固定段数或论文数量；已有研究要讲清方法和结果；研究价值要具体到本题，不能只说领域重要；材料没提到某结果不能据此宣称领域未解决（14 行）。
58. 这些内容必须出现在最终题面；审核直接读题面，不能用作者访谈、Brief 或程序实现补全背景；若任务用于理解或检验已有结论应如实说明，不虚构未解决的科学问题（16 行）。
59. 先用可审查语言说明希望解题者完成的科学工作及什么结果支持相应结论；Agent 自选问题、追问、反例、检查方法；问题数量不代表合格；题纲记录已确定判断、依据、未决项，长材料按路径查阅；题面仍要独立表达任务（20 行）。
60. 审核针对实际题包和最关键主张，检查题面、公开信息、提交结果与评价一致；发现缺陷说明证据、影响和可检验的修正；修改后重看实际题包，确认问题解决及是否产生新捷径；程序只核对交接与证据归属（22 行）。
61. 题面说明解题者做什么、提供什么结果、怎样判断完成；公开材料足以独立作答；解题必需规则不能只藏在私有评价器；评价接受科学上等价的答案；有部分分时说明对应哪些已完成、可核验的工作；可独立核验的结果与方法/机理/推广主张分开判断；某主张不成立时说明影响哪些结论，不抹掉无关且已验证的成果（26 行）。
62. 检查"按规则得高分或被判正确却没完成题目声称之事"的答案是否可能出现；按疑问选择检查方法；题面要求、资源、实际评价一致（28 行）。
63. 重要事实和数值要能定位到原文、图表或公开工件；摘要与抽取结果使用前核对来源；从图像读数值记录标定、误差、单位转换；区分论文结果、作者推断、计划实验和实际完成的检查；材料矛盾说明是否影响本题（30 行）。
64. 引用论文结果说明原条件；本题改变条件时解释为何仍可用或哪些结论需重查；方法比较时检查数据、真值、调参机会、资源限制；允许不同条件比较但说明影响（32 行）。
65. 外部资源同 5.5；资源说明是否充分由整题审核判断，不以作者是否装好工具或跑完方法为准（34 行）。
66. 独立评分环境应能在无解题 Agent 帮助下加载必要资源、读取封存提交并评价；运行依赖、固定数据、私有评价内容各自管理并核对条件一致；依赖检查、短程算例、完整评价、平台端到端验收是不同证据层次（38 行）。
67. 科学难度来自仍需完成的推断、构造、比较或验证；低分、耗时、进程结束本身不证明价值或正确；模型、时限、工具限制计入解释；材料缺失、环境故障、评分器错误不能当作科学难度（40 行）。
68. 不按作者工作顺序、表格数量或实验次数判断合格（42 行）。
69. 作者参考解、提示、时限、流程阈值读取任务协议与评价合同；允许无作者满分解时说明已有检查能证明什么、哪些目标未经解题验证；只出题、盲解、发布分别如实标注完成范围（44 行）。
70. 主控决定成品审核方法；程序交接成功≠通过科学审核；涉及科学模型与实现关系时读科研真实性规范（46 行）。

### 5.7 整题审核
71. 主控依据用户要求、材料、题型 Skill 和实际完整题包判断科学质量，自主选择直接审核、逐问审核或委派；审核内容仍包括研究价值、目标、资源、条件与评价的一致性（3 行）。
72. 可选工具：snapshot 保存完整题包准确字节，review 保存 accept / rewrite / stop 与书面理由（理由非空；绑定快照摘要和两份 Brief 摘要，任一变化即"stale review"）；可选 review-question、review-answer、review-preliminary、review-history、review-reconcile 记录更细证据；无必须完成的问题数、固定顺序或次数上限；blocking 字段记录意见，不替代主控最终判断（5 行）。
73. 审核以实际成品为起点：先读题面，判断研究动机、任务、条件、评价能否被理解，再查作者理由与证据核对科学成立性；报告引用对应章节、句子或文件位置，说明支持或缺口；作者访谈和解读文件不能替题面补全信息；诚实披露限制≠剩余任务有足够价值；已有上下文无法消除时不强制新会话、第二名 Agent 或固定轮数；代理审核不自动等于独立盲测；主控可保留不同意见并解释决定（7 行）。
74. 新快照保留旧审核，不改写历史；工件改写、摘要不符或伪造调用被拒绝；旧审核只说明其绑定的工件与依据；配置变化由主控判断影响，不自动要求重访谈；质量反馈保存为记录，主控据此决定修复、重审或停止（9 行）。旧 max_reviews、max_author_reviews 与周期字段兼容读取但无限制；start-cycle 只是记录分组（11 行）。
75. 逐问审核工具的行为：每个新快照冻结一份问题清单（即下列 10 问）；逐个发问（研究协议 3–5 时附带此前审核问答与提示"这是主控选择的审核辅助问题，不是用户的新指令……先完整作答，再保存审查依据"）；回答须对应当前发出的问题编号、文本非空，研究协议 2–5 下还须附研究答复字段与布尔 blocking；在 preliminary 之前、无待答问题且已有回答时可插入追问；preliminary（初判）不可改；之后才可调阅作者历史（history）；reconcile 不可改。完成判定仅看过程（有初判、已开历史、有调和、无待答、答数=问数）。
76. 审核问题清单：
    1. 用户希望得到什么题目？本任务绑定的题型如何定义合格题目？当前题包是否符合这些要求，哪些取舍需要解释？
    2. 只读当前题面的背景和任务目标，能否看懂研究问题是什么、研究价值是什么、已有研究有哪些、研究卡点是什么，以及本题与它们的关系？按共同质量要求引用具体文字说明，不能用作者访谈或Brief替题面补充。
    3. 背景提到的卡点，来源是否真的支持？已有研究在什么条件下做到了什么？完成本题能回答什么问题，哪些结论仍不能得到？
    4. 题目要求解题者提供什么结果，实际评价是否检查了这些结果？有没有要求了却不评价，或判断结论需要但题目没有要求提供的内容？
    5. 有没有可能出现一个符合提交规则、被评价为成功，却没有完成题目要求的答案？若找到，说明具体问题和影响；若未找到，说清检查了什么、还有什么未知。
    6. 用户要求或大纲中的重要条件是否保留在题包中？哪些被修改，理由是什么，是否符合用户授权？没有大纲时依据原始要求检查，不另造一套要求。
    7. 题目中的重要结论、数值和成功标准分别有什么依据？哪些是已有结果，哪些仍需探索？结合题型判断这些依据是否足够，不能把环境或评分器故障当作科学失败。
    8. 公开材料是否足以独立作答？题面、资源与实际评价是否使用一致的规则和条件？涉及比较时，结果差异会不会仅由未说明的条件差异造成？
    9. 涉及外部工具、算法、仓库、数据或模型时，resource.json是否给出可信来源、用法与影响结果的条件，解题者是否有可行的获取途径？是否把本应由解题侧完成的安装、复现强加给出题侧，或自行制作简化替身改变了科研条件？结合实际资源和评价检查，不能只凭文件存在或工具同名接受。
    10. 依据共同要求与题型定义，当前完整题包能否接受？请说明具体理由；不能接受时指出问题及证据，仍需验证的事情分别说明。
77. README 列出的整题科学判断重点：研究目标是否忠实于材料和大纲；公开信息是否足以独立作答；评分是否识别真正的科学进展并接受合理等价解；是否存在高分绕过核心研究目标的提交；参考解、题面和评分器是否使用同一契约；未决问题是否阻碍交付。审核要求重写时修改完整题包并重新审核；增加字段、隐藏用例或说明文字本身不构成科学增强。

### 5.8 质量修复背景
这是一次事故复盘与旧工具的增量设计，对新实现的约束：
78. 事故教训（5–14 行）：作者审核在问题未全部回答、无追问的情况下被接受；终版题目相对来源包缩小了几何范围、只留出种子、用两个简化固定策略作对比，且审核允许不使用成像反馈的高分策略——这些被定性为出题过程失败。旧题包与记录保持不动，此修复不重新认证它们。
79. 协议 2（新任务且绑定 Stage02 问题库）：初始化须按序包含问题库每一问、任务内指导引用和准确 Skill 出处；允许额外问题和证据驱动追问；作者与审核者的每个回答须含正文、任务内证据引用、反例检查（countercheck）、设计影响、剩余不确定性；审核回答还须记录是否阻塞，存在阻塞回答时不能接受；契约要求"来源→任务"逐项对账，并把对中心主张的成功反例视为设计或评价缺陷而非免责声明（23–32 行）。程序只校验形状、来源文件存在、顺序、快照完整性和显式阻塞状态；不判断引用是否支持主张、反例是否严肃、题目是否有价值；不以字数或关键词评分（34–38 行）。
80. 协议 3：每一问都应像用户发来的新消息，能看到此前全部问答上下文（不是新模型会话）；question 返回此前完整问答；以当前问题为主完整作答，字段仅作答后审查；最后一问后 close 进入 synthesis，须逐问说明结论怎样被使用、为何未决或为何排除，才可交付 Brief；进度页显示综合记录（42–48 行）。
81. reassess：用户反馈否定已接受的作者题包时，记录被否定的精确摘要，不改其审核或题包；进度页显示当前质量状态；契约声明 require(package) 会拒绝该摘要，修订后的题包必须完成新审核，接受相同字节不能清除否定（50–55 行）。**未确定/实现不一致**：实现的 require 并未检查被否定摘要（_rejected_digest 只在 366–389 行 reassess 内使用），即参考实现的 Stage03 finalize 实际**不会**因 reassess 记录而拒绝。重写时需决定是按契约实现还是按代码行为实现；对比测试应把此项列为已知差异。
82. 回滚：协议 2 任务不应由旧控制器续接（66–67 行）。

### 5.9 题型 Skill 的 author 阶段指导（skillbank 中 stages/author.md 的用法）
83. 用法：Stage01 把绑定的题型 Skill 复制到任务内 skillbank/NNN-<名>/；Stage03 代码把 skillbank 作为不透明快照，只在 agent-context 给出 skill_root="skillbank" 与 skill_digest，**不**解析 MANIFEST、不读取 stages/author.md。由 Agent 主动读取：题型 SKILL.md（入口）→ MANIFEST.json 中 stages.author.guidance 列出的文件（各版本均为 stages/author.md）→ 其引用的 common/scoring/review 等文件。新版本 MANIFEST 中 author 阶段**没有**问题库（questions 仅 brief/experience/reconstruction 有），author 阶段的问答由实时研究按需提出。旧版本（如 optimization v1/v2/v3）SKILL.md 要求"先完成作者侧设计访谈再编写题包"，冻结任务沿用。
84. 当前各题型最新版的 author 指导要点（Agent 要求，程序不检查）：
    - optimization-teacher v9（7 行）：依据 Brief、题型定义（common.md）、评价与评分（scoring.md）完成题面、资源、提交契约与独立评价；落实已确定的参照、条件和指标，设计改变时说明原因并重查依据；科学量校准、评分映射核验和运行验证分别保留证据；检查完整评价入口对参照与改善的实际行为，解释公开现成方案的得分及留给解题者的工作；评分运行、baseline 得基础分或作者方案取得高分都不能代替科学判断；核对独立评分的输入、资源、依赖和成本，区分离线验证、优化搜索与平台验收；依据成品审核（review.md）给出具体结论，有缺陷按任务协议修复或重构后再审核实物；未做的盲解与未知可达性保持为未验证。
    - inverse-synthesis-teacher v2（13 行）：背景和目标写成人可读题面，使可提交的构造与核验接口对应；明确构造语义和必要约束；领域模型、资源、等价关系、容差来自本题材料，不从单例推广；按题型提交约定（submission.md）公开两种提交方式和文件位置；构造分支从实际构造计算效果，论证分支只收件并返回 -1、不检查证明；针对最可能的伪解、替代有效解和部分成果选择检查，无需为字段和分支穷举测试；作者已知构造只作可行性证据，不能成为唯一被接受表达；评价依赖错误、格式错误、平台失败分别记录原因，不用科学零分掩盖运行失败；对外题包沿用通用格式。
    - method-selection-teacher v11（26 行）：读取任务配置、当前大纲、题型共同原则与本文件；核对大纲的目标、公开输入、提交物、参考解要求、评价标准能否同时实现，新事实使设计不成立时说明原因并按授权修订大纲；实现六步——①先写题目背景再写任务说明，同一 instruction.md 中独立"题目背景"小节，说明研究对象、观测现象、科学问题、方法空间、适用条件，由可定位事实支撑，区分事实、语境、待验证假设，不得写推荐路线、答案映射、解题步骤、隐藏标签或可直接排除候选的提示；②公开题面写清问题、可用证据、约束、提交位置、评价依据，出题侧证据作用表和答案映射不能直接进入题面；③准备数据与案例，保留生成方式和随机种子，公开示例说明可推导关系、隐藏案例检验应用，跨案例族迁移要实际实现差别；④实现参考解，从公开资源重放，保存关键数值及定义、单位、条件、计算依据，用独立方法/更细离散/更高精度/解析极限交叉检查，核对守恒、正性、边界残差、稳定性、唯一性等，容差由数值误差与舍入研究制定，无作者解例外遵守任务要求并明确未证明之处；⑤实现评分，把证据筛选、排除、参数识别、预测、不确定性或最终选择落实为可核验评价，接纳等价解法，部分分不能靠空字段制造，错误诊断可解释来源；⑥校准并攻击捷径：运行正确提交、典型科学错误、空提交、协议边界案例；尝试仅靠标识符、排序、元数据、案例族标签或简单分类规则猜答案，捷径能取代方法比较时修订数据或任务，标签平衡不能单独消除泄漏；评分异常与执行故障保留诊断信息，不伪装为科学零分；试运行结果如实记录；交付可运行初版及自检依据，科学差异同步更新大纲；只把完成自检的初版报告为"初版完成"，可解性与难度判断留给验证阶段。

---

## 6. 状态与路由、交接物

6.1 状态：本阶段不引入新的 manifest 状态值；input-manifest.status 始终为 "ready"。阶段完成的信号是 manifest 中出现 initial_package 且 finalize 返回 ready=true。prepare 不改 manifest。

6.2 实时研究运行状态（author 阶段）：open → （ask/dispatch/bind/investigate/complete/review 循环）→ finish 后 complete；需要再研究时 reopen（保留历史）。依据（config、skillbank、materials、两份 Brief 摘要）改变或执行模式不是 native-turns-v1 时，prepare 会新建运行（旧运行保留）；交付物在 finish 后被改动则 finalize 拒绝，需 reopen 并重新审核后再 finish。

6.3 旧式审核状态（可选）：draft → review（snapshot）→ accepted / draft（rewrite）/ stopped；accepted 后可 reassess 记录否定；start-cycle 从 exhausted/stopped/accepted 回到 draft（仅记录分组）。这些状态均**不**阻塞 finalize（除快照字节被篡改）。

6.4 路由（由主控依据 execution.mode 决定，代码在本阶段不路由）：author-only → Stage08 冻结；author-and-validate / validate-only → Stage04 盲解。审核结论为 rewrite 时在同一任务目录修改完整题包、重新审核、重新 finalize（同一目的地被整体替换）。

6.5 交接物（下游读取）：
- inputs/input-manifest.json 的 initial_package（Stage04、Stage06、Stage08 都按"current_package 优先，否则 initial_package"读取 root 与 sha256）。
- artifacts/<question_id>/v1/problems/ 题包整树。
- artifacts/<question_id>/v1/trace/research-process.json（实时研究必需时）。
- inputs/author/agent-context.json（可追溯）。
- inputs/research-process/journal.json 与 出题过程.html。
- Agent 侧：最终交付说明（预览入口及观测状态、本地 HTML、题包路径、未验证事项）。

---

## 7. 命令/接口及语义

7.1 程序入口（以模块方式运行，CLI 名 "stage03-author"，两个必需子命令）：
- prepare --task-dir <路径>：建立/续接 author 实时研究运行，写 agent-context.json，stdout 打印 3.5 结果，退出 0。
- finalize --task-dir <路径> --package-dir <路径>：执行 3.4，stdout 打印结果，退出 0。
- 失败：stdout 打印 {ready:false, error}，退出 2（仅阶段错误与 OS 错误；其他见 4.7）。缺参数或未知子命令：参数解析器的标准用法错误（退出 2，stderr 打印用法，无 JSON）。

7.2 库接口：prepare(task_dir) 与 finalize(task_dir, package_dir)，返回同 CLI 打印的对象，错误抛阶段错误。

7.3 Agent 在本阶段使用的配套接口（定义属其它规格，这里只列语义）：
- 实时研究：research ask / dispatch / bind / investigate / complete / review / finish / reopen / status / event / help（stage 字段取 "author"）。finish 的 deliverables 须包含候选题包目录（任务内路径），且该路径必须出现在 decision=sufficient 的最终 review 的 artifacts 中。
- 进度页：taskforge_research render / serve 0 / note。
- 可选成品审核：snapshot、review、review-question、review-answer、review-followup、review-preliminary、review-history、review-reconcile、reassess、start-cycle。

7.4 推荐的 Agent 操作顺序（由契约推出，非程序强制）：prepare → 提供进度页预览 → 在任务内工作目录（不能是目的地本身）编写题包，期间按实时研究协议提问—调查—真实回答—复核 → 对实际完整题包做整题审核（可借 10 问清单）→ 最终 review（artifacts 含题包目录）为 sufficient → finish（deliverables 为同一目录，字节不再变动；运行测试产生的 __pycache__ 不计入摘要）→ finalize → 按执行范围交给 Stage04 或 Stage08。

---

## 8. 隔离测试方案

8.1 运行环境
- 不在参考系统目录内写入：把 /mdata/lijichen/复制到临时目录，或设置不生成字节码的环境变量并只把任务目录放在临时目录（否则 Python 会在参考源码树内生成 __pycache__）。
- Python ≥ 3.11（确保使用标准 TOML 解析，避开回退解析器差异）；无需网络、无需模型、无需容器。
- 新实现与参考实现各自对**同一份任务夹具的独立副本**运行。

8.2 夹具（最小输入，legacy 模式，可完全确定性地运行）
- inputs/input-manifest.json：{status:"ready", question_id:"q1", task_id:"t1"}。
- inputs/question-config.json：{schema_version:1, task_id:"t1", question_id:"q1", execution:{mode:"author-only", question_type:"optimization", profile:"default"}, materials:[{stored:"inputs/materials/001-paper"}]}，**不含** research_process（避免实时研究门）。
- skillbank/ 下至少一个文件（可放 skillbank/manifest.json 以产生非空 skill_digest）。
- inputs/brief/QuestionDesignBrief.json 与 .md。
- 任务内候选题包目录（如 task/work/package）：instruction.md、合法 task.toml（顶层 artifacts 置于任何表头之前、含 [task] name="org/q1"、[environment] workdir="/app" 与 docker_image="image:v1"、[agent] timeout_sec、[verifier] environment_mode="separate" 与 timeout_sec）、environment/resources.yaml、environment/resource.json（空数组或一条完整记录）、tests/test.sh；可附 solution/solve.sh 与一个 实现c 以测试摘要排除。
- validate-only 变体：mode="validate-only"、source_package={source:"/orig", stored:"inputs/source-package"} 并建该目录。
- 实时研究变体：需要一份带真实原生执行凭据的 journal（brief 与 author 两个已完成运行），构造依赖实时研究/原生证据规格；建议用参考实现通过其研究工具实际跑出一份夹具后，复制给两边作为只读输入，对比 prepare 续接与 finalize 门的结果。

8.3 测试用例
- 正常路径：prepare → finalize；validate-only prepare；重复 prepare（legacy 下 research_process 恒为 {required:false, legacy:true}）；重复 finalize（目的地被整体替换）。
- 拒绝路径：第 4 节第 1–27 条各构造一例（逐条一个夹具变体），对比消息文本与退出码。重点：schema_version 写成数字 1.3；task.name 无斜杠或两个斜杠；workdir 相对；镜像 "image"、"image:latest"、"host:5000/img"、"img@sha256:短"、"img@sha256:64hex"（通过）；timeout 为 true、0、1.5；environment_mode="shared"；artifacts 置于 [environment] 下（应失败）；destination 为 "."、"/x"、"a/../b"、"  "；resource.json schema_version 为 true/1.0/"1"；条目字段为空白；包内符号链接；package_dir 等于目的地；package_dir 为目的地的父目录（目的地在源内）；question_id 含斜杠或以点开头；skillbank 为空；manifest status 非 ready；Brief 缺失。
- 旧式审核状态：制作 inputs/authoring-loop/state.json 与 round-1 快照后篡改快照文件，验证"reviewed snapshot was modified"；记录 reassess 后 finalize 同一字节。

8.4 可逐项对比的输出
确定性项（应逐字节或逐字段相等）：
- agent-context.json 中：schema_version、stage、task_id、question_id、question_type、profile、brief、materials、source_package（path、source、sha256、immutable_snapshot）、skill_root、skill_digest、question_skill、authoring_focus、package_destination、required_package_paths（含顺序）、required_package_directories、instruction 文本、research_process（legacy 时）。common_specs 的 sha256 与 stage_skill.digest 仅当两边捆绑的 Skill 文件字节相同才相等（若新系统重写了 Skill 文本，则只对比"算法"：对同一目录算出的摘要一致）。
- 所有绝对路径字段（generic_references、stage_skill.root、common_specs.path、review_protocol、prepare/finalize 返回中的路径）：只对比相对结构/文件名，不比绝对前缀。
- 目的地题包整树（字节一致；__pycache__ 与 .pyc 不进入已发布的题包）；initial_package.root、sha256、brief_json_sha256、brief_markdown_sha256、skill、difficulty_layout、research_process（legacy 为 null）。
- manifest 其余字段保持原值；manifest_sha256 = 对去掉该字段后整体（含 updated_at）的 JSON 摘要——由于 updated_at 是时间，比对方式为：两边各自用自身 updated_at 重新计算并验证自洽，或冻结时钟后直接比对。
- stdout 结果对象的键集合与非路径值；错误消息文本与退出码。
- JSON 文件格式：2 空格缩进、键排序、非 ASCII 原样、末尾换行。
非确定性项（不逐字对比）：updated_at、实时研究 run_id（UUID）、事件时间戳与 head 哈希、finished_at、出题过程.html 渲染内容。
依赖模型的项（只能做评审式比较，不可自动判等）：instruction.md 正文（阅读结构、背景四问、术语解释、禁止泄露项是否满足）、resource.json 条目内容可信度、resources.yaml 内容、tests/test.sh 的评分逻辑与校准、solution 是否存在与质量、实时研究问答与复核文本、整题审核结论（accept/rewrite/stop 及理由、10 问回答）。对这些项的比较建议用第 5 节条款作为人工/模型评审清单，逐条打"满足/不满足/无法判断"。

8.5 已知需在对比中排除或单列的差异点（均为"未确定"）
1. 题包契约示例的 artifacts 位置与缺 [agent] 表。
2. reassess 否定摘要不被 require 拒绝。
3. 研究错误在 prepare 中未包装为阶段错误；ResearchWorkflowError 与旧状态 JSON 错误在 finalize 中未包装。
4. 两套目录摘要对 实现c 处理不同。
5. question_id 在 Stage01 前置用"config 优先、manifest 后备"，在目的地计算只用 config：config 缺 question_id 而 manifest 有时，前置通过但目的地计算失败。
6. validate-only 源包快照不可变性在 finalize 时不复核。
7. README 称题包"至少包含 instruction.md、task.toml、environment/ 和 tests/"，程序实际还要求 resources.yaml、resource.json、tests/test.sh。
8. 必需路径列表接受 config 参数但不随配置变化；required_package_paths 恒定。
9. SKILL.md 第 17 行含字面 "\n\n" 转义字符（源文件瑕疵，若需逐字节复制 Skill 文本时注意）。
