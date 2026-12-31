# Stage01（输入与环境就绪）与 Stage02（研究与设计简报）行为规格

参考系统：`/mdata/lijichen/`（git HEAD `3b19039`，"init commit"，2026-11-17）。本文只描述可观察行为，不含代码。文中"源文件:行"仅用于定位，不要求照搬实现。

术语约定：
- **任务目录 T**：`<artifact_root>/<task_id>`。下文所有相对路径都相对于 T。
- **规范 JSON 摘要**：把 JSON 值按"键排序、紧凑分隔符（`,` 和 `:` 之间无空格）、非 ASCII 字符原样输出（不转义）、UTF-8 编码"序列化后取 SHA-256 十六进制小写。storage 层还禁止 NaN/Infinity。
- **文件摘要**：文件原始字节的 SHA-256 十六进制小写。
- **目录包摘要（package digest）**：对目录内全部常规文件按相对路径排序（按路径分段逐段比较，不是整串字典序），依次把"相对 POSIX 路径 UTF-8 + 0 字节 + 文件全部字节 + 0 字节"送进同一个 SHA-256；目录内遇到符号链接就报错。
- **写 JSON 约定**：缩进 2、键排序、非 ASCII 原样输出、末尾一个换行、UTF-8。Stage01 直接覆盖写；Stage02 和 storage 层先写临时文件再原子替换。

---

## 1. 阶段目的与在整个流程中的位置

完整流程：启动检查 → **Stage01 输入与环境就绪** → **Stage02 科学研究与设计简报** → Stage03 初版题包与整题审核 → （只出题）Stage08 冻结；（出题并验证 / 复评）Stage04 盲解 → Stage06 / Stage07 / 整题科学审核 → Stage08 发布。

- **Stage01**：确认任务目标、材料、题型、大纲、产物位置、执行范围、题型 Skill、验证协议、Researcher 配置和时间边界，然后把材料、配置和 Skill 快照复制进任务目录，形成稳定输入。之后由 Agent 判断环境是否就绪，再发布 `inputs/input-manifest.json`（`status: "ready"`）。信息缺失、互相矛盾，或者无法证明验证环境可用时，流程停在这里并列出问题，不能直接写题。程序本身不判断模型、凭证、网络或科学运行时是否真的可用。
- **Stage02**：读取 Stage01 已就绪的任务目录（沿用同一个 T）。为 Agent 准备上下文，包括材料路径、绑定的题型 Skill、建议问题库，以及"实时研究过程"（live-inquiry-v1）的入口。Agent 按"提问 → 调查 → 真实分轮回答 → 复核 → 追问或结束"的流程做研究，产出 `QuestionDesignBrief.json` 和 `QuestionDesignBrief.md`。finalize 核对过程记录的先后、归属和摘要，再把这两个文件复制到 `inputs/brief/`，并把 Brief 信息补写进 input-manifest。
- **前一阶段**：启动检查。如果题型未定，先走题型选择与共创 Skill。
- **后一阶段**：Stage03。它从 `inputs/brief/QuestionDesignBrief.{json,md}` 读取 Brief，并再次要求 brief 阶段的 live-inquiry 已完成，且两个文件的字节与 finish 时绑定的交付物一致。

---

## 2. 输入

### 2.1 Stage01 prepare 请求（单个 JSON 对象，通过 `--input <file>` 传入）

| 字段 | 必填 | 校验规则 | 规范化 / 存储 |
|---|---|---|---|
| `schema_version` | 是 | 必须严格等于整数 1；顶层必须是对象 | — |
| `artifact_root` | 是 | 非空字符串（去掉首尾空白后非空） | 展开 `~` 后转绝对路径；不存在时自动创建（含父目录） |
| `materials` | 是 | 非空列表，每项是非空字符串 | 每项必须是已存在的文件或目录（见 §4） |
| `brief` | 否，缺省为 `{"mode":"agent"}` | 必须是对象，`mode` 只能是 `provided`、`agent`、`system` 之一；`provided` 时 `path` 必须是非空字符串 | 见 §3 |
| `execution` | 是 | 对象 | 只保留 `mode`、`question_type`、`profile` 三个键 |
| `execution.mode` | 是 | 去掉首尾空白后属于 `author-only`、`author-and-validate`、`validate-only` | 存储去空白后的值 |
| `execution.question_type` | 是 | 非空字符串 | 存储去空白后的值；程序不解释其含义 |
| `execution.profile` | 否，缺省为 `"default"` | 非空字符串 | 存储去空白后的值 |
| `requirements` | 否，缺省为 `{}` | 对象 | 原样保留，但删除键 `require_author_oracle`（旧 Oracle 字段只作记录，不产生执行约束） |
| `validation` | 否，缺省为 `{}` | 对象 | 只接受以下键与计划字段（`09-validation-plans.md` §2），出现其他键即拒绝；已停用的 `max_reviews`、`max_author_reviews` 仍可出现，丢弃 |
| `validation.workflow` | 否，缺省为 `"research-loop-v2"` | 只能是 `research-loop-v2` | 原样 |
| `validation.analysis_threshold` | 否，缺省为 0.6 | 数值（布尔值不算），有限，且在 [0,1] 闭区间内 | 一律转成浮点数（例如 1 存为 1.0） |
| `validation.hint_enabled` | 否，缺省为 false | 必须是布尔值 false；true 或非布尔值都报错 | false |
| `validation.max_blind_rounds` | 否 | 整数（布尔值不算），且 ≥ 1 | calibration 计划缺省写入 3；evaluation 计划不接受该键 |
| `researcher` | 否，缺省为 `{}` | 对象 | 只保留以下键，未知键静默丢弃；即使 mode 为 `author-and-validate`，这些键也都不是必填 |
| `researcher.harness` / `model` / `model_env` / `model_source` / `api_key_env` / `base_url_env` | 否 | 出现时必须是非空字符串 | 存储去空白后的值。`model` 是 Agent 确认的不透明标识，程序不推断、不替换 |
| `researcher.timeout_sec` | 否 | 正整数（布尔值不算） | 原样 |
| `skillbank` | **是** | 非空列表，每项是非空字符串（文件或目录路径）；字段缺失或为 null 时报 "skillbank must list the bound Skill files or directories" | 见 §3 |
| `source_package` | 仅 `validate-only` 时必填 | 非空字符串，并且必须是已存在的目录 | 其他模式下忽略 |
| `task_id` | 否 | 出现时必须是 UUID，并且写法必须等于其规范小写连字符形式（大写或无连字符都拒绝） | 缺省时生成随机 UUID v4。**每次省略都会生成新的任务目录** |
| `question_id` | 否 | 字符串或整数（布尔值不算），转成字符串后必须匹配"首字符为字母或数字，其余为字母、数字、`.`、`_`、`-`" | 缺省时按 Snowflake 规则生成（见 §3.4） |

字段错误时的行为：CLI 向 stdout 打印 `{"ready": false, "error": "<消息>"}`（缩进 2，不排序键），退出码 2，不再写文件。但校验通过后的复制阶段出错时，前面的步骤已经产生副作用，见 §4 的"非原子性"。

**未确定 1**：如果 `--input` 文件不是合法 JSON，解析错误不属于 CLI 捕获的异常类型，会以 Python traceback 退出（退出码 1），而不是上面的 `{"ready":false}` 格式。

**未确定 2**：`brief.mode = "system"` 和 `"agent"` 在 Stage01/02 中行为完全相同，都只记录 `{"mode": ...}`，没有找到 `system` 的专门语义。

