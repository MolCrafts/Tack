# 行为规格：验证计划（自动执行的 Stage04 及其上下游）

状态：2026-12-28。`validation.mode` 存在的任务（下称**计划任务**）按本文件执行；没有该字段的任务（**手动任务**）仍按 `04-blind.md` 等阶段规格执行。本文件只写计划任务与阶段规格不同的地方，没有写到的行为不变。

## 1. 归属

| 内容 | 唯一归属 |
|---|---|
| 计划字段、满分容差、有效样本、样本数、terminal-v1 限制、报告路径 | `src/flow/validation.ts` |
| 下一步做什么（纯函数，不提交、不写文件） | `src/solve/plan.ts` 的 `nextStep` |
| 执行下一步、写报告、发通知 | `src/solve/pipeline.ts` |
| 换规模、重评分、存档 | `src/solve/revision.ts` |
| 作业结束后取回产物与分数 | `src/grade/index.ts` |
| 任务的停止标记 | `src/shared/stop.ts` |

轮次记录（`trace/validation/service/<mode>/round-NN/round.json`）是唯一依据；`evaluation.json` 由它导出。每个轮次有唯一的 `id`，作业按它对应轮次：换规模或重评分之后，同一个 `round-NN` 目录名会属于另一个轮次。

## 2. 计划字段（Stage01）

Stage01 把 `validation` 规范化并写入 question-config，此后不随宿主默认值变化。新任务总会得到 `mode`（缺省 `calibration`）。

| 字段 | 缺省 | 说明 |
|---|---|---|
| `mode` | `calibration` | `calibration` 逐轮运行，超过阈值即停；`evaluation` 完成固定样本，不早停 |
| `max_blind_rounds` | 3 | 只用于 calibration |
| `attempts_per_model`、`concurrency` | 1、2（上限 16） | 只用于 evaluation |
| `models` | `[]`（用求解配置的模型） | 不重复；evaluation 至少一个 |
| `repeats` | author-and-validate 为 3；其他模式不写 | 参考解对照的次数；不写则没有对照 |
| `baseline_timeout_sec`、`reference_timeout_sec` | 60、180 | 对照的时限，不超过 agent 时限 |
| `max_trials`、`max_blind_trials`、`max_core_seconds` | 30、8、36000 | 累计预算，跨全部版本 |
| `max_versions` | 3 | 版本号上限 |

- 除以上字段与 `workflow`、`analysis_threshold`、`hint_enabled` 外，出现其他键即拒绝（`validation has unknown keys: …`；已停用的 `max_reviews`、`max_author_reviews` 读入后丢弃），避免拼错的上限悄悄用了缺省值。
- 样本数（模型数 × 次数，或盲解轮数）不得超过 200、`max_blind_trials`，加上对照后不得超过 `max_trials`。
- Skill 快照带 `MANIFEST.json` 时，Stage01、续跑与发布都核对题型、版本与每个文件的摘要。
- 出题任务的材料抽取为 `inputs/source-text/` 下的文本并记入 `citation_index`。PDF 用 `pdftotext`，缺少该程序时说明缺少什么；抽取不阻塞宿主进程。

## 3. 简报与题包（Stage02、Stage03）

- 有 `citation_sources` 时，简报 JSON 的 `evidence` 每项给出 `source`、`quote`（逐字原文）与 `finding`；finalize 核对原文位置。
- 有 `repeats` 时题包必须含私有的 `build/Dockerfile`、`solution/baseline.sh`、`solution/solve.sh`，且镜像摘要与 `taskforge_image build` 的收据一致。
- `solution/verifier-cases.json` 可选，2 到 8 条，至少一条应得 0 分、一条最低应得 0.8 分。
- `submission_format = "terminal-v1"`：提交为 `/app/outputs` 下最多 32 个平级 UTF-8 文本文件，共 1 MiB；`environment/probe.json` 声明 Python 3.13、命令与包。

## 4. 执行（Stage04）

prepare → `taskforge_solve ready` → service-ready → `taskforge_solve run`。之后每个作业结束时由宿主推进一步，直到终态，发一次通知。`tack web` 与独立宿主的监视器行为相同。

每一步按顺序判断：

1. 对照未通过且还有更大的已绑定规模 → 换下一规模，从头运行对照；
2. 有待重评分的提交 → 逐个评分；
3. 已得出终态，或重评分已完成 → 结束（§5）；有轮次失败，或评分没有运行 → `repair_execution`；
4. 剩余工作超出预算 → `budget_exhausted`；
5. 还有对照 → 运行一个对照（空提交必须 0 分、baseline 不超过 0.4、参考解每次至少 0.8、评分样例落在上下限内）；
6. 补缺少的盲解样本。inverse-synthesis 一次只运行一个。

calibration 每次只核对下一轮盲解的预算；evaluation 在开始时核对全部剩余样本。每轮预留的核秒为 CPU 数 ×（求解时限 + 评分时限）。

