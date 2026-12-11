# Spec：论文插件族（paper-core · reproduce · taskforge）与计算镜像

> **2026-11-22：本文中 taskforge 的全部内容（§6、`taskfoundry-lavas`、相关里程碑与试点）已废止，代码已删除；出题、解题、评分改由 `question-plugins.md` 规定。**

- 状态：草案 v0.7（2026-11-18）
- 范围：在 Tack / DSH 上实现两类论文工作：**复现论文结果**与**以论文为种子的任务式出题**；两者共用一套**wise-compute 基础镜像 + 可组合 Feature + Lavas**的计算环境
- v0.2 变更：新增 §4 计算环境与镜像；题目包改为用 Compute Profile 声明环境；门槛改为在 Lavas 上执行
- v0.3 变更：
  - molq 内核（Go）只新增**外部调度器协议**，Lavas 调度器改为独立的 Python 包，不进内核（§4.6.3）
  - 基础镜像统一为单独构建的 **wise-compute 基础镜像**，能力全部通过 Feature 叠加（§4.2）；与开发用的 devbox 无关
  - 示例和首批科学 Feature 用 CP2K；v1 只接受开源软件，暂不处理商业许可证
  - willmat-pipeline 只作为思路来源，本设计的接口、流程和数据结构都是自己的
- v0.4 变更：新增 LAMMPS、GROMACS 等首批 Feature 与 capability 命名规则（§4.3）；新增 §12 首批试点（MDArena 中的 REXEE 文献），里程碑验收改为以试点为准
- v0.5 变更：每个软件 Feature 都支持 `latest` 和文献指定的版本（§4.3.1）；版本解析写入 lock（§4.4）；claim 清单记录文献中的软件版本（§3.2）；reproduce 以文献版本为主、`latest` 为对照（§5.5）
- v0.6 变更：Lavas 接口按官方 SDK 源码与只读调用确认（§4.5，Q8 已解决）
- v0.8 变更（2026-11-18）：全部仓库在 `dev` 上开发。**§5 reproduce 以 Tack dev 的 `@tack/reproduce`（data-only 插件，research + molab）为准**，本 spec 的 §5 实现已移出（备份于 `archive/tack-feat-paper-plugins-*`）；molq dev 的 `molq.image` 只提供库接口，镜像准备经 `wisehub compute prepare` 调用。
- v0.7 变更：**出题流程以 TaskFoundry 为准**（§6 重写）：taskforge 改为 TaskFoundry 的宿主适配 + Lavas 盲解服务 `taskfoundry-lavas` + wisehub 镜像；旧程序门槛全部废弃。单一存储根；盲解作业用 molq-lavas `isolate: project` 只挂自己的 experiment 文件夹（§4.8）。Lavas 内部服务按手册跳过 TLS 校验，机器本地配置放在 `/root/.config/wise/`（§4.6）
- 参考：
  - OmniQ / Residual Agents — arXiv:2611.02833（复现任务、spec 与 criteria 分离、源头问题分级、残差经验）
  - AutoSupervision — arXiv:2607.27845（论文切块、证据定位、意见→回应→修订→是否解决）
  - **TaskFoundry（github.com/iProzd/TaskFoundry）：出题流程的权威**（§6）
  - Terminal-Bench-Science（harbor-framework/terminal-bench-science，Apache-2.0）：Harbor 任务包结构
  - 《Wise Compute：可组合计算镜像设计规范 v1.0.0-draft》及其最小复现 `/root/work/wise-compute-mvp`（Feature、Compute Profile、lock、compose_key、构建与执行解耦）
  - molq 0.9 开发约定与 `docs/spec/molq-1-0-principles.md`、`molq-1-0-runtime-spec.md`
  - Lavas API（Image Build 与 Job）：字段以 Lavas 官方文档为准
  - willmat-pipeline：只借鉴思路（镜像构建前后核对 digest、目标不可覆盖、创建请求按名字对账而不盲目重试、构建后以 registry digest 作为身份），不沿用其接口、流程和数据结构
- 明确不做：willmat-pipeline 式的流程。

---

## 1. 目标与非目标

### 1.1 目标
1. **reproduce**：复现一篇论文的全部结果，或由人选定的部分结果；产出可复用、带证书的工作流，并记录论文自身的问题。
2. **taskforge**：以论文为素材，按 TaskFoundry 流程产出科研题：先研究与设计、再出题包、再用真实隔离限时的盲解检验，科学判断由 agent 完成（§6）。
3. **存储无关**：插件不认识任何存储后端，只告诉 agent"存成什么知识、引用什么"；有 harness 时由 harness 决定落点，没有时按同构的文件布局落盘。
4. **宿主无关（taskforge）**：taskforge 只依赖 DSH 的公开扩展点，可以装在任意 DSH-based 框架中。
5. **环境可组合、可复现**：所有计算环境都由"**wise-compute 基础镜像** + Feature"组合而成，锁定到 digest；在我们的机器上通过 **Lavas Image Build** 构建，作为 **Lavas Job** 执行。

### 1.2 非目标
- 不评判论文科学上是否正确。reproduce 的证书只证明"按 spec 可复现"。
- 不做大规模自动出题后按模型失败率筛选（§6.6 R4）。
- **molq 不内置镜像构建**（molq 原则 48："container builder 不属于 1.0 范围"）。molq 只提供准备 hook，构建由外部准备器负责（§4.6.1）。
- **自定义调度器不进 molq 内核。** 内核只暴露外部调度器协议；Lavas 等平台的调度器作为独立进程实现（§4.6.3）。
- v1 不做 GPU 任务、多容器 sidecar 任务、多架构镜像；结构预留，门槛不支持。
- v1 不处理商业许可证软件；所有 Feature 都必须是开源软件。

### 1.3 硬性约束
- **C1 插件中不出现 molab。** 三个插件包的源码、persona、SKILL.md、工具描述中都不得出现 `molab`（不区分大小写）。CI 加 lint：`rg -i molab packages/{paper-core,reproduce,taskforge}` 命中即失败。宿主相关的映射只写在本 spec 的 §8 和 Tack 的 bundle 配置里。（molq、Lavas、wisehub 属于计算层，不受此限。）
- **C2 由代码判定的门槛不能被 LLM 推翻。**
- **C3 证据必须可核对**（§3.3）；没有可核对证据的 LLM 判断按无效处理。
- **C4 门槛结果绑定内容哈希**（§6.3）。
- **C5 知识文档的 frontmatter 只使用通用键**：`class`、`name`、`created_by`、`created_at`、`tags`。插件自有的结构化数据写在正文的 fenced JSON 块中，或写进登记的文件。
- **C6 构建与执行解耦。** 执行端（Lavas Job、本地 docker）只引用 `repo@sha256:<digest>`，不引用 tag，不在执行时安装任何东西；环境信息只从镜像的 OCI label 读取。
- **C7 镜像只由 Feature 组合。** 题目包、复现包中不允许手写 Dockerfile；需要新能力时新增或修改 Feature（§4.3）。导出给 Harbor 的 Dockerfile 由 lock 自动生成。

---

## 2. 包与依赖

| 包 / 组件（暂定名） | 类型 | 依赖 | 说明 |
|---|---|---|---|
| `@molcrafts/paper-core` | 普通 npm 库，**不是插件** | 无 DSH 依赖 | 论文切块、结果清单、证据契约、意见账本、残差经验、知识契约文本 |
| `@tack/reproduce` | Tack 插件 | paper-core、`@tack/research` | 依托 Tack research 的 Delegation、门禁、预算、等待和唤醒 |
| `@molcrafts/dsh-taskforge` | 纯 DSH 插件 | paper-core、DSH 公开扩展点、TaskFoundry（固定 commit）；盲解经 `taskfoundry-lavas`（§6.4） | 可装在任何 DSH 宿主中 |
| `wisehub` | Python CLI + 库，独立仓库 | devcontainer CLI（解析与本地构建）、registry 访问 | Feature 编排器：解析、兼容性检查、锁定、渲染、构建、验证。由 wise-compute-mvp 产品化（§4.4） |
| `wisehub` 的 Lavas 构建后端 | wisehub 内的 backend | Lavas API、内部 Harbor | §4.5 |
| `wisehub` 的 molq 准备器 | wisehub 内注册的 entry point | molq Python SDK | 实现 molq 的 `ImagePreparer`（§4.6.1） |
| molq 内核（Go） | molq 仓库内改动 | —— | 外部调度器协议与 `external` 调度器（§4.6.3）；Job 级容器镜像字段 `Execution.container`（§4.6.2） |
| molq Python SDK | molq 仓库内改动 | —— | `ImagePreparer` hook 与 `molq image prepare`（§4.6.1）；外部调度器的 Python 实现框架 `molq.scheduler_plugin`（§4.6.3） |
| `molq-lavas` | 独立 Python 包 | molq Python SDK（`scheduler_plugin`）、Lavas API | Lavas 调度器，作为外部调度器进程由 molq serve 启动（§4.6.3） |
| `wise-compute` 仓库 | 镜像与 Feature 仓库（可与 wisehub 同仓） | —— | wise-compute 基础镜像的定义、共享 Feature 库、审批日志（§4.2、§4.3） |

插件包结构与写法：每个插件都是标准 Tack/DSH 插件包，`package.json` 声明 `keywords: ["tack-plugin"]` 和 `dsh.bundle.patch`，`cordis.patch.yml` 插入插件行。工具采用与 `packages/research/src/tools/types.ts` 相同的"运行时中立 ToolSpec + `dsh/` 适配层"写法。插件自带的 SKILL.md 通过 DSH skill registry 注册（`dsh-skill-filesystem` 的 `bundledSkillDir`，或插件自己的 provider；实现时以实际 API 为准）。

---

## 3. paper-core

### 3.1 论文切块

`paper_ingest(pdf_path) → paper/`

```
paper/
  paper.json      {"sha256": "...", "title": "...", "doi": "...", "pages": 23,
                   "extractor": "pymupdf@x.y|pdftotext@x.y", "ingested_at": "..."}
  blocks.jsonl    每行一个块
```

块的结构：
```json
{"id": "p7.3", "page": 7, "kind": "paragraph|figure|table|equation|caption|method|si",
 "section": "Methods > Simulation details", "text": "...", "bbox": [x0,y0,x1,y1]}
```
- ID 规则：正文为 `p<页>.<页内序号>`，补充材料为 `s<页>.<页内序号>`。同一个 `sha256` 下 ID 稳定，重新切块必须得到相同的 ID。
- 图和表单独成块，正文取图注；`figure` 块额外记录 `label`（如 `Fig. 3b`）。
- 抽取器采用适配器：优先 PyMuPDF，回退 `pdftotext -layout`；都不可用时返回明确错误，不自行降级。
- PDF 本身不复制，只记录路径和哈希。

### 3.2 结果清单（claim inventory）