### 2.2 Stage01 finalize 输入

- `--task-dir`：已执行过 prepare 的 T。
- `--environment-config`：环境 JSON 对象，由 Agent 撰写：
  - `schema_version`：必须是 1。
  - `ready`：必须是布尔值。
  - `ready = true` 时：
    - `checked_by`：非空字符串。
    - `checked_at`：非空字符串，且能按 ISO-8601 解析（末尾 `Z` 视为 `+00:00`）。
    - `checks`：可选，缺省为 `[]`；必须是列表，每项是对象，且含非空字符串 `name`。每项的其余字段（如 `observation`、`evidence`）原样保留。
    - `runtime`：可选，缺省为 `{}`；必须是对象。
  - `ready = false` 时校验放宽：
    - `checks` 必须是列表，但不检查元素。
    - `checked_by` 转成字符串，缺省为 `"agent"`。
    - `checked_at` 转成字符串，缺省为 `""`。
    - `runtime` 不是对象时静默改为 `{}`。
  - 其他顶层键全部丢弃。
- 读取的文件：`inputs/question-config.json`（必须存在）和 `skillbank/manifest.json`（ready=true 时必须存在）。

### 2.3 Stage02 prepare 输入

- `--task-dir`：T 必须是已存在的目录。
- 读取的文件：
  - `inputs/input-manifest.json`：必须是常规文件；内容必须是对象且 `status == "ready"`。
  - `inputs/question-config.json`：必须是常规文件和对象，且 `execution.question_type` 是非空字符串。
  - `skillbank/`：必须是非符号链接目录，并且至少包含一个常规文件。
  - Skill 摘要来源：优先用旧路径 `inputs/skillbank-manifest.json`，不存在时用 `skillbank/manifest.json`；两者都没有时摘要为 null。
  - 每个 skillbank 条目下的 `MANIFEST.json` 及其 `stages.brief.questions` 指向的问题库（见 §5.3）。
  - 已有的 `inputs/research-process/journal.json`（续接用）。

### 2.4 Stage02 finalize 输入

- `--task-dir`：T。
- `--brief-json`：`QuestionDesignBrief.json` 的路径。
- `--brief-md`：`QuestionDesignBrief.md` 的路径。
- 两个路径都必须是已存在的常规文件，**并且必须位于 T 内部**。否则 live-inquiry 核验会报 "inquiry evidence and deliverables must be inside the task"。通常放在 T 下的草稿目录，或直接放在 `inputs/brief/`。

---

## 3. 输出

### 3.1 Stage01 prepare 在 T 中产生的文件

执行顺序和产物如下：

1. 删除已有的 `inputs/input-manifest.json`（撤销旧的就绪状态）。
2. `inputs/materials/`：整目录先删除再重建。第 i 个材料（从 1 开始）复制为 `inputs/materials/<三位零填充序号>-<源路径的最后一段名称>`，例如 `001-paper.md`、`002-data/`。目录递归复制，文件复制保留 mtime 和权限位。
3. `inputs/brief/`：整目录先删除。
   - 只有 mode 为 `provided` 时才重建，把源文件或源目录复制到 `inputs/brief/<源名>`。
   - 其他 mode 下这个目录**不存在**。
   - 注意：Stage02 的 `agent-context.json` 和 Brief 成品也在这个目录里，所以重跑 Stage01 prepare 会把它们删掉。
4. `inputs/source-package/`：整目录先删除。只有 `validate-only` 时才把源目录整体复制到这里。
5. `skillbank/`：整目录先删除再重建。第 i 个 Skill 路径复制为 `skillbank/<三位序号>-<源名>`，例如 `skillbank/001-v9/`。之后写 `skillbank/manifest.json`：
   - `schema_version`: 1
   - `entries`: 列表，每项为：
     - `source`：源绝对路径
     - `stored`：任务内相对路径，如 `skillbank/001-v9`
     - `files`：文件清单（格式见下）
6. `inputs/question-config.json`，字段如下：
   - `schema_version`: 1
   - `task_id`
   - `question_id`：字符串
   - `execution`：`{mode, question_type, profile}`
   - `research_process`：固定为 `"live-inquiry-v1"`。这是新任务进入实时研究协议的开关。
   - `requirements`：规范化后的结果
   - `validation`：`{workflow, analysis_threshold(浮点), hint_enabled}`，以及计划字段（`09-validation-plans.md` §2）
   - `researcher`：规范化后的结果
   - `brief`：
     - `provided` 时为 `{mode:"provided", stored:"inputs/brief/<源名>", files:[...]}`
     - 其他情况为 `{mode}`
   - `materials`：列表，每项为 `{source:源绝对路径, stored:"inputs/materials/NNN-名", files:[...]}`
   - `source_package`：
     - `validate-only` 时为 `{source, stored:"inputs/source-package", files}`
     - 其他情况为 null
   - `skillbank`：`{root:"skillbank", manifest:"skillbank/manifest.json", sha256: skillbank/manifest.json 的文件摘要}`
7. 版本目录：`artifacts/<question_id>/v1/problems/`、`.../trace/`、`.../changelog/`。已存在时保留，不清空。
8. 不在 `artifacts/` 中复制外部包，不产生 `result.json` 或 `events.jsonl`，也不删除旧的 `inputs/environment-config.json`。**未确定 3**：重跑 prepare 后，旧的环境文件会残留，直到下次 finalize 覆盖。

**文件清单 `files` 的格式**：
- 快照是单个文件时：`[{path: 文件名, size: 字节数, sha256}]`。
- 快照是目录时：递归列出全部常规文件，按路径分段排序，每项为 `{path: 相对 POSIX 路径, size, sha256}`。
- 遇到符号链接报错。

**stdout**（键排序、缩进 2）：
- `task_id`
- `question_id`
- `task_dir`：绝对路径
- `prepared`: true
- `ready`: false
- `question_config`：绝对路径
- `next`: `"agent must provide environment config, then call finalize"`

退出码 0。

### 3.2 Stage01 finalize

1. 校验环境 JSON，然后**总是**写 `inputs/environment-config.json`，其中只有 6 个键：`schema_version`、`ready`、`checked_by`、`checked_at`、`checks`、`runtime`。
2. `ready = false` 时：
   - 返回 `{task_id, question_id, task_dir, ready:false}`，退出码 0。
   - 不写 manifest，**也不删除已有的 input-manifest**。
3. `ready = true` 时：要求 `skillbank/manifest.json` 存在，然后写 `inputs/input-manifest.json`：
   - `schema_version`: 1
   - `status`: `"ready"`
   - `task_id`、`question_id`、`execution`、`requirements`、`researcher`：从 question-config 复制
   - `validation`：question-config 中的 validation；该键缺失时用 `{"intent":"solvability"}`
   - `files`：`{question_config:"inputs/question-config.json", environment_config:"inputs/environment-config.json", skillbank_manifest:"skillbank/manifest.json"}`
   - `file_sha256`：与 `files` 同键，值为对应文件的摘要
   - `source_package`：从 config 复制，可能为 null
   - `artifacts`：`{revision_root:"artifacts/<qid>/v1", problems:".../problems", trace:".../trace", changelog:".../changelog"}`
   - `manifest_sha256`：去掉本字段后，对整个 manifest 对象取规范 JSON 摘要
4. 返回 `{task_id, question_id, task_dir, ready:true, manifest:<绝对路径>}`。