**提交。** 轮次记录在提交作业之前写入，含题包摘要、配置摘要与预留。作业被拒绝时撤回该记录。宿主在提交途中停止时，没有作业的记录在下次推进时改为 `platform_failure`，其样本重新补齐；已有作业的记录照常结算。提交结果未知的作业算已接受，由计算账本继续确认；账本中丢失（`lost`）的作业按平台故障结算。

**计时。** terminal-v1 的环境检查与输出检查不计入求解时间；`solver.json` 的用时与退出码只属于求解命令。

**输出被拒。** terminal-v1 的输出不合规时按空提交评分，轮次记录写明 `submission_error` 与 `rejected_files`（最多 50 个），求解的退出码与超时状态不变。

**评分。** 奖励文件就是成绩，与 `test.sh` 的退出码无关。评分超时（124、137）、评分作业未写出 `verifier.json`、奖励缺失或无效，记 `grading_failed`，不是 0 分。成绩只从该评分作业自己的目录 `verification/<verifier_run>/` 读取；解题作业带回的同名内容不采用。

**评分没有运行。** 评分作业被拒绝、丢失，或因平台故障没有执行时，不是评分器的缺陷：轮次回到 `pending_verifier`（记 `verifier_unrun`），封存的提交与 `tests` 不变，计划转 `repair_execution`。修复平台后再 `run`，只重新评分，不重新求解。每次重新评分计一次试验并预留评分的核秒；余额不足时转 `budget_exhausted`。

**结算出错。** 同一作业的结算反复出错时，达到上限（`src/watch.ts` 的 `SETTLE_ATTEMPTS`）后轮次记为失败，并发一次通知。

**停止。** 取消条目或停止批处理后，任务带有 `stopped.json`：计划不再启动作业，路由为 `stopped`；已在运行且取消不了的作业照常结算。由人重新运行或回复该条目时清除标记，再 `run` 补缺项。

**通过。** 正常结束、非空的提交且分数不低于 0.999 计为满分（加权求和的浮点误差）；参考解校准用同一容差。calibration 的阈值判断仍是严格大于。

## 5. 终态

| routing | 含义 | 可作的决定 |
|---|---|---|
| `needs_analysis` | calibration 有一轮超过阈值 | `needs_analysis` → Stage06 |
| `blind_resisted` | calibration 全部未超过 | `blind_resisted`，须带 `quality_review` |
| `evaluation_complete` | 固定样本全部完成 | `evaluation_complete`，须带 `quality_review` |
| `needs_review` | 收到不可解论证 | `needs_review`，再由独立审核者 `adjudicate`（工具与命令行均可） |
| `calibration_failed` | 全部规模的对照都未通过 | `needs_review` 且 `validation_fault=true` → Stage06 |
| `repair_execution` | 平台、评分或提交故障 | 平台故障：修复后再 `run`，只补缺项。评分没有运行：修复后再 `run`，只重新评分。评分器有缺陷：修正 `tests` 后 `regrade`；再 `run` 会用原来的 `tests` 重新求解。题包本身有错时同上一行 |
| `stopped` | 人工停止 | 无；条目重新启动后再 `run` |
| `budget_exhausted` | 剩余工作超出累计预算 | 同上一行，前提是更便宜的版本仍在余额内；否则用 `taskforge_decide` 问用户 |

- 每个终态都先登记已评分的轮次，再写 `evaluation.json`（含 `routing` 与 `reason`），因此 `calibration_failed`、`repair_execution`、`budget_exhausted` 即使没有已评分的轮次也可以作出故障决定。
- 决定绑定 `evaluation.json` 的摘要（`evidence_id`）；报告变化后旧的审核失效。
- 报告、轨迹旁的 `result.json` 与交付都不含模型账号和内部诊断原因。
- `max_versions` 在 Stage07 prepare 与 finalize 写入新版本之前检查。

## 6. 重评分与规模

- 评分器缺陷：复制 `tests` 修复后 `taskforge_solve regrade`。版本号不变，已封存的提交原样重评，不增加盲解次数，占用试验与评分核秒预算。求解的推理强度（`effort`）随轮次记录保留，报告中写明。
- 首次 `run` 可绑定 1 到 4 个递增规模，取第一个通过全部对照的规模。
- 之前的题包、记录与轨迹存入 `work/validation-archive/`，规模快照在 `work/scales/`。`lineage.json` 引用它们，交付前一直保留；交付 30 天后由 `tack tidy` 删除（`docs/guide/usage.md`）。

## 7. 发布（Stage08）

- 发布前运行 `taskforge_atif`；每个有效样本都要有通过校验的轨迹。
- 交付除 `problem/`、`source_materials/`、`trace/` 外，还有 `evaluation.json` 与 `trajectories/model-NNN-<名称>/attempt-NNN/`（轨迹、`result.json`、封存的提交）；`trace/` 不含执行服务的原始工作目录，另附 `trace/skillbank/`，有引文时附 `trace/citations.json`、`trace/citation-index.json` 与 `trace/source-text/`。
- `tack taskforge pack` 可另外生成只含轨迹的压缩包，不超过 64 MiB（压缩前）。
- 已交付的版本不能再重评分或换规模。
