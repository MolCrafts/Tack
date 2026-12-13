# 原生问答执行与记录

新任务的实时研究过程按[live-inquiry](live-inquiry.md)执行。实时问答必须有真实分轮调用；本适配器提供原生调用方式，不能用空访谈或历史补录替代实际过程。


主控依据用户要求和Skill决定研究方法。正常流程必须执行真实问答并保留执行凭据；不强制固定问题库、两名代理、科研预解或次数上限。历史protocol 4/5记录仍按原始调用与公开回复核验，不能改写旧摘要冒称新依据通过。

若选择原生工具：initialize传主控选定的questions（允许空列表）与可选guidance_sources；native-start默认不调用审核代理。明确需要代理审核时传 {"reviewer_enabled":true}。max_attempts是忽略的旧字段。代理审核是建议，主控可以给出不同判断并记录理由。

native-next产生单次派发或parent_review。主控实际执行宿主调用，native-bind记录准确参数与身份，native-record保存完整真实final，再由native-decide记录判断。不得捏造完成通知、隐含推理、供应商签名或旧答案的新接受。调用正在进行时不重复派发；调用参数与记录必须一致，这是证据真实性要求。

原生执行按当前主控选定的问题继续，并可生成综合及Brief。主控可直接补充调查和编辑产物，但不能以这些工作替代真实问答或跳过交接验证。主控决定何时结束、继续、换方法或委派；没有程序重试上限。历史自动执行器每次审核建议返回主控选择接续，避免默认自动无限循环。

指导／配置变化报告旧新依据与影响，保留历史，主控决定局部复核或主动renew-interview；不强制从第一问重来。new basis不替代旧证据的原始basis。工具、模型、权限或网络故障如实分类，不作为科学失败。

进度页面展示实际记录，不以问答数、轮数或状态字段认证科学质量。研究开始前先按[进度页规则](progress-page.md)提供浏览器预览入口并请求打开；展示成功与否如实记录，不等待用户确认、不因预览故障阻塞研究或交付。本地HTML与真实浏览器渲染是不同证据。

当前实时流程通过research dispatch/bind/complete复用native_evidence：bind的binding字段和complete的completion字段分别使用实际派发和完成记录。工具故障恢复遵循live-inquiry；科研方法自由不代表流程可选。

实时入口字段：dispatch传stage、question_id；bind另传binding对象，含dispatch_id、tool、arguments、agent_id、prior_status、host_reference，均取自实际调用；complete另传completion对象（dispatch_id、agent_id、status=completed、text、completion_source、host_reference）和evidence_ids。completion_source为collaboration.final_answer或collaboration.list_agents，text保留完整原文。已有调用参数由dispatch返回，不能自行改写。后续派发前确认上一轮已完成。
