# Stage04：限时盲解与科学复核

prepare读取当前题包、配置与Skill摘要。Agent启动并探测真实隔离执行服务和独立评分器，service-ready记录准确package_sha256与session_id。代码不启动模型或容器，也不凭收据自行证明服务可靠。

所有题型使用research-loop-v2，读取analysis_threshold，Hint关闭。用户已确认的本次任务阈值为0.6。task.toml的agent.timeout_sec是本轮时限，researcher.timeout_sec如设置必须一致。收据runtime须记录timeout_sec与limit_enforced=true，Agent保存实际落实时限的探测证据。

completed结果包含mode=blind、round、execution_id、service_session_id、package_sha256、score、elapsed_sec、termination=finished/time_limit与solver_context=fresh。分数有限且处于[0,1]，耗时不超过锁定时限。platform_failure省略score，不消耗科学轮次。科学用尽时限与服务故障分别处理。

| research-loop-v2条件 | 决策 | 后续 |
|---|---|---|
| 有效科学得分严格>analysis_threshold | needs_analysis | Stage06原因分析 |
| 得分≤analysis_threshold，仍有轮次 | continue_blind | 新上下文盲解 |
| 所有配置轮次得分≤analysis_threshold | blind_resisted | 整题科学审核 |
| 执行或评价缺陷 | needs_review | 修复并保留原证据 |

高分轮后停止后续科学轮次；已完成记录不能覆盖。低分不认证价值、正确性或可解性。模型、资源与时限限定本次实验的结论范围。

服务、blind/index.json、逐轮result与decision保存在当前版本trace/validation/。decide保存Agent的rationale/evidence，不自动判断科学内容。resolve-review保存原needs_review历史，并按有效分数和轮次恢复路由。

题型科学复核问题从context.question_skill入口读取，通用引用从generic_references读取。退役模块与旧路由已移除，历史证据不改写。

每轮启动绑定独立完成闹钟；结束、正常超时或故障都通知原会话。核验并汇报后继续
已有授权流程，合同见 [blind-alarm.md](blind-alarm.md)。通知不代替独立评分或科学复核。