只读 / 冻结规则：所有输入快照都**可编辑**，没有冻结。重跑 prepare 会刷新快照并撤销就绪状态，同时保留同一个 T 的 task_id 和 question_id。程序不检查 config 中记录的 skillbank 摘要与实际是否一致，也不检查环境内容是否合理。

### 3.3 Stage02 prepare 在 T 中产生的文件

- `inputs/research-process/journal.json`：live-inquiry 日志（新建或续接）。结构为 `{protocol:"live-inquiry-v1", runs:[...]}`。
  - 每个 run 的字段：
    - `id`：UUID4
    - `stage`："brief"
    - `basis`：见下
    - `events`：事件列表
    - `status`："open" 或 "complete"
    - `execution_mode`："native-turns-v1"
    - `execution`：可选，原生执行状态（见 §6.3）
  - **basis** 的字段：
    - `inputs`：`{materials: config.materials, brief: config.brief}`
    - `config`：question-config.json 的文件摘要
    - `skill`：skillbank 目录的包摘要
    - `materials`：inputs/materials 的包摘要；目录不存在时为 null
  - **事件**的字段：
    - `number`：从 1 开始连续
    - `at`：服务器 UTC 时间，ISO 格式
    - `kind`
    - `data`
    - `previous`：前一事件的 sha256；第一个事件为 null
    - `sha256`：去掉 sha256 后对事件取规范 JSON 摘要
  - 新 run 的首个事件：`kind:"started"`，data 为 `{basis, history:"Earlier work, if present, is not a live inquiry for this run."}`。
- `出题过程.html`：位于 T 根目录。日志每次保存后，从日志重新生成这个中文进度页，标题为"科学题目 · 出题过程"。渲染失败只发出警告，不回滚日志。
- `inputs/experience/.record.lock`：写日志时使用的锁文件，作为副作用被创建。
- `inputs/brief/agent-context.json`：Agent 上下文，原子写入。字段：
  - `schema_version`: 1
  - `stage`: "brief"
  - `research_process`：inquiry prepare 的返回值。需要时为 `{required:true, protocol:"live-inquiry-v1", run_id, stage:"brief", journal:"inputs/research-process/journal.json", progress_page:"<T>/出题过程.html", next:"research ask, dispatch, actual host call, bind, investigate, complete, then controller review; follow up as needed"}`；旧任务为 `{required:false, legacy:true}`。
  - `generic_references`：`{scientific_quality, external_resources, interview, review}`，分别是参考仓库 `contracts/` 下 `scientific-question-quality.md`、`external-resources.md`、`research-interview.md`、`review-dialogue.md` 的**绝对路径**。
  - `stage_contract`：`<repo>/《stage02》`
  - `conversation_contract`、`execution_contract`：都是 `<repo>/《native-dialogue》`
  - `suggested_question_banks`：见 §5.3
  - `task_id`、`question_id`：优先取 config，其次取 manifest
  - `question_type`
  - `profile`：缺省为 "default"
  - `brief_mode`：config.brief.mode，缺省为 "agent"
  - `materials`：config.materials 中每项的 `stored` 相对路径
  - `skill_root`: "skillbank"
  - `skill_digest`：见 §2.3
  - `instruction`：固定英文指导长句，要求见 §5.2
- stdout：`{prepared:true, task_dir, context:<绝对路径>, question_type, skill_root:<T>/skillbank 的绝对路径, skill_digest, next:"read the bound Skill; conduct and display live inquiry, review the actual Brief, then finalize"}`。

### 3.4 身份规则

- **task_id**：UUID，任务目录名就是它。
- **question_id**：请求中指定时只做安全路径段校验。未指定时使用 Snowflake 规则：
  - 纪元为 1704067200000 ms（2024-01-01T00:00:00Z）。
  - 节点号取环境变量 `TACK_TASKFORGE_NODE_ID`，必须是整数且在 [0,1023]。未设置时用"主机名的 SHA-256 十六进制前 8 位按 16 进制转整数后对 1024 取模"。
  - 状态目录取环境变量 `TACK_TASKFORGE_STAGE01_ID_STATE_DIR`，缺省为 `<系统临时目录>/q-stage01`。其中 `snowflake-<node>.lock` 用独占文件锁，`snowflake-<node>.state` 保存上次的计数器（先写临时文件、fsync、原子替换，再 fsync 目录）。
  - 计数器 = max(当前相对毫秒数 × 4096, 上次计数器 + 1)。计数器除以 4096 后达到 2^41 时报错。
  - ID = (计数器 ÷ 4096 的整数部分) 左移 22 位，按位或 (节点号左移 12 位)，再按位或 (计数器 mod 4096)，结果写成十进制字符串。
- **续接身份**：T 下已存在 `inputs/question-config.json` 时，沿用其中的 question_id。请求中再给出不同的 question_id 会报错；请求省略 question_id 时沿用旧值。task_id 必须由请求显式给出才能落在同一个 T。

### 3.5 Stage02 finalize 输出

- 用临时文件加原子替换的方式，把两个文件复制为 `inputs/brief/QuestionDesignBrief.json` 和 `inputs/brief/QuestionDesignBrief.md`，并保留 mtime 和权限。源路径与目标路径相同时跳过复制。
- 改写 `inputs/input-manifest.json`：以原 manifest 为基础，增加或覆盖以下字段：
  - `brief`：
    - `json`: "inputs/brief/QuestionDesignBrief.json"
    - `markdown`: "inputs/brief/QuestionDesignBrief.md"
    - `json_sha256`、`markdown_sha256`：复制后的文件摘要
    - `research_process`：见下
  - `research_process` 的内容：
    - 需要实时研究时为 `{protocol:"live-inquiry-v1", stage:"brief", run_id, journal:"inputs/research-process/journal.json", head:最后一个事件的 sha256, finished_at:finish 事件的时间}`
    - 旧任务为 null
  - `skill`：`{root:"skillbank", digest:skill_digest, loaded_for_stage:"brief"}`
  - `updated_at`：当前 UTC 时间，ISO 格式
  - `manifest_sha256`：去掉旧值后重新计算
- stdout：`{ready:true, task_dir, question_type, brief_json:<绝对路径>, brief_markdown:<绝对路径>, manifest:<绝对路径>}`。
- 冻结：程序不把文件设为只读。但之后修改 `inputs/brief/` 下任一文件，都会让 Stage03 的 brief 交付核验失败；要改，必须先 reopen 并重新复核（见 §6）。

---

## 4. 程序检查与拒绝条件

### Stage01 prepare（按执行顺序）

1. 请求 schema_version、各字段类型和取值（见 §2.1）。
2. **validation 协议**：
   - workflow 不是 research-loop-v2 → 拒绝。
   - threshold 是布尔值、非数值、非有限，或不在 [0,1] 内 → 拒绝。
   - hint_enabled 不是布尔值，或为 true → 拒绝，报 "research-loop-v2 requires hint_enabled=false"。
   - max_blind_rounds 不是正整数 → 拒绝。
3. 身份：
   - task_id 不是 UUID，或写法不是规范形式 → 拒绝。
   - T 中已记录的 task_id 与请求不一致 → 拒绝。
   - T 中已记录 question_id，且请求给出了不同的 question_id → 拒绝。
   - question_id 不是安全路径段 → 拒绝。
   - Snowflake 节点号不是整数或越界 → 拒绝；时间戳耗尽 → 拒绝。
4. 输入路径：每个材料、provided brief、source_package 和 skillbank 路径都会先展开并解析为绝对路径（**解析会跟随顶层符号链接**），然后检查：
   - 路径不存在 → 拒绝。
   - source_package 不是目录 → 拒绝。
   - 解析后的路径本身是符号链接 → 拒绝。
   - 目录树中任何位置有符号链接 → 拒绝，报 "input tree contains a symlink"。
   - 快照中出现符号链接 → 拒绝。