`paper_claims(paper/, draft) → claims.json`：由 LLM 起草，代码校验。

```json
{"paper_sha256": "...",
 "claims": [
  {"id": "C03", "kind": "figure|table|value|trend|conclusion",
   "statement": "Fig. 4: REXEE solvation free energy of anthracene agrees with HREX and EE within statistical error",
   "anchors": [{"block": "p7.3", "quote": "activation energy of 0.22 eV"},
               {"block": "p8.1", "quote": "Fig. 3"}],
   "depends_on": ["C01"],
   "requires": {"capabilities": ["gromacs", "ensemble-md", "mpi"], "data": ["anthracene topology named in SI"],
                "software": [{"name": "gromacs", "version": "2022.5", "anchor": {"block": "s3.2", "quote": "GROMACS 2022.5"}},
                             {"name": "ensemble-md", "version": null, "anchor": null}]}}
 ]}
```
- `requires.capabilities` 使用 §4.3 的 capability 词汇，供环境准备直接使用。
- `requires.software` 记录文献给出的软件版本，每条都带锚点；文献没写版本时 `version` 和 `anchor` 都为 `null`，不得猜测。版本写到什么精度就记录到什么精度（例如只写了 `2022` 就记 `2022`，不补成 `2022.5`）。上例中的版本号只是格式示意。
- 代码校验：每条 claim 至少一个 anchor，每个 anchor 的 `quote` 必须在对应块中命中（§3.3）；`depends_on` 无环且引用存在；`id` 在本论文内唯一、发布后不复用。

### 3.3 证据引用契约

```json
{"ref": "block:p7.3" | "file:<相对包根的路径>#L120-L131",
 "quote": "20–300 字符的原文摘录"}
```
`evidence_check(evidence[], roots)`：
- `block:`：块存在，`quote` 在块文本中命中。
- `file:`：文件存在，行区间合法，`quote` 在区间内命中。
- 命中规则：归一化空白、Unicode NFKC、大小写后，子串精确匹配；数值部分不做模糊匹配。
- 任一证据未命中，整条判断标为 `unverifiable`（C3）。

### 3.4 意见/解决账本

`ledger.jsonl`，只追加，放在包根下：
```json
{"seq": 12, "type": "finding",  "id": "F7", "source": "review|critic|judge|trial|cheat|human|env",
 "severity": "critical|major|minor", "criterion": "ground_truth_provenance",
 "text": "...", "evidence": [...], "at": "...", "by": "..."}
{"seq": 13, "type": "response", "finding": "F7", "text": "改用生成器参数作为真值",
 "changes": ["file:generator/generate_data.py#L40-L72"], "at": "...", "by": "..."}
{"seq": 14, "type": "resolution", "finding": "F7", "label": "resolved|partial|unresolved",
 "evidence": [...], "at": "...", "by": "..."}
{"seq": 15, "type": "approval", "gate": "G5", "subject_hash": "...", "decision": "approve|reject",
 "at": "...", "by": "<宿主提供的身份>"}
```
- `resolution` 的证据必须指向修订后内容中的位置。
- finding 的状态由最新的 `resolution` 决定；未解决的 `critical` finding 阻止包进入下一阶段。
- `resolution` 只能由非作者的会话或人写出。
- 账本可由代码完整重放。

### 3.5 残差经验库

```json
{"id": "R004", "status": "proposed|approved|retired",
 "failure": "agent 以小体系代替指定体系且未说明",
 "diagnostic": "比较 executor 日志中的原子数与 spec 要求",
 "remedy": "执行前打印体系规模，与 spec 不符则停止并报告",
 "scope": {"domain": "materials", "roles": ["executor", "critic"]},
 "evidence": [...], "approved_by": "...", "approved_at": "..."}
```
- `proposed` 只能由经验提炼写入，`approved` 只能经人工审批（G4）。
- 检索：按 `scope.roles` 和 domain 过滤后注入对应角色的 brief；v1 不做向量检索。
- 只更新经验层，不改动模型、角色和编排代码。

### 3.6 知识契约（插件发给 agent 的唯一存储指令）

paper-core 导出 `knowledgeContract(kind: "reproduce" | "taskforge")`，返回下面这段 markdown，由插件放进自己的 SKILL.md 和 persona，**不得出现任何具体存储后端名**（C1）：

> **如何保存你的工作**
>
> 你产出的东西分两类：**知识文档**和**登记的文件**。
>
> 1. 如果你的环境提供研究记录工具（skill），就通过它保存：按下表写入相应类型的知识文档，把产出文件登记为可引用的文件，并用它返回的引用相互链接。不要手工模仿它的目录结构。
> 2. 如果没有这样的工具，就在工作根目录下保存：
>    - 知识文档写成 `knowledges/<slug>.md`，以 YAML frontmatter 开头，只使用 `class`、`name`、`created_by`、`created_at`、`tags` 这几个键；其余结构化内容放在正文的 ```json 代码块里。
>    - 登记的文件放在 `assets/<slug>/` 下：载荷文件或目录，加一份 `asset.json`，内容为 `{"id","title","sha256","created_at","origin":{"kind":"produced|imported","by","from"}}`。`id` 使用 UUIDv7。
>    - 文档之间的引用写作 `[@<role> <label>](<target>)`，`target` 为相对路径。
> 3. 所有 Report、Finding、Observation 都必须至少引用一个登记的文件。
> 4. 不要复制论文 PDF，只引用它的路径和哈希。
> 5. 镜像不是文件：引用镜像时写它的 `repo@sha256:<digest>` 和 lock 文件，不要导出镜像本身。

| 内容 | class | 必须引用（role） |
|---|---|---|
| 论文 | `Literature` | — （正文中写 PDF 路径与 sha256） |
| 切块与结果清单 | 登记的文件 `paper/`、`claims.json`，并写一篇 `Note` 说明 | `@source` 论文 |
| 复现 spec、出题 proposal | `Plan` | `@source` 论文；`@claims` claims.json |
| critic / judge / 评审 / 试做 / 作弊分析 | `Report` | `@evaluates` 被评对象；`@evidence` 证据文件 |
| 复现结论、题目发布结论 | `Finding` | `@evidence` 对应 Report 和登记的包 |
| 论文源头问题、残差经验条目、环境问题 | `Observation` | `@source` 论文块或运行记录 |
| 复现包、题目包、门槛证据、日志、Compute Profile 与 lock | 登记的文件 | — |

---

## 4. 计算环境与镜像

### 4.1 模型

```
wise-compute 基础镜像（唯一、最小、内部 Harbor、固定 digest）
   + Feature（原子能力：devcontainer-feature.json + install.sh + 兼容性元数据）
   ── Compute Profile（声明需要什么）──▶ wisehub 解析/检查/锁定
   ── lock（base digest + 每个 Feature 的内容 digest + 选项 + capability）
   ── compose_key（lock 的规范化哈希，即组合缓存身份）
   ──▶ 构建后端（Lavas Image Build | 本地 devcontainer/docker）
   ──▶ PreparedImage（repo@sha256:<digest> + labels + smoke 结果）
   ──▶ 执行（Lavas Job | 本地 docker），只引用 digest（C6）
```

术语：

| 术语 | 定义 |
|---|---|
| **wise-compute 基础镜像** | 所有计算镜像共用的唯一底座，只含 OS 和运行约定（§4.2），按 digest 引用。它与开发用的 devbox 镜像无关：devbox 是开发机，从不作为作业镜像提交 |
| **Feature** | 一项原子能力，格式遵循 devcontainer Feature 标准；兼容性元数据放在 `customizations.wisehub` 中 |
| **Compute Profile** | `compute.yaml`：基础镜像、平台、Feature 及选项、目标仓库名。只声明需要什么，不写怎么装 |
| **lock** | `wisehub.lock.json`：base 的 digest、闭包内每个 Feature 的版本、内容 digest、选项、是否直接请求，以及解析出的 capability |
| **compose_key** | lock 的规范化哈希；同一个 compose_key 只构建一次（组合缓存） |
| **PreparedImage** | 构建并验证后的结果：`reference`（`repo@sha256:...`）、`compose_key`、`capabilities`、smoke 结果、构建回执 |

### 4.2 wise-compute 基础镜像

**一个基础镜像，所有能力都靠 Feature 叠加。** 它单独定义、单独构建，不从 devbox 或任何开发镜像派生。

内容（只包含运行约定，不包含任何科学软件或语言运行时）：
- 上游 `ubuntu:24.04`，同步进内部 Harbor 后按 digest 固定；
- `ca-certificates`、`locales`（`en_US.UTF-8`）、`tzdata`、`tini`（PID 1）、`bash`、`curl`；
- 非 root 用户 `wise`（uid/gid 10001），工作目录 `/workspace`；
- 目录约定：`/opt/wise/`（Feature 安装记录 `install.log`、smoke 脚本）、`/opt/wise/env.d/`（Feature 导出的环境变量片段，由入口脚本按名字顺序加载）；
- 软件源配置入口：`/etc/wise/mirrors.env`，由构建参数写入（§4.3 镜像源），本身不写死任何地址；
- label：`org.wise.base.version`、`org.wise.base.source`（上游 digest）。

不包含：Python、MPI、BLAS、编译器、科学软件、agent 客户端。这些全部由 Feature 提供。

定义与版本：
```
wise-compute/
  base/Dockerfile            唯一允许手写的 Dockerfile（C7 的例外）
  base/base.json             {"version": "2026.11.1", "upstream": "ubuntu@sha256:...",
                              "image": "harbor.will/wise/wise-compute-base@sha256:...",
                              "transport_tag": "2026.11.1", "platform": "linux/amd64",
                              "provides": {"os": "ubuntu-24.04", "libc": "glibc-2.39"}}
  features/<id>/             共享 Feature
  approvals.jsonl            G6 审批日志
```
- 基础镜像本身也通过 Lavas Image Build 构建（§4.5），构建成功后把 digest 写进 `base.json`。
- 版本号按日期；新版本不覆盖旧版本。已有的 lock 继续引用旧 digest，只有显式 `wisehub compute lock --update` 才会升级。
- 发布新版本基础镜像需要人工审批（G6），审批时附带所有共享 Feature 在新底座上的 smoke 结果。

### 4.3 Feature 规范

目录结构（与 wise-compute-mvp 一致）：
```
features/<id>/
  devcontainer-feature.json
  install.sh
```

`devcontainer-feature.json` 中的 wisehub 元数据：
```json
{"id": "cp2k", "version": "1.0.0",
 "options": {"version": {"type": "string", "default": "latest"},
             "variant": {"type": "string", "default": "psmp"}},
 "dependsOn": {"./features/openmpi": {}, "./features/openblas": {}, "./features/scalapack": {}},
 "installsAfter": ["./features/libxc"],
 "customizations": {"wisehub": {
   "provides": {"cp2k": "${version}"},
   "requires": ["mpi", "blas", "scalapack"],
   "smoke": "cp2k.psmp --version | head -1 && mpirun -n 2 cp2k.psmp -i /opt/wise/smoke/cp2k/h2o.inp -o /tmp/h2o.out && grep -q 'ENERGY|' /tmp/h2o.out",
   "license": "GPL-2.0-or-later",
   "network": "build-only",
   "tier": "shared|project"
 }}}
