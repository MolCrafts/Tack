# 实时研究与追问

出题先明确目标，再通过提问、调查、回答、复核和必要的追问形成设计。Agent决定问什么、用什么方法查证、何时换问题或结束；题型问题库仅供参考。这里规定的是实际过程和记录顺序，不是固定问题清单，也不按问数认证质量。

## 真实交互与故障恢复

正常出题必须执行本流程。主控模拟出题人的提问与追问，持续的回答者每次仅接收当前问题，实际调查后完整返回；主控收到回答后再核查并决定下一问。提问和追问数量不固定，调查方法由Agent选择。

ask之后调用dispatch，按返回的requested_tool与requested_arguments真实执行宿主调用，再用bind保存实际调用身份；等待回答者本轮final完成，读取相关证据并记录investigate，用complete提交原样完整回复和证据ID。complete自动从实际回复生成answer事件，主控随后review。后续问题继续同一回答会话。派发和完成记录是可核验的宿主调用记录，不是供应商签名；不得自行捏造身份或回复。

工具、权限或网络故障时，保存当前问题、实际错误与已完成记录，修复并续接；必要时可在工具之外完成真实交互并保留原始调用、回复与接续关系，再修复适配器接回交接。不要循环执行已完成的问题。替代方式不能变成主控代答、自填接受结论或降低目标；工具仍无法保存执行证据时，报告已完成的研究和具体交接阻塞，不冒称流程完成。

历史自问自答保留原状。新交接需要prepare创建的真实分轮过程，不用旧记录补造执行凭据。

## 开始与过程

Stage01为新任务设置`research_process=live-inquiry-v1`。Stage02、03、06、07的prepare在实际研究前建立或续接对应阶段的记录，返回进度页和记录路径。prepare重复调用保留记录；输入材料、配置或绑定Skill改变时保留旧过程，并为新依据建立过程。新依据需要复核哪些主张仍由Agent判断。

Agent每次调用只记录当前正在发生的一步，读取返回的证据后再形成回答，读取回答和依据后再复核。禁止预先写好整段答案、复核和追问再用脚本一次性演出历史。可以先熟悉材料以发现疑问；不能用完成题包后补写的问答解释代替设计过程。原有题纲或题包可以成为重新调查的对象，记录说明继承与重新检查的范围。

1. **ask**：先公布当前问题及提出原因。没有固定起始清单。
2. **investigate**：在问题发出后实际读取任务内证据文件的相关行。源码、计算日志、原始材料或已落盘的外部检索结果均可；记录文件摘要、位置、原文和服务器时间。外部工具原始结果先保存在任务内，准确说明工具与来源。读到文件不代表内容真实或科学检查充分。
3. **complete**：等待真实回答轮次完成后，归档回答者原样完整final及实际调用依据，引用返回的evidence_id；程序生成answer记录。不能引用另一问题的调查来冒充本轮新调查；可对原依据重新查阅。
4. **review**：核查回答及依据，说明设计影响。选择followup时提出具体追问，程序随即将它公布为下一问题；next表示需要一个新的研究问题；sufficient表示Agent认为本阶段已有足够依据。没有固定追问次数；确无进一步疑问时说明理由即可，不能制造无意义追问。
5. **finish**：对实际阶段产物复核后，说明结束理由并绑定文件或目录摘要。最终review的artifacts必须包含这些实际产物；先有接受结论、后写出不同内容的产物不能交接。

实施过程可来回研究、计算和修改，不要求先完成全部问题才能动笔。最终交接前所有当前问题都应有调查、回答和复核。必须补充研究时使用reopen保留旧结论后继续提问；程序不将旧接受结论套到新产物。

## 接口

命令字段与定点历史查询先用 taskforge_research 的工具说明查看；
上下文与重复证据输出按[开销指导](context-efficiency.md)处理，完整历史仍保留。

```text
taskforge_research action=ask <json>
taskforge_research action=investigate <json>
taskforge_research action=dispatch <json>
taskforge_research action=bind <json>
taskforge_research action=complete <json>
taskforge_research action=review <json>
taskforge_research action=finish <json>
taskforge_research action=reopen <json>
taskforge_research action=status
taskforge_research action=serve 0
```

每个JSON都带stage：brief、author、experience或difficulty。接口不接受历史导入、事件数组或自填时间。

| 操作 | 其他字段 |
| --- | --- |
| ask | question、reason；返回question_id |
| investigate | question_id、path、start_line、end_line；返回evidence_id和实际原文。路径在任务内，每次读取最多200行，按问题选取范围 |
| dispatch | question_id；返回真实宿主调用要求 |
| bind | question_id、binding；字段遵循原生执行凭据接口 |
| complete | question_id、completion、evidence_ids；completion是绑定调用的完整真实回复 |
| review | question_id、text、design_impact、decision；followup决策另带followup；最终复核带artifacts路径列表 |
| finish | reason、deliverables路径列表 |
| reopen | reason |

命令返回简短收据，status仅给当前问题、证据ID和阶段状态。完整历史保存在`inputs/research-process/journal.json`，由`出题过程.html`展示，避免反复把全量历史注入模型。

## 交接与真实性边界

题纲交接绑定两个Brief文件；初版交接绑定完整候选题包；经验调查绑定经验卡原稿；科学重构绑定新题包和设计记录。更改被复核产物后继续调查与复核，不能仅重新调用finish。新任务的只出题冻结复用同一份实际题包复核凭据，不要求再造空的旧访谈。

每个事件保存前序摘要和服务器时间，记录只追加。阶段产物、材料、配置和Skill摘要共同界定结论适用范围，过程证据随trace归档。页面从这一份权威记录生成，每步保存后刷新，显示未回答、调查中、待复核和追问来源，不能用手工完成表替代。

程序核对实际文件读取、先后关系和证据归属，不能证明Agent的内部思考或科学判断正确。主控复核不是外部专家审核，回答者继承上下文也不是盲解；如实标注两者边界。主控同轮自问自答不能代替真实分轮交互。科学充分性仍按用户目标、共同规范和绑定题型Skill审查。

历史任务没有该协议时保持原始证据及原有交接；新代码不将旧文件改写成实时问答。需要重新研究旧题时应明确创建新的真实调查，不能回填过去的过程。旧原生多Agent/访谈运行器仍可作为辅助，但不能以其空状态或补录Markdown替代新协议。