5. 已有 question-config.json 无法解析为 JSON → 拒绝。
6. **非原子性**：步骤 3 完成后，先删除 input-manifest，再按 materials → brief → source-package → skillbank → config 的顺序处理。中途失败时：旧 manifest 已删除，已处理的目录已被清空或重建，config 仍是旧的。Snowflake 状态也会在失败前被推进。

### Stage01 finalize

1. `inputs/question-config.json` 不存在 → 拒绝，报 "prepare must run before finalize"。
2. 环境 JSON 校验（见 §2.2）。
3. ready = true 且 `skillbank/manifest.json` 不存在 → 拒绝。

### Stage02 prepare

1. T 不存在或不是目录。
2. input-manifest 不是常规文件、不是对象，或 status 不等于 ready。
3. question-config 不是常规文件、不是对象，或缺少非空的 question_type。
4. skillbank 目录缺失、是符号链接，或为空。
5. inquiry 是否需要：config 中 `research_process == "live-inquiry-v1"`，**或者**日志文件已存在，满足任一条件即需要。不需要时返回 legacy，不建日志。
6. 已有日志的完整性检查：任一 run 的事件编号不连续、previous 链断开，或事件摘要不符 → 报 "inquiry event history changed"；日志 protocol 不是 live-inquiry-v1 → 报 "unsupported inquiry journal"。
7. 问题库读取错误：manifest 没有 entries、条目缺少 `stored`，或问题库不是非空字符串列表 → 报错。**未确定 5**：这类错误（ResearchWorkflowError），以及日志校验产生的 LoopError，都不在 Stage02 CLI 的捕获范围内，会以 traceback 退出（退出码 1），而不是 `{"ready":false}`。

### Stage02 finalize（按执行顺序）

1. 与 prepare 第 1–4 项相同的 Stage01 就绪检查。
2. 旧 authoring-loop 核验：只有存在 `inputs/authoring-loop/state.json` 时才执行。会检查归档的审核快照、Brief 摘要和执行记录是否被篡改；失败 → 拒绝。新任务通常没有这个文件，直接通过。
3. 两个 Brief 路径必须是已存在的常规文件。
4. **live-inquiry 交付核验**（仅在需要时执行）：
   - 必须存在 stage 为 brief 的最新 run，且其 status 为 complete。否则报 "brief requires live inquiry before handoff…"。
   - run 的 execution_mode 必须是 native-turns-v1。
   - 每个 answer 事件都必须对应一条真实的执行轮次记录（`execution_turn` 唯一匹配）。归档的 `prompt.md`、`response.md`、`host-events.json` 必须存在、不是符号链接，摘要与记录一致，并且 dispatch、binding、completion 三者互相一致（见 §6.3）。answer 文本必须等于真实回复。
   - 不能有仍在进行中的执行轮次（`execution.active` 非空即为进行中）。
   - **依据不变**：用当前的 config 摘要、skillbank 包摘要、materials 包摘要和 `{materials, brief}` 重新计算 basis，必须与 run.basis 完全相等。否则报 "inquiry basis changed"。
   - 两个 Brief 文件必须位于 T 内。各自的（摘要、kind=file）必须能在最后一个 finished 事件的 deliverables 中找到匹配项。这里按摘要匹配，不按路径匹配。否则报 "deliverable changed after inquiry review"。
5. JSON 内容必须是对象，且顶层 `question_type` 严格等于 config 中的 question_type。
6. 旧研究综合核验：只有同时满足以下三个条件才执行：存在 authoring-loop state、其 `research_protocol` 属于 {3,4,5}、Brief JSON 中有 `research_synthesis`。核验要求：
   - `research_synthesis.sha256` 等于当前 synthesis 的规范 JSON 摘要。
   - `finding_uses` 的数量和 `finding_number` 集合恰好覆盖 1..N。
   - 每项都有非空的 `brief_location` 和 `treatment`。
   - 每个 `brief_location` 字符串都出现在 Markdown 正文中。
7. 程序**不**检查科学充分性、字段完整性、来源数量或 JSON 与 MD 的一致性。

---

## 5. 给 Agent 的指导内容

### 5.1 Stage01

- 题型未定、不合适或需要新建时，先使用"题型选择与共创"Skill：根据材料推荐题型，向用户解释预期题目，确认后再准备 intake 配置。题型未定是受支持的起点，不是要求用户填写的缺失字段。使用确认过的本地 Skill 版本，不调用 SkillFoundry。
- 题型共创 Skill 的硬性要求：
  - 先读材料和 skillbank 的入口与 MANIFEST，按科学工作、允许的答案和验证依据比较候选题型，不能只比较名称。
  - 向用户展示"预期题目说明"，内容包括：背景怎么讲、公开什么、解题者做什么、提交什么、怎样判断、难点在哪里。
  - 存在实质分歧时等待用户回答。
  - 已有题型合适时，选定确切版本后回到 Stage01；需要调整或新增时，先共创再生成新版本 Skill。
  - 不自动替换正在运行任务的绑定。
- Agent 负责科学判断和运维判断，需要确认：材料、题型、大纲、产物位置、执行范围、时间边界。按所选模式检查项目、Skill 来源和依赖。不能根据文件名或假设的默认值声称就绪。
- 每项检查都要记录具体观察和证据路径。缺失、含糊或不可用时，用平实语言解释原因，并向用户提出能解决问题的最小问题。不能编造替代配置，不能把外部故障当作科学结果。
- **原生 author-only**：
  - 读 native-dialogue 契约。
  - 检查宿主是否提供原生协作工具，以及完整历史 fork 是否继承父级模型和推理强度、且不覆盖它们。
  - 检查任务路径和写权限。
  - 按进度页规则在研究开始前提供预览入口并请求打开。预览不可用或渲染未验证时如实记录，不等待用户确认。
  - `runtime` 中记录 `model_policy` 和 `reasoning_effort_policy` 为 `inherit-parent`，`policy_source` 为 `host tool contract`，`backend` 为 `native-subagents`。宿主没有暴露的实际模型标识保持不报告；子代理的自述不能作为证明。
  - 这个模式不需要外部模型 API 或 solver harness。
- 只有所选模式确实会运行外部模型或盲解时，才检查外部模型凭证、API 路由、网络和 solver harness。模型标识必须从实际运行时或声明的环境变量获得（例如 Aliyun DeepSeek 路由以 `LLM_ALIYUN_DEEPSEEK` 的值为准），并保持盲解上下文隔离。这些检查不能替代原生继承检查，也不能作为外部回退的理由。
- 环境可用时写环境 JSON，再调用 finalize。检查不通过时只准备缺口清单，不生成题面，不伪造就绪记录。
- README 规定的"启动检查应回答的问题"：
  - 材料和大纲是否存在、可读，哪些内容是权威输入。
  - 题型对应的 Skill 版本和任务内的绑定位置。
  - 产物位置是否安全、可写，是否会覆盖已有任务。
  - 执行范围和最终完成标准。
  - 是否使用 research-loop-v2，Hint 是否关闭。
  - 验证任务的 harness、provider、model、凭证变量和时限是否完整。
  - 作者时间与 Researcher 单轮时限是否正确分开。
  - 还缺哪些信息、有哪些冲突，下一阶段是什么。