```

LAMMPS Feature：
```json
{"id": "lammps", "version": "1.0.0",
 "options": {"version": {"type": "string", "default": "latest"},
             "packages": {"type": "string", "default": "MOLECULE,KSPACE,RIGID,MANYBODY,EXTRA-PAIR,EXTRA-MOLECULE"},
             "plumed": {"type": "string", "enum": ["none", "plumed"], "default": "none"}},
 "dependsOn": {"./features/openmpi": {}, "./features/fftw": {}},
 "installsAfter": ["./features/python", "./features/plumed"],
 "customizations": {"wisehub": {
   "provides": {"lammps": "${version}"},
   "requires": ["mpi", "fftw"],
   "smoke": "mpirun -n 2 lmp -in /opt/wise/smoke/lammps/in.melt -log /tmp/melt.log && grep -q 'Loop time' /tmp/melt.log",
   "license": "GPL-2.0-only",
   "network": "build-only",
   "tier": "shared"
 }}}
```
- `packages` 是 LAMMPS 的 CMake 包列表，属于 Feature 选项，计入 compose_key；`plumed=plumed` 时额外要求 `plumed` capability。
- smoke 跑 LAMMPS 自带的 LJ melt 示例（2 个 MPI rank），确认 MPI 构建可用。

GROMACS Feature 的选项与约束（首批试点需要，§12）：
- 选项 `version`（默认 `latest`，按 §4.3.1 解析）、`mpi`（`thread-mpi` 或 `mpi`）、`plumed`（`none`、`native` 或 `patched`）。
- `plumed=native` 使用 GROMACS 2025 起提供的原生 PLUMED 接口（更早的版本选 `native` 时在 plan 阶段报错）；`plumed=patched` 使用 PLUMED 源码补丁，只支持与该 PLUMED 版本匹配的 GROMACS 版本（如 2024.3）。alchemical metadynamics 需要后者，因为只有补丁版支持 PLUMED 与 GROMACS 的能量耦合。
- 两种构建都提供 `gromacs` capability，所以**不能同时出现在一个镜像中**；需要两种构建时使用两个 Compute Profile。这是有意为之：一个镜像里出现两个 `gmx`，PATH 顺序会悄悄决定用哪个，正是 capability 冲突检查要防止的情况。

首批共享 Feature（M0）：
- 基础与并行：`python`、`numpy`、`openmpi`、`mpich`、`mpi4py`、`openblas`、`scalapack`、`fftw`、`libxc`；
- 模拟引擎：`cp2k`、`lammps`、`gromacs`、`plumed`；
- 自由能与分析：`ensemble-md`、`alchemlyb`（含 `pymbar`）、`mdanalysis`；
- 评测：`pytest-ctrf`（verifier 用，版本固定）、`agent-harness`（trial 用）。

#### 4.3.1 版本：`latest` 与文献指定版本

**每个软件 Feature 都必须同时支持 `latest` 和文献中指定的版本。** `version` 选项接受三种选择器：

| 选择器 | 例子 | 含义 |
|---|---|---|
| `latest` | `latest` | 解析时该软件最新的正式发布版本（不含 beta、rc） |
| 精确版本 | `2022.5`、`stable_2Aug2023`、`2024.1` | 就是这个版本 |
| 系列 | `2022`、`2022.*` | 该系列中最新的补丁版本；用于文献只写到大版本的情况 |

- **解析只在锁定时发生。** `wisehub compute lock` 把选择器解析成精确版本，连同源码来源一起写入 lock；compose_key 用解析后的精确版本计算。镜像 label 和 `provides` 中的版本都是解析后的值，`latest` 永远不会出现在镜像或执行端（C6）。已有 lock 时不重新解析，`latest` 不会在两次运行之间悄悄变化；只有 `--update` 才重新解析。
- **版本目录**：每个 Feature 声明自己的版本来源和支持范围，放在 `customizations.wisehub.versions`：
  ```json
  "versions": {
    "source": {"kind": "github-releases|git-tags|url-index", "repo": "gromacs/gromacs",
               "pattern": "^v(?P<version>\\d{4}\\.\\d+)$"},
    "artifact": "https://ftp.gromacs.org/gromacs/gromacs-${version}.tar.gz",
    "supported": ">=2019",
    "recipes": [
      {"range": ">=2023", "toolchain": {"gcc": ">=11", "cmake": ">=3.18"}},
      {"range": ">=2019 <2023", "toolchain": {"gcc": ">=9 <=12", "cmake": ">=3.13"},
       "patches": ["patches/2019-2022-gcc12.patch"]}
    ]
  }
  ```
  - `source` 说明如何列出全部发布版本，供解析 `latest` 和系列选择器使用；
  - `artifact` 是源码包的地址模板；解析时下载并记录 sha256，构建时校验；
  - `supported` 是这个 Feature 能构建的版本范围；超出范围的版本在 plan 阶段报错，**不静默换成相近版本**；
  - `recipes` 按版本区间给出不同的构建方式：工具链要求、CMake 选项、补丁。install.sh 按解析出的版本选择 recipe。
- **老版本的工具链**：wise-compute 基础镜像自带的编译器较新，老版本软件可能编译不过。`recipes` 中的 `toolchain` 要求由工具链 Feature（`gcc`、`cmake`，各自也支持版本选择器）满足：wisehub 在 plan 阶段把工具链要求加入闭包，并检查冲突。一个镜像中同时出现两个软件、对工具链要求不相交时，plan 报冲突，需要拆成两个 Profile。
- **统一入口**：不同版本的可执行文件名可能不同（例如 `gmx` 与 `gmx_mpi`），Feature 负责在 `/usr/local/bin` 下提供统一的入口名，smoke 和上层只使用统一入口。
- **smoke 覆盖**：smoke 命令必须对 `supported` 范围内的所有版本都成立。CI 对每个共享软件 Feature 至少构建并 smoke 两个版本：`latest`，以及 `supported` 范围的下限。
- **lock 中的记录**：
  ```json
  "gromacs": {"version": "1.0.0", "digest": "sha256:...",
              "options": {"version": "2022", "mpi": "thread-mpi", "plumed": "none"},
              "resolved": {"version": "2022.6", "selector": "series",
                           "source": "https://ftp.gromacs.org/gromacs/gromacs-2022.6.tar.gz",
                           "sha256": "...", "recipe": ">=2019 <2023", "resolved_at": "..."}}
  ```
- **Python 包**（`ensemble-md`、`alchemlyb`、`mdanalysis` 等）同样遵守这套规则：`latest` 解析为 PyPI 上的最新正式版本，精确版本和系列同理；解析结果连同 wheel 或 sdist 的 sha256 写入 lock，安装时校验哈希。

规则（来自 wise-compute 规范及 MVP 复现结论）：
- **原子化**：一个 Feature 只提供一项能力；共享依赖通过 `dependsOn` 声明，闭包中只安装一次。
- **capability 命名**：ABI 类 capability 用通用名（`mpi`、`blas`、`scalapack`、`fftw`、`python-abi`），同一镜像中只能有一个提供者；软件类 capability 以软件名命名（`gromacs`、`lammps`、`cp2k`），值为版本，因此不同软件可以共存，同一软件的两种构建不能共存。
- **capability 兼容性由 wisehub 检查**：同一 capability 由多个 Feature 提供时报冲突（例如 openmpi 与 mpich 同时提供 `mpi`）；`requires` 未满足时报缺失。**不静默补全或替换**用户的选择（MVP 用例 C2、C3）。devcontainer CLI 本身不做这层检查，这是 wisehub 唯一自研的逻辑。
- **smoke 必填**：每个 Feature 都有一条能在镜像内运行的冒烟检查；科学软件的 smoke 要跑一个最小的真实计算（如 CP2K 的 H2O 单点能），而不只是打印版本号。smoke 用到的输入文件放在 Feature 目录的 `smoke/` 下，安装到 `/opt/wise/smoke/<id>/`。
- **license**：必填，写 SPDX 标识；v1 只接受开源许可证，wisehub 在 plan 阶段拒绝其他取值。
- **network**：`build-only` 表示只在构建期联网；运行期一律不依赖网络。
- **tier**：
  - `shared`：放在共享库中，修改需要通过 smoke 加人工审批（G6）；
  - `project`：放在题目包或复现包的 `features/` 下，只对本包生效，只需 smoke 通过。一个 project Feature 被两个以上的包复用时，应提议升级为 shared。
- **镜像源**：install.sh 通过 wisehub 注入的构建参数获取 apt/pip/conda 镜像源和代理，不得写死外部地址。
- **本地路径约束**（MVP 发现 1）：本地 Feature 的 `dependsOn` / `installsAfter` 写成 `./features/<id>`，相对生成目录的 `.devcontainer/` 解析；wisehub 生成时按固定布局复制 Feature。发布到 OCI registry 后改用 OCI 引用。

### 4.4 wisehub 编排器

由 `/root/work/wise-compute-mvp/wisehub.py` 产品化，命令保持 MVP 的形态：

```
wisehub compute plan   --profile compute.yaml | --with a,b,c   # 解析闭包 + 兼容性检查，不构建
wisehub compute lock   --profile compute.yaml [--update]        # 写 wisehub.lock.json；已有 lock 时复用 digest
wisehub compute render --lock wisehub.lock.json --format devcontainer|dockerfile
wisehub compute build  --lock wisehub.lock.json --backend lavas|local [--tag-repo ...]
wisehub compute verify --image repo@sha256:... --backend lavas|local   # 逐个跑 smoke
wisehub compute show   --image repo@sha256:...                    # 读 OCI label
```

行为要求：
- **锁定必须复用**：已有 lock 时复用其中的 digest 和已解析的软件版本，只有显式 `--update` 才重新解析基础镜像 tag 和 `latest`、系列选择器（MVP 发现 4；§4.3.1）。
- **`wisehub compute versions <feature>`**：列出某个 Feature 可解析的全部版本、`latest` 当前解析到哪个版本、`supported` 范围，供人和 agent 在写 Profile 前查询。
- **lock 补充 Feature 内容 digest**：本地 Feature 不在原生 lockfile 覆盖范围内，wisehub 记录 Feature 目录的内容 digest，只改脚本不改版本号也会改变 compose_key（MVP 用例 C8）。
- **compose_key 规范化**：显式写出默认值与省略默认值得到相同的 compose_key（MVP 用例 C6）。
- **组合缓存**：构建前先按 compose_key 查已有镜像（Harbor 中 tag 为 `ck-<compose_key[:16]>` 的镜像），命中就直接返回其 digest，不重新构建。
- **OCI label**：镜像带以下 label，执行端只从 label 读取环境信息（C6）：
  - `org.wise.compose_key`
  - `org.wise.lock`：lock 的 sha256
  - `org.wise.capabilities`：JSON
  - `devcontainer.metadata`：devcontainer CLI 写入
- **退出码**：0 表示成功；2 表示兼容性错误（冲突或缺失）；3 表示构建失败；4 表示 smoke 失败；5 表示后端结果不确定（需要对账，§4.5）。

### 4.5 构建后端：Lavas Image Build

在我们的机器上，生产构建一律使用 Lavas Image Build。本地 devcontainer/docker 后端只用于开发调试，结果不能用于题目发布或复现证书。

**接口**（已按官方 SDK `lavas==0.12.0` 源码和只读调用确认，见 `pilot-rexee/docs/interfaces.md` 的 "Lavas API facts"）：
- API 地址 `http://api.lavas.will`（内网明文 HTTP；`https://lavas.will` 是控制台，不是 API），认证头 `X-API-Key`；`/dynamic` 的响应统一包在 `{RetCode, Msg, ReqUuid, Result}` 中。
- `CreateImageBuild` 只接收 **Dockerfile 正文**，没有构建上下文；构建完成后由 Lavas 直接推送到 `ImageNames` 中的每个地址，不需要另配 registry 推送凭证。个人项目为 `harbor.will/personal-<用户名>/`。
- wisehub 自带一个很薄的 Lavas 客户端，只封装创建、查询、按名字列出、日志、取消这几个调用，直接解码原始响应，不依赖 SDK 的响应模型。API key 从配置指定的环境变量读取，不写进任何文件。

