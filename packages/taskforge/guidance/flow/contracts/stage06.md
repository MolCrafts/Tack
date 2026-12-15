> 当前规则：研究、访谈与审核方法由主控依据用户和Skill选择；下述问答工具为可选记录方式，未使用、未完成或依据改变不会成为finalize前置。源码仍验证实际来源绑定和工件真实性。

# Stage06：原因分析与经验卡

research-loop-v2原因分析入口为taskforge_experience。Stage04按任务analysis_threshold发出needs_analysis；本阶段适用于不同题型，只调查原因与生成经验卡。

流程：prepare → interview-ready --plan → question/answer/followup → close → finalize → experience_ready → stage07-reconstruction。

prepare绑定当前题包摘要与Stage04决策，保存inputs/experience/agent-context.json；不自动加载题型问题。Agent读绑定入口并显式提交questions/guidance_sources后初始化dialogue.json，完整来源合同见[type-skill-format-v1.md](type-skill-format-v1.md)。question返回未回答问题；answer接收number/text；followup接收question并插入当前待答问题前；close接收decision=accept/text，保存Agent审核理由。问题数量不认证科学判断。

finalize接收source_revision、source_package_sha256、source_decision_sha256、summary、evidence和自由content对象。程序要求当前来源问答完成并关闭，封存问答与trace/experience/card.json，维护inputs/experience/index.json；不解析科学关键词或判断原因是否正确。信号experience_ready，next_stage=stage07-reconstruction。

相同交接保持卡片身份与时间；不同卡片不静默覆盖。只消费当前Stage04 needs_analysis或明确记录的验证缺陷，不消费Hint或旧阶段路由；已有历史卡片和证据保留为研究记录。