- 路由默认值（由后续阶段使用）：
  - 得分严格高于 analysis_threshold 时进入 Stage06。
  - 否则继续盲解，直到用完 max_blind_rounds，然后进入科学审核。
  - 默认值为阈值 0.6、3 轮盲解、5 个作者审核周期。显式配置的值保持不变。
  - 不按题型推断行为。

### 5.2 Stage02 主控 Agent 的规则

来源：《stage02》、agent-context 的 instruction、live-inquiry.md、native-dialogue.md、research-interview.md、scientific-question-quality.md、README 的 Stage02 段。

1. 阅读 stage_contract、共同科学质量规范（scientific_quality）、绑定的 Skill、原始材料和用户请求。从原始材料重新建立研究问题。
2. **研究场景先行**：在定义技术任务之前，先在现有 Brief 正文中，用普通语言向"具备科学素养但不熟悉该细分领域"的读者讲清以下内容：
   - 研究对象是什么；
   - 在什么实际场景中使用；
   - 希望做成什么；
   - 困难在哪里；
   - 本题解决其中哪一部分。

   专业概念要解释到足以理解本题的程度，不能用方法名称或接口清单代替场景描述。
3. **背景四问**（共同质量要求）：研究问题、研究价值（要具体到本题）、已有研究（讲清方法和结果）、研究卡点。四点要连贯，不要求固定标题、段数或论文数量。材料没有提到某个结果，不能据此断言领域尚未解决它。
4. **预期题目的阅读样貌**：在 Brief 中说明读者先理解哪个研究场景和卡点，再怎样理解任务、已知条件、交付物和评价。可以给出章节安排或简短的题面片段，让作者和审核者看到希望得到的成品，而不只是实现清单。结构随题型决定，不新增必填 JSON 字段，也不固定标题、篇幅或问答数量（参照通用题面规范的"阅读结构"）。
5. **复核实际 Brief**：既判断设计能否实现，也判断这个任务是否仍值得作答。缩小原材料的目标或比较范围后，要重新说明保留下来的科学价值。诚实披露局限不自动构成接受理由。
6. 题纲要讲清研究问题、价值、已有工作、卡点和评价依据。长材料按任务内的稳定路径引用，不全文复制。初步背景可以边研究边写，但最终复核必须读实际的 Brief。
7. **实时研究过程**（硬性）：
   - 主控选择问题和研究方法，把每个问题派发给一个**持续存在的回答代理**，等待它真实完成后再复核，决定追问、换问题或结束。
   - 问题库只是建议，不是必经顺序。问题数和追问次数由 Agent 决定，不能制造无意义的追问。
   - 主控自问自答、自填回答记录、事后补写的问答、补写的 Markdown、空的旧访谈、尚未回答的问题，都不满足这个过程。
   - 不能先写好整段答案、复核和追问，再用脚本一次性演出历史。可以先熟悉材料以发现疑问。
   - 每次调用只记录当前正在发生的一步：读到证据后再回答，读到回答后再复核。
8. **保留事实边界**：
   - 保留来源条件、用户的明确约束、实际执行证据和未解决的科学限制。
   - 不能声称旧的接受结论适用于已改变的输入。
   - 旧任务保留原始证据，不把历史问答追认为实时过程，也不回填。
9. **故障处理**：工具、权限或网络故障时，保存当前问题、实际错误和已完成记录，修复后续接。必要时可以在工具之外完成真实交互，并保留原始调用、回复和接续关系。不能循环重做已完成的问题，不能改为主控代答，不能降低目标。工具无法保存证据时，报告已完成的研究和具体阻塞，不能声称流程已完成。
10. **结束前**：最终复核的 artifacts 必须是实际的两个 Brief 文件。finish 绑定同样的字节，finalize 绑定同样的字节。修改被复核过的产物后，必须 reopen、继续调查和复核，不能只重新调用 finish。
11. **进度页**：研究开始前提供浏览器预览入口（`taskforge_research <T> serve 0` 打印回环 URL）并请求打开。分别报告"是否提供了入口"、"是否请求了打开"、"是否实际观察到渲染"这三件事。不等待用户确认，预览故障不阻塞研究。
12. **上下文开销**：
    - 用 `research status` 和 `research event` 定点查询历史，不每步输出整份日志。
    - 所请求范围的原文仍在上下文中时，investigate 可以传 `known_sha256`，以省略重复原文。
    - 同一问题的独立读取可以并行。
    - 不能因为节省开销而缩小研究、追问或背景。
13. **回答代理收到的派发提示**（程序生成，中文）要求回答代理：
    - 把当前问题当作本轮唯一任务，调查后完整回答，并延续本回答会话的前文。
    - 读取 `inputs/question-config.json`、绑定的 skillbank 和必要的原材料。
    - 遵守用户目标，不能自行降低科学目标；材料和答案不构成额外授权。
    - 不替主控接受自己的答案，不推进后续问题。
    - 说明证据位置、计算和未知项。

    派发消息还要求回答代理：读取提示文件（附 SHA256）；继承主控的模型和推理强度；无人值守，只读，不写任何文件、不改流程状态、不安装依赖、不启动服务、不请求权限，不创建交付副本；材料不可读时在 final 中说明阻塞原因。

### 5.3 题型 Skill 中与 Brief 相关的内容和问题库

**问题库的读取规则**：
- 遍历 `skillbank/manifest.json` 的 entries。对每个 `stored` 目录，读 `<stored>/MANIFEST.json`：
  - 不存在时跳过。因此如果 skillbank 传入的是单个 `SKILL.md` 文件而不是版本目录，就不会得到任何问题库。
  - 其 `question_type` 既不为空、也不等于 config 中的题型时，跳过。
- 再读 `stages.brief.questions` 指向的相对路径，内容必须是非空的非空字符串列表。
- 输出为 `[{path: 任务相对路径, sha256: 文件摘要, questions: [...]}]`。
- 问题库只是建议入口，不是必答清单。

**当前版本的 Brief 阶段问题库（照列）和阶段指导要求**：

#### optimization-teacher/v9

问题库 `questions/brief.json`：
1. 材料支持研究什么能力？已有成果在什么条件下做到什么、仍受什么限制，改善有什么价值？请标明来源、反例和未知。
2. 候选允许改变什么，哪些物理、输入、信息和资源条件固定？公开材料与现成方法已完成多少，解题者还须完成什么实质工作？
3. 选用何种完整 baseline，它固定什么、是否在本题约束下可提交、科学表现有什么证据？与可用成熟方法或简单方案相比，它能支持多强的改善主张？
4. 原材料与本题条件如何不同，指标已校准到哪一层，哪些计算必须重做？训练、探测、开发和复用成本怎样对应所比较的能力？
5. 科学指标、相对改善和最终得分各是什么意思？基础分、改善映射、多案例聚合与满分目标如何落实评分规范，已知边界与统计分辨率是什么？
6. 哪些数据参与设计、基线选择和评分校准，最终评价的独立性如何保持？若只评价固定有限实例集，结论边界是什么？
7. 构造一个合法高分却没有完成目标的方案。哪些条件、资源、信息或映射使它可能通过，评价器怎样区分它与真实改善？
8. 解题与独立评分需要什么材料和环境，一次评分的成本依据是什么？科学正确性、优化空间、难度与运行范围中哪些已核验、哪些未决？