**渲染**：
- wisehub 用 `render --format dockerfile` 生成**自包含的 Dockerfile**：每个 Feature 的 install.sh 以 heredoc 形式内联进各自的 `RUN` 步骤，选项以 `ENV` 或 `ARG` 注入，按 devcontainer 解析出的安装顺序排列。
- 原因：Lavas 的 `ImageBuild` 只携带 Dockerfile 正文，不支持构建上下文（已确认），所以 Feature 必须内联。
- 渲染结果的 sha256 记入构建回执；同一份 lock 必须渲染出字节完全相同的 Dockerfile。

**基础镜像传输**：
- Lavas 构建要求基础镜像来自内部 Harbor，且构建接口只接受 tag。
- 渲染时把 `FROM <repo>@sha256:<d>` 改写为 `FROM <repo>:<transport_tag>`；构建前后各向 Harbor 核对一次该 tag 的 digest 等于 `d`，任一次不等就判定构建失败。

**目标与幂等**：
- 目标 `harbor.will/<project>/<family>:ck-<compose_key[:16]>`；`family` 由 Compute Profile 命名，`project` 来自配置。
- **目标不可覆盖**：创建前查询 Harbor，目标已存在时直接读取其 digest 复用，不再构建。
- 构建名确定：`wise-<family[:24]>-<compose_key[:16]>`。
- 创建前先按名字列出已有构建：恰好一个匹配就复用；多于一个就报错。
- **创建请求不盲目重试**：请求结果不确定（超时、连接中断、响应无法解析）时，按名字对账；对账不出唯一结果就返回退出码 5，由人处理。
- 构建状态的唯一来源是 Lavas 和 Harbor；wisehub 只在本地缓存构建回执，回执丢失时可以按名字和目标 tag 重新对账得到。

**身份**：
- 构建器不返回镜像 ID。构建成功后从 Harbor 读取目标 tag 的 digest，作为 PreparedImage 的 `reference`。从此只使用 digest（C6）。
- 构建回执 `build-receipt.json`：`{compose_key, lock_sha256, dockerfile_sha256, base: {requested, transport, digest}, target, digest, lavas_build_id, started_at, finished_at}`。

**验证**：构建完成后，wisehub 以该 digest 提交一个 Lavas Job，逐个运行闭包内 Feature 的 smoke，并检查 label 中的 capability 与 lock 一致。全部通过才产出 PreparedImage。

**资源与配额**：构建默认使用 `cpu=4, memory=16 GiB`；资源组、用户组来自配置。构建和 smoke 作业都打上 `wise-compose-key` 标签，便于清理和对账。

### 4.6 molq 增强

#### 4.6.1 镜像准备 hook（`ImagePreparer`）

与 molq 现有设计一致：`Environment` 是无副作用的 argv 包装器，`Artifact.deliver()` 是显式的、独立于作业的操作。镜像准备同样做成**显式操作**，molq 只负责找到并调用准备器，**自己不构建**（原则 48）。

Python SDK：
```python
class ImagePreparer(ABC):
    """Turn a compute profile into an image the target can run, or fail."""
    @abstractmethod
    def prepare(self, request: ImageRequest) -> PreparedImage: ...

@dataclass(frozen=True)
class ImageRequest:
    profile: Mapping[str, Any]        # Compute Profile 内容（不是路径）
    platform: str = "linux/amd64"
    target: str | None = None         # 镜像将在哪个 cluster 上运行，供准备器选择后端
    lock: Mapping[str, Any] | None = None   # 已有 lock 时传入以复用

@dataclass(frozen=True)
class PreparedImage:
    reference: str                     # repo@sha256:<digest>，必须带 digest
    compose_key: str
    capabilities: Mapping[str, str]
    lock: Mapping[str, Any]
    receipt: Mapping[str, Any]         # 后端回执
```
- 注册：entry point 组 `molq.image_preparers`，名字到类；wisehub 注册 `wisehub-lavas` 和 `wisehub-local`。
- 调用：`mq.prepare_image(request, preparer="wisehub-lavas") -> PreparedImage`；CLI 为 `molq image prepare --preparer wisehub-lavas --profile compute.yaml [--lock ...]`，输出 JSON。
- molq 校验返回值：`reference` 必须是 `repo@sha256:<64 hex>`，否则抛出结构化错误。准备器自身的错误原样传出，不包装成"成功"。
- 没有安装任何准备器时，返回明确的"不可用"错误，不降级。
- 这个 hook 只存在于客户端，不进入 serve 进程和 RPC 协议，所以不违反"业务逻辑只有一份实现"：准备逻辑本来就不属于 molq。

#### 4.6.2 Job 级容器镜像

- 在 Lavas 上，镜像就是整个作业的运行环境，不是一层命令包装，所以需要在公共 Job schema 中增加领域字段：`Execution.container = {image: "repo@sha256:...", env?: [...], workdir?: "..."}`。
- 渲染（由各调度器决定）：
  - Lavas 调度器（外部，§4.6.3）把它渲染为作业的容器镜像；
  - `shell` 可以渲染为 `docker run --pull=never ...`（复用 `DockerEnvironment` 的规则），或者明确报不支持；
  - `slurm`、`pbs`、`lsf` 明确报不支持（继续使用 `ApptainerEnvironment` 包装命令）。
- `image` 必须带 digest，schema 校验时拒绝 tag 引用（C6）。
- 按 molq 约定修改 `tools/build_contract.py`，重新生成协议和客户端类型，不手改生成文件。

#### 4.6.3 外部调度器协议

**原则：自定义调度器不进内核。** 内核（Go serve 进程）只新增一个 `external` 调度器：它本身不含任何平台逻辑，只把 `Scheduler` 接口的调用转发给一个外部进程。Lavas 调度器用 Python 写成独立包，作为这个外部进程运行。以后接入其他平台（K8s、其他云）也走同一个协议，内核不再改动。

**内核侧改动**（`scheduler/scheduler.go` 等）：
- `Create` 增加分支：`cluster["scheduler"] == "external"` 时创建 `External`，它实现现有的 `Scheduler` 接口（10 个方法），每个方法都转发为一次协议调用。
- cluster 配置：
  ```json
  {"id": "lavas", "scheduler": "external",
   "external": {"command": ["molq-scheduler-lavas"], "name": "lavas",
                "timeout_seconds": 60, "max_concurrency": 4,
                "config": {"api": "https://lavas.will", "api_key_env": "LAVAS_API_KEY",
                           "resource_group": "cpu", "user_group": "...",
                           "storage": {"artifacts": "..."}, "ttl_seconds": 600}},
   "transport": {"kind": "none"}}
  ```
  - `command` 是 serve 主机上的可执行文件（argv，不经 shell）；
  - `config` 原样交给外部进程，内核不解释其中的任何字段；
  - 外部调度器自己负责与平台的 I/O，所以 `transport` 为 `none`（新增的 transport 种类，表示内核不为该 cluster 做目标 I/O）。
- 进程模型：每个 cluster 一个长驻子进程，由 serve 按需启动；崩溃后下一次调用时重启。调用有界并发（`max_concurrency`）和超时（`timeout_seconds`）。serve 退出时关闭子进程，但**不取消任何已提交的作业**。

**协议**：子进程的 stdin/stdout 上走 JSON-RPC 2.0，复用 molq 公共 RPC 的约定（具名参数、1 MiB 帧上限、结构化错误）；stderr 作为诊断日志，由内核按行转发到 serve 日志。

| 方法 | 对应 `Scheduler` 方法 | 参数 → 结果 |
|---|---|---|
| `scheduler.hello` | （握手） | `{molq_version, contract_sha256, config}` → `{name, molq_version, contract_sha256}`；molq 1.0 之前协议没有独立版本号，两边的 `contract_sha256` 必须完全一致，否则内核拒绝使用该调度器 |
| `scheduler.validate` | `Validate` | `{spec}` → `{}` 或结构化错误 |
| `scheduler.render` | `Render` | `{spec, directory}` → `{text}`（平台原生表示，供 dry-run 和调试） |
| `scheduler.submit` | `Submit` | `{spec, directory, request_key?}` → `{job}` |
| `scheduler.recover_submission` | `RecoverSubmission` | `{directory, native_id?, name?, since, indices?}` → `{job}` 或 `OUTCOME_UNKNOWN` |
| `scheduler.query_many` | `QueryMany` | `{ids, project_root}` → `{jobs: {id: job}}` |
| `scheduler.list` | `List` | `{project_root}` → `{jobs: [job]}` |
| `scheduler.history` | `History` | `{ids}` → `{jobs: {id: job}}` |
| `scheduler.history_range` | `HistoryRange` | `{since, until}` → `{jobs: [job]}` |
| `scheduler.requeue` | `Requeue` | `{job}` → `{}` |
| `scheduler.cancel` | `Cancel` | `{job}` → `{result}` 或 `OUTCOME_UNKNOWN` |

