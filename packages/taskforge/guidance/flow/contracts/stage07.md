> 当前规则：研究、访谈与审核方法由主控依据用户和Skill选择；下述问答工具为可选记录方式，未使用、未完成或依据改变不会成为finalize前置。源码仍验证实际来源绑定和工件真实性。

# Stage07：科学重构

规范入口taskforge_reconstruct消费同一题包与Stage04决策绑定的Stage06经验卡。Agent重新论证背景、卡点、任务目标、评价意义及难度；题型专属问题由绑定指导提供，代码管理交接与版本。

流程：prepare → interview-ready --plan → question/answer/followup → 完整新设计与整题审核 → close → finalize → 下一vN题包 → 全新Stage04。

prepare只保存inputs/difficulty/agent-context.json；Agent显式提交questions/guidance_sources后初始化dialogue.json，交接绑定题型/通用指导、配置和科学来源。通过题型Skill自己的入口读取适用指导，不假定固定difficulty片段。问答接口同Stage06。finalize接收完整包与含非空summary的自由设计收据；科学内容、Brief重建、对照检查和审核由Agent组织并保存。

程序检查经验卡、已关闭的当前问答、必需路径及候选摘要变化；保留已有语言文件和VALIDATION_CONTRACT的存在，阻止覆盖已有目标版本。问答和设计封存在下一版本trace/difficulty/，旧包与证据保留。代码不把字节变化认证为科学加难。

新包登记artifacts/<question-id>/vN/problems并返回difficulty_ready、next_stage=stage04-blind。全新上下文、隔离服务、时限收据与验证证据；再次超过任务analysis_threshold时重新进入Stage06。旧编号入口供旧协议和历史数据使用，不自动迁移现有题包。