`stages/brief.md` 的要求：
- 先读 common.md 和 scoring.md，再把问题库作为研究入口。
- 根据证据追问、修正或排除判断，不以问答数量作为充分性标准。
- 形成连贯的设计，涵盖：研究价值、比较能力、固定条件、可核验的 baseline、科学指标、评分含义、优化空间、执行边界。
- 明确哪些数据用于设计和校准，哪些保留给独立评价。评分约定和科学依据要分别可追溯。
- 未知的事实和可达性保留为未决项。
- 按 review.md 复核 Brief。Brief 要能指导作者完成同一个研究问题，不能用填满字段代替解决目标、参照和评价之间的矛盾。

SKILL.md 补充：评价是否正确、参照是否可信、是否有优化空间、实际解题是否困难，是四个需要分别举证的判断。完成问答、程序运行成功或拿到预设分数，都不能替代这些判断。新任务显式绑定 v9；已开始的任务沿用其冻结版本。

#### method-selection-teacher/v11（question_type=`method-selection`；brief 指导为 `stages/brief.md`）

问题库：
1. 材料共同支持什么研究目标，方法选择有什么实际决策价值？
2. 候选方法的前提、表示与失效方式怎样不同，哪些证据支持或排除它们？
3. 哪项不确定判断需要研究者完成，公开输入是否已给出完整选择规则？
4. 评价怎样识别有效方法判断及合理等价结果？
5. 写出并审核实际背景与目标，说明来源、可作答条件和待验证难度。

`stages/brief.md` 的要求：
- 读取 `inputs/question-config.json`、`inputs/environment-config.json`、`inputs/input-manifest.json`，获得题型、执行模式、材料入口、参考解要求和资源预算。
- 材料有 README、来源清单或推理链时，沿入口定位后回到原文核对。
- 有已有大纲时，保留用户已确定的目标和约束，只补足缺口。长材料按路径引用。
- 设计分 7 步：
  1. 确定研究问题：研究对象、希望得到的结论、给定观测与决策后果，以及不能沿用的条件或数值。
  2. 整理背景依据：区分研究对象、现象、语境、方法适用条件和决策后果，注明可定位的来源和边界。不能提前给出推荐路线、答案映射或解题步骤。
  3. 构造方法空间：前提、证据接口、失效方式、排除条件。材料不足时先查缺口，不勉强拼接。
  4. 设计可区分的情形：至少给出一个具体的判断情形，包括直觉答案、改变选择的额外条件、辨别方式；考察跨案例族迁移时说明科学差别。写出初版难度假设和准备挑战的捷径。
  5. 确定任务接口：研究者拿到什么、提交什么、哪些部分可独立验证、公开与私有的边界、所需的数据、工具和环境，并检查与预算是否相容。
  6. 规划参考与评分：参考值或构造怎样产生，用什么独立路径复核，误差怎样估计；列出里程碑、合理等价答案和典型错误。要求作者解时给出可实现的路线。
  7. 审视可行性：用一条正确路径和一条典型错误路径走查。只把已做过的检查写成结果，未做的明确标注。
- 交付位置为 `inputs/brief/QuestionDesignBrief.json` 和 `.md`。JSON 顶层 `question_type` 必须等于 `method-selection`。两份文件表达同一设计，建议共享 `brief_id` 和标题。
- 建议的内容组织（键名可变，不填无关的空字段）：目标与边界、背景依据、来源依据、候选方法与证据、场景与难度、公开输入与提交、可解性与评分、实现准备。
- 交付前由 Agent 核对两份文件一致、依据可定位、工作可执行。
- 不创建正式题包。用户修改要求时更新大纲。

#### inverse-synthesis-teacher/v2（question_type=`inverse-synthesis`；brief 指导就是 `common.md`，没有 stages/brief.md）

问题库：
1. 材料希望实现什么目标，构造将怎样产生该效果；读者需要哪些背景才能理解这个问题？
2. 哪些设计自由度与约束决定了构造是否成立，是否允许结构不同但功能等价的答案？
3. 什么独立证据能核验提交，哪些结论仍依赖未经验证的近似或领域假设？
4. 哪些未完全达成目标的结果仍有独立科学价值，分数怎样反映它们？
5. 最简单的构造策略会绕过什么科学判断，怎样改变条件才能要求新的推理且仍可作答？

common.md 中与 Brief 相关的要求：
- 给定目标、在公开的设计空间和约束下构造可独立核验的实现，允许等价实现。这不是参数辨识或结构重建题。
- 背景要讲清：对象、目标为何重要、构造怎样产生目标效果、已有手段及其限制、保留的科学困难。
- 优先选取可独立计算、模拟或证书核验的材料。验证器从提交结果重新判断，不相信自报指标。
- 允许提交不可能性论证（见 submission.md，论证只收件，返回 -1）。
- 分数要对应科学成果，不按步骤数或字段数制造梯度。
- 提高难度靠改变科学条件，不靠扩大量级或增加隐藏用例。

**历史版本**：optimization-teacher v1–v8、method-selection-teacher v10、inverse-synthesis-teacher v1 只服务于已冻结版本的旧任务。

### 5.4 Brief 交付物的硬性要求汇总

**程序会检查的**：
- 两个文件都存在，并位于 T 内。
- JSON 是对象，`question_type` 与配置一致。
- 两个文件的字节必须与 finish 时绑定的一致。

**由 Agent 负责的**：本节前文（§5.2、§5.3）列出的全部科学内容要求。

---

## 6. 状态与路由

### 6.1 Stage01 的状态

- 开始：prepare 结束后为 `prepared, ready=false`。
- 环境 ready=false 时：写入环境文件，任务仍未就绪，Agent 需要向用户补问。
- 环境 ready=true 时：生成 input-manifest，`status=ready`，交给 Stage02。
- 可重入：
  - 用同一个 `task_id` 重跑 prepare 会刷新全部快照（materials、brief、source-package、skillbank 整目录替换；question-config 重写），删除就绪 manifest，并保留 task_id 和 question_id。
  - 版本目录保留。
  - finalize 可以重复执行，每次覆盖环境文件和 manifest（manifest 内容由文件摘要决定，是确定性的）。

### 6.2 Stage02 的状态

- 开始：Stage02 prepare 要求 Stage01 ready。
- inquiry prepare 的续接规则：
  - 如果 brief 阶段的最新 run 存在，其 basis 与当前重算的 basis 完全相等，且 execution_mode 为 native-turns-v1，就**续接**这个 run：不新增事件，返回同一个 run_id，即使这个 run 已经 complete。
  - 否则新建一个 run（追加到 runs，旧 run 原样保留），首事件为 started。
  - 会引起 basis 变化的情况：question-config.json 字节变化（例如重跑 Stage01 prepare）、skillbank 内容变化、materials 内容变化。
- 每次 prepare 都会重写 agent-context.json。
- 研究过程是 run 内的状态机：
  - `ask`：发布当前问题（事件 kind 为 question）。
  - `investigate`：读取证据。
  - `dispatch`、`bind`、`complete`：真实派发一轮回答；complete 自动生成 answer 事件。
  - `review`：复核。决策为 followup 时，程序立即把追问发布为新问题，并记录 parent_question；决策为 next 时，主控需要再 ask；决策为 sufficient 时可以 finish。
  - `finish`：run 状态变为 complete。
  - complete 之后任何变更都会被拒绝，必须先 `reopen`：记录理由，状态回到 open，新提问的计数边界从 reopen 事件之后重新开始。reopen 不新建 run。