- `job` 的线上格式就是内核 `Job` 结构的 snake_case 形式（`native_id`、`members`、`state`、`raw_state`、`exit_code`、`failure_reason`、`native_diagnostic`、`stdout_path`、`stderr_path`、`submitted_at`、`started_at`、`ended_at` 等）。`state` 必须是 molq 已标准化的状态之一，平台原始状态放在 `raw_state`。
- 方法、参数、结果的 schema 写进 `tools/build_contract.py`，由它生成 `protocol/contract.json` 和 Python 类型，与公共 RPC 同源，不手写第二份。
- 错误：外部进程返回的结构化错误原样透传给客户端；子进程启动失败、握手不一致、超时都映射为内核的结构化错误（`SCHEDULER_UNAVAILABLE`、`SCHEDULER_CONTRACT_MISMATCH`、`SCHEDULER_TIMEOUT`）。**submit 和 cancel 超时一律返回 `OUTCOME_UNKNOWN`**，内核不重发，交给 `recover_submission` 对账。
- 状态真相仍在平台：外部调度器不得自建作业状态库；内核也不为外部调度器另存作业状态（与现有原则一致）。

**Python 实现框架**（molq Python SDK 新增 `molq.scheduler_plugin`）：
```python
class SchedulerPlugin(ABC):
    name: str
    def __init__(self, config: Mapping[str, Any]) -> None: ...
    @abstractmethod
    def validate(self, spec: JobSpecWire) -> None: ...
    @abstractmethod
    def submit(self, spec: JobSpecWire, directory: str, request_key: str | None) -> JobWire: ...
    # render / recover_submission / query_many / list / history / history_range / requeue / cancel 同理

def serve_stdio(plugin_factory: Callable[[Mapping[str, Any]], SchedulerPlugin]) -> NoReturn:
    """握手、分发、错误映射、帧大小检查；插件只实现业务方法。"""
```
- `JobSpecWire`、`JobWire` 由契约生成，插件不手写线上结构。
- 框架负责校验插件返回的 `state` 取值、把 Python 异常映射为结构化错误；插件抛出 `OutcomeUnknown` 时如实返回 `OUTCOME_UNKNOWN`。

**`molq-lavas`（Python 包）**：
- 控制台入口 `molq-scheduler-lavas`，主函数就是 `serve_stdio(LavasPlugin)`（`LavasPlugin` 继承 `SchedulerPlugin`）。
- 映射：

| molq | Lavas |
|---|---|
| `Execution.container.image` | 作业的容器镜像（必须带 digest；没有 `container` 字段时 `validate` 报错） |
| `Resources`：`cpus_per_task × tasks`、内存、GPU | 作业的 CPU 核数、内存（字节换算为平台单位并向上取整）；GPU v1 不支持，`validate` 报错 |
| `Execution.units` | 单 unit 直接作为容器命令；Sequence/Parallel 使用内核已有的 allocation wrapper 渲染逻辑生成脚本（通过 `scheduler.render` 的结果复用，不在插件中重写一份） |
| `request_key` | 作业标签 `molq-request-key`；`recover_submission` 按该标签和名字查找 |
| 作业名 | `molq-<run_id>`，确定、可对账 |
| 平台重试 | 一律关闭（平台侧重试次数为 0），失败与重试由上层决定 |
| 存储 | 按 cluster `config.storage` 挂载；作业的 `directory` 必须位于挂载的共享存储之下，否则 `validate` 报错 |
| 状态 | 平台状态归一化为 molq 状态；原始状态写入 `raw_state`，平台诊断写入 `native_diagnostic` |
| 日志 | `stdout_path` / `stderr_path` 指向共享存储中的日志文件；作业命令由 wrapper 重定向输出到这两个文件 |

- **TLS**：按 Lavas 手册，内部 `*.will` 服务（Lavas、harbor.will）不做证书校验，由配置项 `insecure_skip_verify: true` 显式开启（molq-lavas cluster config 与 wisehub `[lavas]`/`[harbor]`）；该项与 `ca_file`、`pin_sha256` 互斥。机器本地配置放在 `/root/.config/wise/`（`molq-lavas-cluster.json`、`wisehub.toml`、`lavas.env`），不进仓库。
- Lavas 作业的具体字段以 Lavas API 文档为准，插件只在一个模块中拼装平台请求，便于随平台版本调整。

### 4.7 镜像在两个插件中的角色

| 角色 | 组成 | 用途 |
|---|---|---|
| **task-env** | 基础镜像 + 题目所需的科学 Feature | `task.toml` 的 `docker_image`：盲解 solver 与 verifier 的执行基础环境（§6.5） |
| **researcher** | task-env 的 lock + `agent-harness` Feature | 盲解中 researcher harness 运行的镜像 |
| **verifier**（可选） | task-env + 评分额外依赖 | 只在评分需要 task-env 以外的依赖时使用 |
| **repro-exec** | 基础镜像 + claim `requires.capabilities` 对应的 Feature | reproduce 的 executor 运行计算 |

- 题目镜像的 Compute Profile 放在 TaskFoundry 任务目录的 `inputs/compute/<role>/`，不进题包；digest 写进 `task.toml`。
- researcher 镜像是在 task-env 的 lock 上追加 `agent-harness`，两者的差异只有这一个 Feature，可以由 lock 比对证明。

### 4.8 执行与隔离

- **存储**：只用一个存储根（试点为 `/mdata/lijichen`）。每次运行是同一个 project 下的一个 experiment 文件夹。
- **出题、复现等宿主侧工作**：读权限由 agent harness 控制。
- **盲解与评分作业**（TaskFoundry：不得把完整题包或个人存储挂进解题沙盒）：molq-lavas `isolate: project`，作业**只挂自己的 experiment 文件夹**（`MountOverride{MountPath: <根>, SubPath: <文件夹>}`，容器内出现在根路径处），排除其他所有挂载路径。solver 文件夹只含公开文件；`tests/` 只进 verifier 文件夹；提交在宿主侧封存后才交给 verifier（§6.4）。
- molq 的作业目录 `<project>/.molq/jobs/<run_id>` 只是 project 文件夹里的日志子目录，不单独挂载。
- **网络**：solver 和 verifier 作业都可以联网（Lavas 没有断网开关）。solver 的提示由服务在题面前加一段指示（`researcher.directive`，不改题包）：可以联网安装软件、阅读 `resource.json` 列出的文档和仓库；**不得检索或阅读与本题相关的论文、预印本、综述等文献，也不得搜索本题、其来源或答案**。
- **资源**：沿用题目 `task.toml` 中 `[environment]` 和 `[verifier.environment]` 的资源声明，映射为 Lavas 的 cpu/memory。

---

## 5. reproduce 插件（`@tack/reproduce`）

### 5.1 定位
测的是**论文**能否被复现。每个 claim 单独判定，范围可以是全部 claim，也可以是人选定的子集。

### 5.2 角色

| 角色 | 能看到 | 不能看到 | 产出 |
|---|---|---|---|
| Planner | 论文、spec、claims、经验库（planner 部分） | criteria | 子计划依赖图与环境需求 |
| Executor | 论文、spec、自己负责的子计划、经验库（executor 部分） | criteria、其他子计划的 critic 意见原文 | 代码、运行记录、数据、图、`report.md` |
| Critic | 论文、spec、执行记录、经验库（critic 部分） | criteria | 子计划判定 |
| Probe（诊断） | 同 critic，加上失败的子计划 | criteria | 假设和小实验结果 |
| Judge | spec、**criteria**、完整工作区 | —— | 逐 claim 的问题清单 |
| Distiller | 失败与修复的执行记录 | —— | `proposed` 状态的残差条目 |

### 5.3 复现包结构
```
<paper-slug>-repro/
  paper/ claims.json            来自 paper-core
  scope.json                    {"claims": ["C01","C03"], "mode": "all|subset", "excluded": {"C05": "原因"}}
  spec.md                       目标图表、通用规则、论文特定说明、可自由选择项
  criteria.sealed.json          {"sha256": "...", "sealed_at": "...", "location": "插件私有目录"}
  plan.json                     子计划 DAG，每个子计划引用一个环境
  env/<env-id>/compute.yaml     该环境的 Compute Profile
  env/<env-id>/wisehub.lock.json
  env/<env-id>/prepared.json    PreparedImage（reference、compose_key、回执）
  features/<id>/                本包的 project Feature（可选）
  work/<subplan>/               executor 工作区
  verdicts/critic-<subplan>-<n>.json
  verdicts/judge.json
  source-issues.json
  certificate.json
  ledger.jsonl
```

### 5.4 Criteria 封存
- `repro_spec` 写入 spec，并接收 criteria 正文。criteria 正文写到**插件私有目录**（配置项 `privateDir`，默认 `<DSH home>/reproduce/sealed/<包id>/`），必须位于 worker 的可访问范围之外；包内只保留哈希。
- criteria 内容：每个 claim 的结构性要求、定量检查点（参考值加容差，或者斜率、比值、排序、趋势这类相对判据）、必须核对的实验参数和关键计算步骤、每条判据的严重性（`critical` 或 `advisory`）。
- 拦截：插件挂载工具执行前的钩子，拒绝除 judge 会话以外的任何会话访问 `privateDir`（包括 bash 和文件工具中出现该路径的情况）。
- 拆封：`repro_judge` 只在 scope 内所有子计划都通过 critic 后才能调用；调用时把 criteria 注入 judge 的 brief，同时把 criteria 登记为文件，并核对哈希。
- 已知局限见 §11 Q4。

### 5.5 环境准备
- Planner 为每个子计划声明环境：从 claims 的 `requires.capabilities` 推出 Compute Profile，写入 `env/<env-id>/compute.yaml`。
- **版本：文献版本为主，`latest` 为对照。**
  - 每个子计划的主环境 `env/<env-id>/` 使用文献指定的版本：文献给了精确版本就用精确版本；只给到大版本就用系列选择器；没给版本就用 `latest`，并记一条 I 级源头问题（"文献未给出软件版本"），附上论文中提到该软件的锚点。
  - 文献版本不在 Feature 的 `supported` 范围内，或者无法构建时，不自动换版本：记一条源头问题，交给人在 G2 决定（扩展 Feature 支持该版本、改用相近版本，或者把相关 claim 移出范围）。人决定改用的版本写进 spec，证书中如实记录。
  - 可选的对照环境 `env/<env-id>-latest/` 全部使用 `latest`。是否对照由 G1 决定；启用时，judge 对每个 claim 分别给出两套环境下的判定。两者不一致时记为一条 `version_sensitivity` 观察，写入 Observation 文档，不影响以文献版本为准的主判定。
- `repro_env` 工具：先运行 `wisehub compute plan` 检查兼容性，再通过 molq 的 `ImagePreparer`（`wisehub-lavas`）准备镜像，把结果写入 `prepared.json`。兼容性错误、构建失败、smoke 失败都写成账本中 `source: env` 的 finding。
- **缺能力时的处理**：executor 不得在运行期安装软件（C6）。需要新能力时：
  - 现有 Feature 加选项能解决 → 修改 Compute Profile 后重新准备；
  - 需要新 Feature → 在本包的 `features/` 中新增 project Feature（必须带 smoke），重新准备；
  - 需要修改 shared Feature 或基础镜像 → 提出 G6 审批，等待处理；
