# 逆合成题专属：构造或不可能性论证

本约定只适用于 inverse-synthesis 题型。-1 是论证提交信号，不是科学分数，也不是通用的待复核或故障状态。

## 题面和提交
题面说明两种互斥提交方式。解题者随时可以选择论证，不必等到超时；未找到方案不等于证明不存在。
/app/outputs/submission.json 必须写明 {"type":"solution"} 或 {"type":"impossibility"}。
solution 分支按本题公开契约提交构造，正常得到 0–1 分。
impossibility 分支将正文写入 /app/outputs/impossibility.md，附件放在 /app/outputs/evidence/（可选）。
正文可说明目标与论证范围、尝试和证据、推理与未决事项；这些是写作指导，不是关键词判分清单。
失败尝试可作为论证材料，但不因尝试失败自动转成不可能性论证。仅有尝试记录应明确未解决。

## 评分器只负责收件
先读取 submission.json。solution 才运行构造评分；impossibility 只检查声明有效且正文是可读的非空普通文件。
论证分支不要求构造文件，不运行构造评分，不检查推理真假、完整性或说服力。
写 reward.txt 为 -1，并在 grade.json 返回：
{"score":-1,"status":"impossibility_submitted","argument_path":"impossibility.md","evidence_dir":"evidence/"}
evidence_dir 为可选附件位置；不存在附件是允许的。路径相对于收回的 outputs 目录。
声明缺失、未知类型或论证正文缺失属于提交不完整，返回本题公开约定的 submission_incomplete 与 0，而不是 -1。
读取权限、损坏的评分环境等运行故障按已有平台故障机制处理，不伪装成论证。
task.toml 的 artifacts 必须收回整个 /app/outputs，包含声明、论证和附件；任何收回失败都不能宣称论证已归档。

## 运行结果交接
服务结果仍按正常运行完成记录 status=completed；把 grade.json 的状态映射为 submission_status=impossibility_submitted，
score=-1，submission 指向已下载到任务目录内的 outputs 文件夹（相对于 task_dir）。
保留现有 session/package/round/时限等运行证据。Stage04 只在 question_type=inverse-synthesis 时接受该组合，
核对 submission.json 与正文后，把论证、声明和可选附件复制到本轮 trace 的 impossibility/，生成相对路径及 SHA256 收据。
附件为普通文件，不执行提交内容。源目录中的符号链接不作为已归档证据。

Agent 使用 needs_review 交接，decision_kind=impossibility_submitted 明确区别于普通复核。
这是一次已发生的解题提交，但 -1 不参加正常分数统计、难度阈值或自动改题判断；同一版本暂停后续自动盲解。
后续专门评判独立开展。本次 pipeline 不判定论证成立、不成立，也不把结果转换为 0 或 1；
现有 resolve-review 不用于这种提交，保留原始状态和证据。

## 作者验证
用一份明显未获证明的非空论证确认返回 -1 且文件完整收回；这检验收件，不代表论证正确。
确认普通构造仍走本题评分，声明论证而缺少正文不会被标记为已收到。