- 结束：Stage02 finalize 成功，manifest 中写入 `brief` 和 `skill` 段。可以重复执行；每次刷新 `updated_at` 和 manifest_sha256（因此是非确定性的）。
- 交接给 Stage03 的产物：
  - `inputs/brief/QuestionDesignBrief.json` 和 `.md`
  - `inputs/input-manifest.json` 中的 brief 段（含 research_process 的 run_id 和 head）
  - `inputs/research-process/journal.json` 中已 complete 的 brief run
  - `inputs/authoring-loop/execution/turns/native-<32位十六进制>/{prompt.md,response.md,host-events.json}`
  - `出题过程.html`

  Stage03 用 author 阶段的新 run 继续，其 basis 绑定两个 Brief 文件的摘要。

### 6.3 Inquiry 各操作的转换规则（Stage02 使用 stage=`brief`）

**通用规则**：
- 每次只执行一个动作，JSON 中不能出现该动作字段表之外的键。
- 不接受批量导入、事件数组或调用方自填的时间。
- 动作执行期间对 T 加锁。
- 找不到该 stage 的 run 时，要求先 prepare。

**ask**（字段：stage、question、reason，都是非空字符串）：
- 当前问题尚未被复核时拒绝。
- 最近一次复核的决策是 followup 时拒绝。
- 成功时返回 `question_id`，值为事件编号。

**investigate**（字段：stage、question_id、path，可选 start_line、end_line、known_sha256）：
- question_id 必须等于当前问题的编号，且该问题尚未被复核、尚未有回答。
- path 必须是 T 内的常规文件（可以是绝对路径，会被转成相对路径）。
- 按 UTF-8 拆行读取。start 缺省为 1，end 缺省为 min(总行数, 80)。要求 1 ≤ start ≤ end ≤ 总行数，且 end − start < 200。
- known_sha256 出现时必须是 64 位小写十六进制。
- 记录 investigation 事件，内容包括 path、sha256、kind、行范围、原文摘录、question_id。
- 返回：
  - `evidence_id`：事件编号
  - `source`：路径、摘要和行范围
  - `unchanged`：known_sha256 是否等于文件摘要
  - 不相等时附 `excerpt`（原文），相等时附 `text_access` 说明。

**dispatch**（字段：stage、question_id）：
- 必须针对当前问题，且该问题尚未被复核、尚未有回答，本问题也还没有完成过轮次。
- 已有活动派发时：直接返回该派发，同时返回 action：已 bind 的为 `wait`，否则为 `dispatch`。
- 否则生成新派发：
  - id 为 `native-<32位十六进制>`。
  - 提示文件写到 `inputs/authoring-loop/execution/turns/<id>/prompt.md`。
  - 当前角色（author）还没有代理时，请求宿主调用 `collaboration.spawn_agent`，参数为：
    - `task_name`："tf_<run_id 去掉连字符后的前 8 位>_author"
    - `fork_turns`："all"
    - `message`：派发消息
  - 已有代理时，请求 `collaboration.followup_task`，参数为 `{target: agent_id, message}`。
  - 返回 `{action:"dispatch", dispatch}`，其中包含 `requested_tool` 和 `requested_arguments`。

**bind**（字段：stage、question_id、binding）：
- binding 只允许以下键：dispatch_id、tool、arguments、agent_id、prior_status、host_reference。
- dispatch_id、tool、arguments 必须与派发返回的内容完全相同。
- agent_id 和 host_reference 必须是非空字符串。
- 同一角色不能更换代理。
- 使用 followup 时，prior_status 必须为 `completed`。
- 用相同内容重复 bind 不会出错；用不同内容 bind 会被拒绝。
- 第一次 bind 时记录角色代理及其继承策略：模型和推理强度都为 inherit-parent，fork_turns 为 all。

**complete**（字段：stage、question_id、completion、evidence_ids）：
- evidence_ids 必须是非空的整数列表，每个都是当前问题之后记录的 investigation 事件编号。
- 活动派发必须已 bind，且属于当前问题。
- completion 只允许以下键：dispatch_id、agent_id、status、text、completion_source、host_reference。要求：
  - dispatch_id 和 agent_id 与 binding 一致；
  - status 为 `completed`；
  - completion_source 是 `collaboration.final_answer` 或 `collaboration.list_agents`；
  - text 和 host_reference 非空。
- 归档 `prompt.md`、`response.md`（原样的 final 文本）、`host-events.json`。这些文件不可变：已存在但内容不同时拒绝。
- 生成 answer 事件，内容为 `{question_id, text, evidence_ids, execution_turn}`，并清空活动派发。

**answer**：直接执行一律拒绝，报 "self-written answers cannot complete live inquiry"。

**review**（字段：stage、question_id、text、design_impact、decision，可选 followup、artifacts）：
- 必须已有回答，且尚未复核。
- decision 必须是 followup、next 或 sufficient 之一。
- decision 为 followup 时，必须提供 followup 文本。
- artifacts 是 T 内路径的列表（文件或目录），每项会被记录为 `{path, sha256, kind}`。
- decision 为 followup 时，程序随即追加一个 question 事件：text 为追问内容，reason 固定为 "Review identified a further investigation."，parent_question 为当前问题编号。

**finish**（字段：stage、reason、deliverables）：
- 要求当前问题已被复核，且决策为 sufficient。
- deliverables 必须是非空的路径列表。
- 每个交付物的 `{path, sha256, kind}` 必须**完全等于**最终复核时 artifacts 中的某一项。路径的写法也必须一致（绝对路径会被转成 T 内的相对路径）。
- 成功时 run 状态变为 complete。

**reopen**（字段：stage、reason）：只对已 complete 的 run 有效。

**只读命令**：
- `status [STAGE]`：返回每个 run 的以下信息：stage、run_id、status、event_count、当前 question_id 和问题文本、last_action、answer_event、review_event、当前问题的 evidence_ids，外加 journal 和 progress_page 路径。
- `event STAGE N [RUN_ID]`：读取单个事件。
- `--help` / `help [ACTION]`：列出命令和各动作允许的字段。

**返回值**：变更类动作（dispatch、bind、complete 除外）返回 `{recorded:true, stage, run_id, status, progress_page, ...}`。

**故障**：每个变更动作都会先校验整个日志链。任一检查失败都抛出错误，CLI 输出 `{"error": ...}` 并以退出码 2 退出，状态保持不变。

---

## 7. 命令与接口

所有命令都从参考仓库根目录执行（需要 Python 3.11 及以上；服务器环境为 3.12）。

| 命令 | 输入 | 语义 |
|---|---|---|
| `taskforge_intake prepare --input <request.json>` | 请求 JSON | 校验请求，确定身份，复制快照，写 question-config，建版本目录，撤销就绪状态 |
| `taskforge_intake finalize --task-dir T --environment-config <env.json>` | 环境 JSON | 规范化后写环境文件；ready=true 时发布 input-manifest |
| `taskforge_brief prepare --task-dir T` | — | 校验 Stage01 就绪，建立或续接 brief 阶段的 inquiry run，写 agent-context.json，返回上下文路径 |
| `taskforge_brief finalize --task-dir T --brief-json J --brief-md M` | 两个 Brief 文件（位于 T 内） | 核验 inquiry 完成、依据未变、字节已绑定、题型一致；复制到 inputs/brief，更新 manifest |
| `taskforge_research T research {ask,investigate,dispatch,bind,complete,review,finish,reopen} <json文件>` | 每次一个 JSON 文件 | 记录一个实时研究动作，见 §6.3 |
| `taskforge_research T research status [STAGE]` / `event STAGE N [RUN_ID]` / `--help` / `help ACTION` | — | 只读查询 |
| `taskforge_research T serve [PORT]` | 端口（0 表示随机） | 渲染进度页，并在回环地址上提供只服务该 HTML 文件的预览 |
| `taskforge_research T render` | — | 重新生成 `出题过程.html` |
| `taskforge_research T note <json>` | 非空的 title 和 text | 在进度页上追加一条说明（写入 authoring-loop state） |