- 证书记录每个子计划实际使用的镜像 digest、lock 哈希，以及每个软件的"文献版本 / 实际使用版本 / 选择器"三元组。

### 5.6 流程与状态

```
scoping → spec_review → planning → env_preparing → executing ⇄ critiquing → judging → certifying → distilling → done
                                          ↑                └→ diagnosing ┘
                                          └──── 能力缺失时回到这里
任意状态 → blocked（等人） / stopped
```

| 步骤 | 工具 | 由谁判定 | 规则 |
|---|---|---|---|
| 切块和结果清单 | `paper_ingest`、`paper_claims` | 代码校验 | §3.1、§3.2 |
| 选范围 | `repro_scope` | **人（G1）** | `mode=all` 时纳入全部 claim，并按 `depends_on` 闭包补齐依赖 |
| spec 与 criteria | `repro_spec` | **人（G2）** | 人确认 spec 和 criteria，确认后封存 |
| 规划 | `repro_plan` | 代码校验 | 每个 scope 内的 claim 恰好属于一个子计划；DAG 无环；每个子计划写明计算预算、完成标准和环境；附 `shared_interpretation` |
| 环境 | `repro_env` | **代码** | §5.5；镜像 smoke 未通过不得进入执行 |
| 执行 | `research_dispatch`（executor） | — | brief 中注入经验条目；先跑最小的可精确求解实例，并估算最大规模的耗时；计算以 Lavas 作业提交，镜像固定为 `prepared.json` 中的 digest |
| critic | `repro_critic` | LLM，证据由代码核对 | 判定 `pass`、`local_repair` 或 `new_approach`；必须核对数值来源；同时核对运行记录中的镜像 digest 与 `prepared.json` 一致 |
| 诊断 | `repro_diagnose` | LLM 投票 | 3 个 probe 各自提出假设并做小实验；由 3 个 critic 会话排除"只为贴合原图"或违反 spec 的方案，再多数投票 |
| 方法解释变更 | `repro_reinterpret` | 代码 | 修改 `shared_interpretation` 后，重新打开受影响的子计划 |
| judge | `repro_judge` | **代码汇总** | 有任何 critical 问题且证据可核对，该 claim 失败；`advisory` 问题不影响判定 |
| 源头问题 | `repro_source_issue` | LLM 提出，**人定级** | I：可由代码或常识补全；II：论文局部错误，需专家判断；III：无法调和 → 从 scope 中排除并保留记录 |
| 证书 | `repro_certify` | **人（G3）** | §5.7 |
| 经验提炼 | `repro_distill` | **人（G4）逐条审批** | §3.5 |

预算沿用 Tack research Delegation 的 `worker_usd`、`worker_runs`、`executions`；镜像构建计入 `executions`。单篇论文默认墙钟时间上限 24 小时（见 §11 Q6）。

### 5.7 证书
```json
{"paper_sha256": "...", "criteria_sha256": "...", "spec_sha256": "...",
 "scope": ["C01","C03"],
 "results": {"C01": "pass", "C03": "pass"},
 "excluded": {"C05": "source-issue-III"},
 "environments": {"env-md": {"image": "harbor.will/...@sha256:...", "lock_sha256": "...",
                             "software": {"gromacs": {"paper": "2022", "used": "2022.6", "selector": "series"}}},
                  "env-md-latest": {"image": "harbor.will/...@sha256:...", "lock_sha256": "...",
                                    "software": {"gromacs": {"paper": "2022", "used": "2025.4", "selector": "latest"}}}},
 "version_sensitivity": {"C03": "consistent"},
 "agents": [{"role": "executor", "provider": "...", "model": "..."}],
 "workflow": "<登记的复现包引用>",
 "attests": "reproducibility-under-spec",
 "issued_at": "...", "approved_by": "..."}
```
- `attests` 固定为 `reproducibility-under-spec`。
- v1 不做数字签名，只记录内容哈希。

---

## 6. taskforge 插件（`@molcrafts/dsh-taskforge`）：TaskFoundry 的宿主适配

### 6.1 定位与权威
- **出题流程以 TaskFoundry（`github.com/iProzd/TaskFoundry`，固定 commit `3b19039`，本机检出 `/root/work/TaskFoundry`）为准**。阶段、合同、题型 Skill、题包格式、版本规则和路由全部沿用它，不在 taskforge 中重写或改写。偏离 TaskFoundry 只在本节"偏离与理由"中列出，每条必须有确切理由。
- 核心原则（摘自 TaskFoundry，原文为准）：程序只管输入快照、身份、版本、摘要、运行证据和阶段边界；研究问题是否成立、题面是否忠实、评分是否区分科学进展、下一步修题还是重构，由 agent 读材料、题包和 trace 后判断。**任何程序状态都不能代替科学审核**。
- taskforge 自身只做三件事：
  1. **宿主适配**：把 TaskFoundry 的阶段 CLI 和 `authoring_loop` 研究接口暴露为 DSH 工具，把各阶段 Skill 交给 agent，按 §3.6 告诉 agent 用哪类知识保存 Brief、经验卡、审核与盲解证据；
  2. **执行服务**：提供 TaskFoundry Stage04 要求的"真实、隔离、限时"盲解服务（`taskfoundry-lavas`，§6.4）；
  3. **镜像**：用 wisehub 构建 `task.toml` 引用的不可变镜像（§6.5）。

### 6.2 流程（TaskFoundry 原样）
```
启动检查 → Stage01 输入与环境就绪 → Stage02 实时研究与设计简报（Brief）
→ Stage03 初版题包与整题审核
→ [只出题] Stage08 冻结
→ [出题并验证] Stage04 隔离限时盲解（research-loop-v2，默认阈值 0.6，最多 3 轮）
     得分 > 阈值 → Stage06 原因调查（经验卡）→ Stage07 科学重构（新 vN）→ Stage04
     全部 ≤ 阈值 → 整题科学审核 → Stage08 发布 / 回到 Stage07
     执行或评价缺陷 → 修复当前版本（保留轮次与证据）→ Stage04
```
- **实时研究**（`contracts/live-inquiry.md`）：ask → investigate → dispatch/bind → complete → review → finish，只追加、带服务器时间，`出题过程.html` 实时展示。主控不能自问自答或事后补写。
- **题型 Skill**：`skillbank/<type>/vN` 按任务绑定并快照；Stage02 通过 MANIFEST 读取 Brief 问题库，Stage06/07 由 agent 显式提交问题与来源收据。
- **版本**：格式、公开契约、评分器、运行配置的问题在当前 vN 直接修复，盲解轮次继续计数；只有 Stage07 的科学重构才创建新 vN，并从第一轮盲解重新开始。
- **平台故障**：网络、模型、执行器、沙盒或评分器故障记 `platform_failure`，不给科学分数，不消耗轮次。
- **Oracle 可选**：没有 Oracle 门、审核次数上限或固定问题清单；`solution/solve.sh` 可选。

### 6.3 题包（TaskFoundry `artifact-contract-v1`，Harbor 1.3）
```
problem/
  instruction.md            题面：独立、来源可追溯的科研背景（研究问题/价值/已有研究/卡点）+ 任务、输入、输出、约束、验收
  instruction_ch.md, instruction_en.md, interpretation.md   （Stage08）
  task.toml                 schema_version="1.3"；[task].name；[environment] workdir + docker_image=<repo>@sha256:...；
                            顶层 artifacts=[{source="/app/outputs", destination="outputs"}]；[agent].timeout_sec；
                            [verifier] environment_mode="separate", timeout_sec
  environment/              解题侧唯一的公开文件来源；不得含 Dockerfile/Compose、答案、检查器、凭证
  environment/resource.json 外部软件/算法/数据的来源、用法、科研条件、获取限制
  environment/resources.yaml 资源是外部获取、捆绑还是预装
  tests/test.sh             只送入独立评分沙盒；成功和失败路径都写有限 reward
  solution/                 可选，只供出题侧
trace/                      研究、审核、盲解、经验卡、重构证据
source_materials/
```
- 任务目录（`inputs/`、`skillbank/`、`artifacts/<question-id>/vN/{problems,trace,changelog}`）由 TaskFoundry 的 Stage01 创建。
- **compute profile 和 lock 不进题包**：放在任务目录的 `inputs/compute/<role>/{compute.yaml,wisehub.lock.json}`，构建结果的 digest 写进 `task.toml`（§6.5）。

### 6.4 盲解执行服务 `taskfoundry-lavas`
TaskFoundry 不实现执行服务，只规定其收据与结果；我们在 Lavas 上实现：
- `ready`：校验当前题包摘要（与 TaskFoundry `package_digest` 相同）、`docker_image` 必须带 digest、`[agent].timeout_sec` 与 researcher 时限一致、verifier 为 `separate`；只读探测 Lavas；写出 service-ready 收据（`session_id`、`package_sha256`、`runtime{timeout_sec, limit_enforced, isolation, ...}`），由 agent 调用 `python -m stage04_blind service-ready`。
- `run --round N`：
  1. 为本轮新建 experiment 文件夹 `<runs_root>/<question>/<vN>/round-NN/<execution_id>/{solver,verifier}`；
  2. solver 文件夹**只放** `environment/` 的内容、`instruction.md` 和启动脚本；`tests/`、`solution/`、trace、Brief、经验卡和旧提交都不进；
  3. solver 作业用 molq-lavas `isolate: project`：**只挂这个文件夹**（MountOverride 的 SubPath），不挂题包、不挂个人存储；容器内把它复制到 `workdir`，全新上下文启动 researcher harness，`timeout -k 30 <agent.timeout_sec>` 落实时限，结束后把 `artifacts` 目录拷回文件夹；
  4. 宿主侧拒绝符号链接、硬链接、特殊文件和超限输出，**封存**提交（排序 tar + 逐文件 sha256 + 归档 sha256）；
  5. 封存的提交与 `tests/` 复制进 verifier 文件夹，独立的 verifier 作业运行 `tests/test.sh`，读取 reward；
  6. 写出 Stage04 结果（`mode=blind`、`round`、`execution_id`、`service_session_id`、`package_sha256`、`status`、`score`、`elapsed_sec`、`termination`、`solver_context=fresh`、`submission`、`diagnostics`），由 agent 调用 `stage04_blind record`。
