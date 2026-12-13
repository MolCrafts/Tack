> 当前规则：研究、访谈与审核方法由主控依据用户和Skill选择；下述问答工具为可选记录方式，未使用、未完成或依据改变不会成为finalize前置。源码仍验证实际来源绑定和工件真实性。

---
name: question-stage06-experience
description: 通过证据调查和持续追问解释科研题的实际成功原因，记录绑定来源的经验；题型科学问题由绑定Skill提供。
---

# Stage06：成功原因分析

新任务按[实时研究与追问](../../contracts/live-inquiry.md)逐次记录提问、调查、回答和复核，按实际缺口追问；问题与次数由Agent决定。研究与修改同时推进，最终复核读取实际产物，不能事后补写问答。


只产出原因分析和经验，不修改题目。prepare后读取context、实际提交、trace、
评价诊断及必要代码、Brief和材料，按question_skill进入本题型experience指导。
共同科学要求和访谈操作读取generic_references；程序不猜题型内部布局。

可结合[通用起始问题](questions.json)与题型问题组织访谈；二者是调查入口，
不要求机械拼接或按数量认定研究充分。

## 让回答产生下一问

本轮真实完成了什么，哪些步骤推动结果？哪些工作已经由公开内容提前完成？
提出竞争解释，什么观察、复算或反例能区分它们？因果判断应由实际证据支持。
依据题型指导进一步调查，不能以概括性形容词代替原因分析。

Agent读题型起始问题，结合上述通用目的组织访谈，提交interview-ready --plan。
计划包含questions和实际读取的guidance_sources，格式见
[通用访谈](../../contracts/research-interview.md)。随后逐问展示判断、证据与影响，
回答留下缺口时插入followup继续调查，不把问题交给用户逐问填写。

高分可能来自完整且正确的研究工作；承认实际进展，再审视旧难度假设。
也可能来自设计或评价缺口，按实际证据定位。区分直接观察、解释假设、检查
结果及仍未排除的反例；未执行检查不能写成结论。

## 经验与接受说明

读回全部问答：哪些原因已成立，哪些仍不确定，哪些原设计判断应重新研究？
把本题事实与可迁移经验分开，不从一次成功推断所有模型或所有题目。
通过close记录有理由的接受说明，再形成引用问答和原始证据的经验卡。

taskforge_experience支持prepare、interview-ready --plan、question、
answer --entry、followup --entry、close --entry和finalize --card，指定任务目录。
卡片沿用source_revision、source_package_sha256、source_decision_sha256、summary、
evidence和自由content。程序核对来源、记录与交接，不判断分析是否研究透彻。