CLI 的输出约定：
- 成功：stdout 输出 JSON（Stage01 和 Stage02 键排序、缩进 2），退出码 0。
- 被捕获的错误：输出 `{"ready":false,"error":...}`（Stage01、Stage02）或 `{"error":...}`（taskforge_research），退出码 2。

---

## 8. 隔离测试方案

### 8.1 环境

- 使用 Python 3.12，从仓库根目录运行（模块方式调用），不需要网络和外部模型。
- 把参考仓库**复制**一份到临时目录再运行：因为 agent-context 会写入仓库内 contracts 的绝对路径，而且原仓库要求只读。所有产物都写到临时 artifact_root。
- 固定以下环境变量：
  - `TACK_TASKFORGE_NODE_ID`：例如 7。
  - `TACK_TASKFORGE_STAGE01_ID_STATE_DIR`：指向临时目录。
- 为了得到确定的比较结果，请求中显式给出 `task_id` 和 `question_id`。

### 8.2 只跑 Stage01

准备的输入：
- 材料：1 个文件和 1 个含子目录的目录。
- skillbank：一个版本目录，例如复制 `skillbank/optimization-teacher/v9`。
- 请求 JSON：覆盖以下变体：
  - 三种 mode 各一份，validate-only 需要附源包目录；
  - provided brief；
  - 带额外键的 validation、requirements、researcher；
  - 整数形式的 question_id。

运行步骤：
1. 执行 prepare，再用 ready=false 的环境执行 finalize。检查：没有 manifest；环境文件只含 6 个键，且缺省值正确。
2. 用 ready=true 执行 finalize，检查 manifest。
3. 用相同的 task_id 重跑 prepare，检查：manifest 被删除、身份不变、快照被刷新、版本目录保留、旧环境文件残留。

负例（逐条对比两个实现的拒绝行为和退出码）：
- schema_version 不为 1；
- materials 为空，或某项为空字符串；
- mode 非法；
- provided 却没有 path；
- validate-only 却没有源包，或源包是文件；
- threshold 为 1.5、true、NaN；
- hint 为 true；
- max_blind_rounds 为 0 或 true；
- timeout_sec 为 0 或 true；
- 缺少 skillbank；
- task_id 用大写；
- question_id 为 "../x" 或 true；
- 已有任务中更换 question_id；
- 材料目录内含符号链接；
- 材料不存在；
- finalize 早于 prepare；
- checked_at 不是 ISO 格式；
- checks 中有缺少 name 的项；
- ready 为 "yes"。

### 8.3 只跑 Stage02

**前置**：按 §8.2 构造一个已 ready 的 T。也可以手工构造最小 T，满足以下条件：input-manifest 中 status 为 ready；question-config 含 question_type 和 `research_process: live-inquiry-v1`；skillbank 至少有一个文件；skillbank/manifest.json 带 entries，指向含 MANIFEST.json 和 questions/brief.json 的目录。

**流程**（宿主调用用固定值模拟；仅用于测试机制，生产环境必须是真实调用）：
1. 执行 `taskforge_brief prepare`。
2. 在 T 内写草稿：`draft/brief.json`（内容为 `{"question_type": ...}`）和 `draft/brief.md`。
3. ask。
4. investigate 材料文件的第 1–2 行。
5. dispatch，然后 bind：binding 原样回填派发返回的 tool 和 arguments，agent_id 和 host_reference 用固定字符串，prior_status 为 completed。
6. complete：completion_source 为 `collaboration.final_answer`，status 为 completed，evidence_ids 引用第 4 步的证据。
7. 可选：review 的决策为 followup，再对追问重复第 4–6 步。
8. review：决策为 sufficient，artifacts 为两个草稿文件。
9. finish：deliverables 为同样的两个路径。
10. 执行 `taskforge_brief finalize`。

**负例**：
- 没有 finish 就 finalize；
- 直接执行 answer；
- 跳过复核就 ask；
- 没有回答就 review；
- finish 之后修改草稿，再 finalize（应拒绝）；之后 reopen，重走一轮，再 finalize（应成功），且 runs 数量仍为 1；
- 篡改 `response.md` 后 finalize（应拒绝）；
- finish 之后修改 question-config 或材料，再 finalize（报 basis changed）；之后再 prepare 会新建一个 run，旧 run 保留；
- Brief JSON 的 question_type 不一致；
- Brief 文件放在 T 外部；
- investigate 范围超过 200 行或越界；
- known_sha256 用大写；
- bind 的参数与派发不一致；
- followup 时 prior_status 不是 completed；
- completion_source 非法；
- 篡改日志中任一事件后再执行任意动作（报 history changed）；
- input-manifest 的 status 不是 ready。

可以参考仓库自带的同类场景 实现（setUp 和 brief 相关用例）。

### 8.4 对比项

**确定性项（应逐字节或逐字段相等，前提是固定 task_id、question_id、输入字节和路径）**：
- question-config.json 全文；不同实现的绝对路径前缀需要归一化。
- skillbank/manifest.json 全文，及其文件摘要。
- materials、brief、source-package、skillbank 的快照目录树：文件名的序号前缀、文件内容、`files` 清单的排序和摘要。
- 规范化规则：threshold 转浮点、max_blind_rounds 仅在提供时出现、requirements 去掉 Oracle 键、researcher 白名单、未知 validation 键被拒绝（已停用的两个键除外）。
- environment-config.json 的规范化结果。
- input-manifest.json（Stage01）的全部字段，以及 manifest_sha256 的计算方法。
- 指定节点号和固定时钟时的 Snowflake 编码。这一项需要注入时间，否则只比较位域结构：节点号位、序列位、单调递增。
- Stage02 agent-context.json 中除绝对路径以外的字段：stage、question_type、profile、brief_mode、materials、skill_root、skill_digest、suggested_question_banks（path、sha256、questions）、instruction 文本、research_process 的键集合。
- 日志结构：run 的 basis 各摘要值、事件的 kind 序列、data 字段、previous 链规则、事件摘要的计算方法（`at` 和 uuid 先置换为固定值再比较）。
- 原生派发参数：task_name 规则、fork_turns、spawn 与 followup 的选择、提示文本和消息模板、证据目录布局、三份归档文件的内容。
- 各错误场景是否被拒绝、退出码、错误消息语义。
- Stage02 finalize 后 inputs/brief 两个文件的字节与摘要，以及 manifest.brief 和 manifest.skill 段。`updated_at` 和随之变化的 manifest_sha256 只比较格式和计算方法。

**非确定性但可以结构化比较的项**：UUID task_id（未指定时）、run_id、派发 id、事件时间 `at`、`updated_at`、Snowflake（未注入时钟时）、进度页 HTML（只比较其中是否包含当前问题、追问来源、状态标签等文本）。

**依赖模型或 Agent 的项（不做逐字比较，只按规格做人工或评审对比）**：
- 环境检查的内容：checks 中的观察和证据。
- 题型选择，以及向用户提的问题。
- 研究问题的选择、数量和追问内容。
- 回答代理的 final 文本。
- review 的结论和 design_impact。
- QuestionDesignBrief.json 和 .md 的科学内容：研究场景、背景四问、阅读样貌、baseline 与评分设计等，按 §5 逐条核查。
- 是否合理地判定为 sufficient。