- 完成闹钟（`contracts/blind-alarm.md`）：服务在 solver 真正启动时写 `started.json`，结束时写 `process.json`；`tf_blind` 随即用 TaskFoundry 自己的 `stage04_blind.alarm_cli arm`（`CODEX_THREAD_ID` 由插件按调用会话生成）登记，并以独立进程启动 `alarm_cli run`。TaskFoundry 的 queue 二进制由插件提供的 `tf-queue` 代替：它把消息写入插件的投递目录，插件把消息作为后续消息送回发起盲解的会话；宿主不能唤醒会话时，消息保留，`tf_blind_status` 会显示。事件 ID、去重和 ack 规则不变。
- 解题者输出含符号链接、硬链接、特殊文件或超限时，按 0 分记为有效结果（不是平台故障），解题者不能借此逃避低分。
- 逆合成题：reward 为 -1 且提交含 `submission.json`（`type: impossibility`）和 `impossibility.md` 时，按 TaskFoundry 记为 `impossibility_submitted`，交专门评判；其他题型的 -1 是无效 reward。
- verifier 作业的资源取 `task.toml` 的 `[verifier.environment]`（或 `[verifier]`）的 `cpus` / `memory_mb`，没有时沿用 `[environment]`。
- `regrade`：只用同一份封存字节重新评分，不重新解题。
- 平台故障判定：提交失败、镜像拉取失败、无 solver 退出码的失败/取消、harness 缺失、verifier 崩溃或 reward 缺失/无效。

### 6.5 镜像
- `task.toml` 的 `docker_image` 是干净的执行基础环境：wise-compute 基础镜像 + 题目需要的科学 Feature，由 wisehub 锁定并经 Lavas 构建，按 digest 引用。不含本题评分器、答案和私有数据。
- researcher 镜像 = `docker_image` 的 lock + `agent-harness` Feature；verifier 默认用同一个 `docker_image`，评分需要额外依赖时另建 verifier 镜像。
- 外部科研软件同时写进 `resource.json`（来源、用法、版本条件）。

### 6.6 工具（DSH）
| 工具 | 作用 |
|---|---|
| `paper_ingest` / `paper_claims` | 见 §3（可作为 Stage02 调查的证据来源） |
| `tf_stage` | `{stage, action, args}`：运行 TaskFoundry 阶段 CLI（`python -m stage01_intake … stage08_publish`），原样返回收据 |
| `tf_research` | `authoring_loop research ask|investigate|dispatch|bind|complete|review|finish|reopen|status` |
| `tf_env` | 为任务的 compute profile 运行 wisehub plan/lock/build，把 digest 写进 `task.toml` |
| `tf_blind` | `taskfoundry-lavas ready|run|regrade`，后台运行并登记完成事件 |

各阶段 Skill 直接读取固定 commit 的 TaskFoundry 仓库中的 `stageNN_*/skill/SKILL.md`、`contracts/`、`skillbank/`，不复制改写。

### 6.7 偏离与理由
| 偏离 | 理由 |
|---|---|
| 执行服务用 Lavas + molq（`taskfoundry-lavas`） | TaskFoundry 不提供执行服务，只规定收据；我们的机器只有 Lavas |
| `docker_image` 由 wisehub 构建，科研软件可预装 | GROMACS、CP2K、LAMMPS 源码构建需数小时，不能占用解题时限；Lavas 作业能否联网未核实（Q10）。TaskFoundry 允许预构建镜像，只是不强制预装，因此不冲突；软件仍写进 `resource.json` |
| 闹钟的 queue 二进制换成 `tf-queue` | TaskFoundry 的闹钟交付到 Codex Desktop；Tack 宿主没有该队列。闹钟代码、事件与去重规则原样使用 |
| solver 允许联网，服务在题面前加"不查文献"指示 | Lavas 没有断网开关；软件安装需要网络。指示在服务层，不改题包 |

旧的 taskforge 程序门槛（G-env/G-static/G-prov/G-mech/G-battery/G-review/G-cheat/G-trial/G-ledger/G-publish）、`[taskforge]` 段、battery、TF-IDF 查重阈值全部废弃：它们用程序判定科学，与 TaskFoundry 原则冲突。其中有用的检查（泄露扫描、与已有题目的相似度、nop/null 评分校准）降为 agent 在整题审核中可选的调查方法。

---

## 7. 人工门禁

### 7.1 汇总

| 门禁 | 所属 | 内容 |
|---|---|---|
| G1 | reproduce | 复现范围 |
| G2 | reproduce | spec 和 criteria（确认后封存） |
| G3 | reproduce | 证书 |
| G4 | reproduce | 每个残差经验条目 |
| 源头问题定级 | reproduce | I / II / III |
| 启动确认 | taskforge（TaskFoundry） | 启动检查结果、题型方向；信息缺失时停下等用户补充 |
| 整题科学审核 / 发布 | taskforge（TaskFoundry） | Stage04 全部低于阈值后的整题审核结论，Stage08 冻结或发布；agent 汇报，用户在已有授权内决定 |
| **G6** | 计算环境 | 新增或修改 shared Feature、新增或更换基础镜像；审批时附带 smoke 结果、闭包变化和受影响的已有 lock 列表 |

### 7.2 实现
- 门禁工具向宿主请求人工决定；没有应答方时**按拒绝处理**，状态进入 `blocked`。
- 审批记录写进账本（`type: "approval"`，带所审内容的哈希）；所审内容在审批后变化，审批即作废。
- 审批人身份取自宿主，不取模型填写的字段。
- G6 的记录写进 `features/` 仓库的审批日志（随仓库版本管理），不写进任何题目包或复现包。

---

## 8. 宿主映射

本节是插件之外的部署说明，允许提到具体后端。插件源码不引用本节内容（C1）。

### 8.1 Tack
- **存储**：molcrafts-harness 的 molab skill 被自动触发，agent 用 `molab knowledge write`、登记文件、`molab:` 引用。§3.6 的文档类型与 molab 的 Knowledge 类一一对应；C5 保证不会写入未声明的 frontmatter 字段。
- **工作目录**：harness 的 `molab check` 钩子会拒绝在工作区中乱写，agent 会把工作中的包放进实验的 `scratch/`，并在门槛节点登记快照。插件不关心具体位置。
- **门禁**：reproduce 复用 Tack research 的 Delegation：G1 和 G2 映射到 `plan` 门，G3 映射到 `results` 门；G4、源头问题定级通过 `research_decide`（`ask_human`）实现。taskforge 的启动确认与发布决定按 TaskFoundry 由 agent 向用户汇报。
- **计算**：
  - reproduce 的 executor 在 molab workflow 中运行计算；molab 经 molq 提交到 Lavas（compute target 指向 `scheduler: "external"` 的 Lavas cluster），作业镜像使用 `prepared.json` 中的 digest。
  - taskforge 的盲解通过 `taskfoundry-lavas` 经 molq 直接提交到 Lavas，不经过 molab。
- **等待**：reproduce 使用 `research_wait` 和 watcher；taskforge 的盲解完成事件按 TaskFoundry 闹钟合同由 watcher 送回会话。

### 8.2 其他 DSH 框架
- 存储：§3.6 中"没有研究记录工具时"的文件布局。
- 门禁：`dsh-tool-ask-user` 或 `dsh-user-approval`（应答方缺失时按拒绝处理）。
- 子 agent：DSH 原生的 subagent 工具。
- 计算：有 molq 和 Lavas 时用 `taskfoundry-lavas`；否则用任何满足 TaskFoundry Stage04 收据合同的隔离执行服务（例如 Harbor）。
- reproduce 依赖 Tack research，不支持在其他框架中运行；taskforge 完全支持。

---

## 9. 测试

- **单元测试**：切块 ID 稳定性、claim 校验、证据匹配、账本规则、四种哈希、各门槛的判定函数（输入为伪造的运行结果）。
- **wisehub**：保留 MVP 的全部用例（C1–C8、B1–B6、E1–E2）作为回归测试；新增：
  - 自包含 Dockerfile 渲染的确定性（同一 lock 两次渲染字节相同）；
  - Lavas 后端的幂等与对账：用假的 Lavas API 和假的 Harbor，覆盖目标已存在、构建名重复、创建结果不确定、构建前后 tag 漂移、smoke 失败；
  - license 检查（闭包中任意一层出现非开源许可证即在 plan 阶段拒绝）；
  - 版本选择器：`latest`、精确版本、系列三种都能解析；已有 lock 时不重新解析；`--update` 后 compose_key 随解析结果改变；超出 `supported` 范围报错而不换版本；recipe 的工具链要求被加入闭包，两个软件的工具链要求不相交时报冲突；源码 sha256 不匹配时构建失败。
- **molq**：
  - `ImagePreparer` hook：entry point 发现、返回值必须带 digest、准备器缺失时报错；
  - 外部调度器协议（Go）：用一个最小的假外部调度器进程，覆盖握手不一致、子进程崩溃后重启、超时、submit 和 cancel 超时返回 `OUTCOME_UNKNOWN`、帧超限、`state` 取值非法；
  - `molq.scheduler_plugin`（Python）：分发、错误映射、`OutcomeUnknown`；
  - `molq-lavas`：渲染、状态归一化、`request_key` 对账、取消结果不确定，用假的 Lavas API 测试（按 molq 约定，fixture 测试不能证明真实 Lavas 可用）；
  - `Execution.container`：tag 引用被拒绝；Slurm、PBS、LSF 明确报不支持。
- **集成测试**：沿用 Tack 的 `tests/fake-model.ts`，用脚本化模型跑通 reproduce（包括 criteria 封存和拦截、环境准备失败后回退）；taskforge 用脚本化模型跑通 TaskFoundry Stage01–04 的交接（盲解用假 molq）。
- **真实环境冒烟**：在 Lavas 上用 wise-compute-mvp 的 `research:v1` 组合（python、numpy、openmpi、mpi4py）跑一次完整的构建、smoke 和 2-rank allreduce。
- **lint**：C1（`rg -i molab`）；插件工具描述中不得出现宿主专有名词。

---

## 10. 里程碑

