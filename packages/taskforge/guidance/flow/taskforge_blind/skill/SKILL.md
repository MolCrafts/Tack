---
name: question-stage04-blind
description: 用真实限时隔离盲解检验科研题，复核评价证据并区分科学表现与执行故障；题型判断按绑定Skill加载。
---

# Stage04：盲解与证据复核

读取inputs/blind/agent-context.json、准确题包和当前任务协议，按context中的
question_skill读取绑定题型入口及blind指导。共同科学要求与阶段操作入口由
generic_references提供。题型专属评价问题留在题型指导中。

## Tack 自动执行

若 context.protocol.plan 存在，按计划使用 taskforge_solve ready，登记 service-ready 后 run 一次，等待 Tack 发来的终态通知。下文的外部闹钟、手工提交与逐轮登记只用于没有计划的旧任务。自动执行仍须检查隔离、实际提交、评分记录和科学证据。

- calibration 逐轮运行，有非空提交且正常结束的样本严格超过阈值时停止并转 needs_analysis，全部未超过转 blind_resisted。
- evaluation 按模型和次数完成固定样本。不得因高分提前停止，复核全部样本后 decide evaluation_complete。
- 有校准对照时，首次 run 可提供 scales 数组，每项填写递增的正整数 scale 和完整 inputs 目录。第一项与当前 environment/inputs 一致。其余目录只在前一规模未通过对照后启用，最多共四项。先确保不同规模保留题面、科学目标与数据格式。
- 评分器缺陷应单独复制 tests 目录并修复，保留可执行的 test.sh。用 taskforge_solve status 读取 evidence_id，再以 action=regrade 提交 repair 对象，含 tests、reviewer、reason 和 evidence_id。等待通知后重新审核并导出轨迹。若收到 continue_blind 再 run 补缺项。
- 其他 repair_execution 先修复再 run 补缺项。calibration_failed 应复核对照实验，用 needs_review 和 validation_fault=true 进入 Stage06。
- budget_exhausted 表示剩余工作超出累计预算。更便宜的版本仍在余额内时同样进入 Stage06，否则用 taskforge_decide 询问用户。
- 轮次记录中的 submission_error 说明 terminal-v1 输出被拒的原因，该样本按空提交评分。
- 超时和无提交样本计入样本数，不计为通过。缺少正常结束的非空提交时转 needs_review。
- blind_resisted 和 evaluation_complete 的 decide 或 resolve-review 文件必须带 quality_review 对象。使用本轮终态通知或 run 返回的 evidence_id，填写 reviewer、science、feasibility、difficulty、analysis。分析中引用具体样本和对照结果。
- 发布前执行 taskforge_atif。核对当前版本每个计分样本都有有效轨迹。

## 先调查实验在检验什么

任务要求研究者完成什么科学工作？本轮要检验哪个难度判断，什么观察可以推翻？
结合题型指导、材料与实际评价说明实验目的，作者判断不作为解题提示交给Researcher。
模型、时限、公开资源与工具限定本次结论范围。

核对task.toml与researcher实际时限；冲突先修复配置。启动并探测真实执行服务、
文件系统隔离、独立评价与提交交接。目录副本和文字要求不能代替实际隔离。
按任务评价合同选择合法、无效和边界样例，保存准确题包及评分源码摘要与
前后变化。检查探测能证明什么，不能用预填收据替代执行。

## 运行独立盲解

Researcher全新上下文只读题面与公开资源，评分器、作者答案、经验卡、旧提交和
作者分析不可读。记录模型、启动命令与隔离证据。执行器落实锁定时限，截止时
封存提交字节，独立沙箱评分。执行结果记录耗时、结束原因与上下文状态。

正常用尽求解时限时按公开合同评价已有提交；网络、模型、运行器、评价器故障
记platform_failure并省略科学分数，不占科学轮次。原始证据按版本保存。

## 完成通知与接续

每轮实际启动时，按[完成闹钟合同](../../contracts/blind-alarm.md)绑定原会话并启动独立
宿主监听器。确认监听进程和持久登记真实存在，才把本轮交给后台；运行服务须提供
开始和终止收据。思考会话结束、运行器消失、提前完成时，哪个外部证据仍能触发通知。
监听器在求解沙箱之外运行，截止检查与求解时限执行分别落实。

收到结束事件，先核对事件与本轮绑定及处理记录，再封存提交、独立评价和科学复核。
向用户汇报结束原因、耗时、得分/关键指标、证据及下一步建议；评价未完成时说明状态。
随后按已有授权继续当前流程，并记录完成确认。用户的新指令仍优先。

## 解释结果再交接

实际提交完成什么科学工作，独立评价支持什么？低分来自科学困难、误解还是
公开条件缺失？用题型指导调查分数含义，提出竞争解释和有辨别力的复算。
评价缺陷须保留needs_review及故障证据，修复后重新验证准确题包。

读取context.protocol执行本任务路由：research-loop-v2超过analysis_threshold
进入Stage06原因分析；未超过按轮数继续或进入整题审核。不在本Skill固定阈值
或默认题型。低分不能独立认证
科研价值、正确性或目标可达性。科学审核正文及未验证范围由Agent保存。

命令：prepare → service-ready --receipt → record --result → decide --decision，
均使用taskforge_blind并指定任务目录。结果与决策合同见
[stage04.md](../../contracts/stage04.md)。程序保存来源和信号，不认证科学判断。