| 里程碑 | 内容 | 验收 |
|---|---|---|
| **M0 环境基础** | wisehub 产品化（独立仓库、CLI、lock、compose_key、自包含渲染）；Lavas 构建后端；在 Lavas 上构建并发布 wise-compute 基础镜像；首批 shared Feature（§4.3 列表，含 CP2K、LAMMPS、GROMACS） | 在 Lavas 上从 Compute Profile 构建出镜像并通过 smoke：CP2K 完成 H2O 单点能，LAMMPS 用 2 个 MPI rank 跑完 LJ melt，GROMACS 与 `ensemble-md` 跑通一个最小的 REXEE 运行；试点的四个 Profile（§12.2）全部构建成功；同时加入 `openmpi` 和 `mpich` 时报 `mpi` 冲突；把 `openmpi` 换成 `mpich` 后，`gromacs`（`mpi=mpi`）的 compose_key 改变并基于 MPICH 重新构建；每个共享软件 Feature 的 `latest` 和 `supported` 下限两个版本都构建成功并通过 smoke；同一 profile 第二次准备命中组合缓存，不重新构建；MVP 回归用例全部通过 |
| **M1 molq 增强** | 内核：外部调度器协议与 `external` 调度器、`transport: none`、`Execution.container`；SDK：`ImagePreparer`、`molq.scheduler_plugin`；独立包 `molq-lavas` | 通过 molq 向 Lavas 提交一个使用已准备镜像的作业，跑通 2-rank allreduce；取消和对账测试通过；内核中没有任何 Lavas 专有代码 |
| M2 paper-core | 切块、claim 清单、证据契约、账本、知识契约文本；C1 lint | 试点论文（§12）及另外 2 篇论文切块后 ID 可复现；试点论文的 claim 清单经人工核对，锚点命中率 100% |
| M3 TaskFoundry 宿主适配 | `tf_stage`、`tf_research`、`tf_env`、知识契约映射；TaskFoundry 固定 commit | 在 Tack 中跑完 Stage01–03，产出通过结构检查的题包，`docker_image` 由 wisehub 构建 |
| M4 盲解服务 | `taskfoundry-lavas` ready/run/regrade、完成闹钟接 Tack watcher | 结果通过 TaskFoundry `stage04_blind record` 校验；isolate=project 的挂载证据进入 diagnostics |
| M5 完整循环 | Stage06/07/08 在 Tack 中运行 | 试点题按 research-loop-v2 走到发布或如实停在用户决策处 |
| M6 reproduce | scope、spec、criteria 封存、环境准备、planner、executor、critic、judge、证书 | 试点论文中经 G1 选定的 claim（§12.3）端到端复现，计算在 Lavas 上完成，出具证书 |
| M7 reproduce 自改进 | 诊断、方法解释变更、经验提炼与审批 | 在 5 篇开发论文上产出经验条目，冻结后在新论文上使用 |

环境前提：
- **作业镜像**：一律由 wise-compute 基础镜像加 Feature 组合而成，与开发机无关。
- **molq serve 主机**：安装 `molq-lavas`，并配置 Lavas API key 所在的环境变量。
- **运行 wisehub 和插件的机器**：需要 devcontainer CLI（wisehub 解析用，MVP 中放在 `.bin/devcontainer`）、PyMuPDF 或 poppler-utils；这些是开发和编排工具，不进入任何作业镜像。
- 本地 docker 只在开发调试时需要（`docker` 适配器、`wisehub-local`），生产路径不依赖它。

---

## 11. 待定问题

- **Q1 包名和仓库**：`@molcrafts/*`、`@tack/*`、`wisehub` 是暂定名；wisehub 和 `features/` 放在 MolCrafts 组织下的新仓库，还是与 wise-compute 规范放在一起。
- **Q2 缺陷变体的来源**：草案定为按领域模板为主、LLM 生成为辅；LLM 生成的变体标注 `origin = "llm"`，由人在 G5 抽查。
- **Q3 battery 的规模与配额**：battery 的每个变体都是一次 Lavas 作业（agent 阶段加 verifier 阶段）；一道题的 battery 加上种子审计可能需要上百个作业，需要按资源组设定并发和 CPU 上限。是否需要跨进程共享的 CPU 账本（willmat 的思路），由 M4 的实测决定。
- **Q4 criteria 封存的强度**：钩子拦截挡不住刻意绕路的读取；更强的方案是 criteria 在拆封前只保存在插件进程内存或宿主密钥库中。
- **Q5 经验库的存放位置**：经验库是插件运行时数据（`privateDir`），同时每个条目以 Observation 记录审批；两处并存是有意的，请评审确认。
- **Q6 墙钟时间预算**：Tack research 目前没有对 `wall_hours` 计费；reproduce 的 24 小时上限需要 Tack 先补上，或由插件自己计时。
- **Q7 reproduce 与 taskforge 的衔接**：用复现通过的工作流作为 oracle 起点时，真值来源只能算 `oracle` 档；是否单独定义"经复现认证的外部值"，留待 M6 之后讨论。
- **Q8（已解决）**：Lavas 构建不支持构建上下文，只接收 Dockerfile 正文；按 §4.5 的自包含渲染实现。
- **Q9（已解决）**：单一存储根，每次运行一个 experiment 目录，读权限由 harness 控制（§4.8）。
- **Q10 Lavas 作业能否断网**：verifier 应当在断网环境中运行；如果 Lavas 不支持，需要退而求其次（例如 verifier 镜像内不安装网络工具），并在盲解证据中如实记录。
- **Q11 外部调度器的进程模型**：草案为每个 cluster 一个长驻子进程。另一种选择是每次调用启动一次进程（实现更简单，但每次都要握手，Lavas 客户端也无法复用连接）。M1 时按实测延迟决定。
- **Q12 构建期的软件源**：Lavas 构建作业访问 apt、pip、conda 时使用哪些内部镜像源和代理，需要统一配置，并通过 wisehub 的构建参数注入（§4.3）。
- **Q13 CP2K 的构建方式**：从源码构建（可控、可选工具链，但构建时间长）还是使用发行版或 conda-forge 的预编译包（快，但 MPI 和 BLAS 的选择受限，可能与 `openmpi`、`openblas` Feature 冲突）。M0 时先做源码构建的 Feature，再评估预编译包。
- **Q14（已解决）**：MDArena 是已发表的工作，直接用作查重语料（`corpusDir`）和对照。
- **Q15 版本之间的兼容约束**：`ensemble_md` 的某个版本只支持特定范围的 GROMACS 版本，这类软件之间的版本约束需要在 Feature 中声明（例如 `ensemble-md` 的 recipe 中写 `requires: {"gromacs": ">=2022 <2025"}`），由 wisehub 在 plan 阶段检查。约束的具体取值在 M0 构建这两个 Feature 时核实。文献版本组合本身不兼容时，按 §5.5 记源头问题。

---

## 12. 首批试点：MDArena 中的 REXEE 文献

### 12.1 选择
- **论文**：Wei-Tse Hsu, Michael R. Shirts. *Replica exchange of expanded ensembles: A generalized ensemble approach with enhanced flexibility and parallelizability*. arXiv:2308.06938（v2，2024-04）。方法实现为 Python 包 `ensemble_md`，底层 MD 引擎为 GROMACS，不修改 GROMACS 源码。
- **为什么选它**：
  - **典型**：MDArena（arXiv:2608.02642，50 道 MD 工作流题）中的 41（REXEE 设置与运行）、42（固定权重扩展系综 mdp）、43（CB7-10 权重更新扩展系综）都出自这条研究线；48 出自同一作者的 alchemical metadynamics 工作。
  - **可算**：论文的测试体系是蒽的溶剂化自由能和 CB7-10 主客体结合自由能，前者体系小，CPU 上可以在一天的预算内完成。
  - **全开源**：GROMACS（LGPL）、`ensemble_md`、`alchemlyb`/`pymbar`，符合 v1 只用开源软件的约束。
  - **可对照**：MDArena 中有同一研究线的题目，可以在整题审核中检验新题是否与已有题目重复，也可以对比两种出题方式。
- LAMMPS Feature 在 M0 一并构建并通过 smoke，但不在本试点中使用；第二个试点再选用 LAMMPS 的论文。

### 12.2 环境
| Profile | 组成（wise-compute 基础镜像之上） | 用途 |
|---|---|---|
| `repro-rexee` | `python`、`numpy`、`openmpi`、`gromacs`（`mpi=thread-mpi`，`plumed=none`）、`ensemble-md`、`alchemlyb`；软件版本取文献版本 | reproduce 的 executor（主环境） |
| `repro-rexee-latest` | 同上，软件版本全部为 `latest` | reproduce 的对照环境 |
| `t1-task-env` | `python`、`numpy`、`alchemlyb` | 试点题 T1 的 agent 环境 |
| `t1-verifier` | `python`、`numpy`、`pytest-ctrf` | 试点题 T1 的 verifier |
| `t1-trial` | `t1-task-env` + `agent-harness` | 试点题 T1 的试做 |

`repro-rexee` 中的版本在 `paper_claims` 提取出文献版本后确定（文献没写的按 §5.5 处理）；`t1-*` 使用 `latest`（R6）。所有版本在 lock 中固定。

### 12.3 reproduce 试点
- **步骤**：`paper_ingest` → `paper_claims` → G1 选范围 → G2 确认 spec 与 criteria → 执行 → judge → G3 证书。
- **范围（G1 时由人确认，下面只是预期）**：claim 清单生成并人工核对之后再定。预期首轮只选蒽溶剂化自由能相关的 claim（REXEE 与 HREX、EE 的结果一致性，以及交换频率、replica 配置对权重收敛的影响）；CB7-10 结合自由能计算量较大，首轮标为"未纳入范围"，按首轮实测耗时决定是否进入第二轮。
- **criteria 的写法**：以相对判据为主，按 OmniQ 的做法：
  - 比较"本次复现中 REXEE 与本次复现中 HREX 的结果是否在合并误差内一致"，而不是要求逐位命中论文数值；
  - 论文报告的数值作为 advisory 检查点：偏离超出合理范围时记为问题，但不单独决定成败；
  - 交换频率、replica 配置的影响用趋势判据（排序、单调性）。
- **预算**：单个 claim 的墙钟时间上限 24 小时；Lavas 并发作业数和 CPU 上限在 G1 时确定。
- **产出**：复现证书、复现包（含所有 Profile 与 lock）、源头问题清单（论文中缺失或含糊的参数，按 I/II/III 定级）、残差经验条目（提交 G4 审批）。

### 12.4 taskforge 试点
- 按 TaskFoundry 走完整流程：材料为 REXEE 论文（及 MDArena 41–43 作为已有题目对照），执行范围"出题并验证"，题型由 agent 按材料推荐、与用户确认（候选：`method-selection-teacher` 或 `optimization-teacher`）。
- 不复刻 MDArena 已有的题目（41–43 是"按给定参数完成设置并运行"的工作流题）。
- 原 T1 草案（从部分重叠的 replica 数据估计自由能差、生成器给真值）只作为 Stage02 调查中的候选方向，是否采用、如何评价，由 Brief 与整题审核决定。
- 盲解：researcher harness 与模型由启动配置给出；`taskfoundry-lavas` 在 Lavas 上执行。

### 12.5 试点完成的标准
- reproduce：选定 claim 的复现证书经 G3 签发，并且源头问题清单中至少有一条经人工定级（无论等级）。如果论文没有任何源头问题，也要明确记录"已核对、未发现"，不能留空。
- taskforge：一道题按 TaskFoundry 走到 Stage08 发布（或在需要用户决策处如实停下），每个有效盲解结果都来自 `taskfoundry-lavas` 的真实隔离执行，平台故障没有被当作零分。
- 两者产出的所有知识文档和登记文件，在 Tack 中通过 harness 存储，在纯文件布局下同构；从 Tack 导出的记录与文件布局可以互相转换，用于验证 §3.6 的契约。
