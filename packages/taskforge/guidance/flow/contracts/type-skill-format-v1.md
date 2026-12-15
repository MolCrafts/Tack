# 题型Skill格式与加载合同 v1

用户确认的职责：通用阶段规定本阶段调查目的、过程与交接；共同科学规范
规定所有题目都要满足的要求；题型Skill定义希望得到什么题目，并提供引导问题和审核标准；任务协议规定执行政策；
本题材料、设计和实验记录提供具体科学依据。

## 目录与导航

当前规范版本：optimization-teacher/v9、method-selection-teacher/v11。
SKILL.md为入口；MANIFEST.json提供版本、common、review、stages和文件来源。
common.md先说明本题型希望解题者做什么、合格题目应具备什么。questions围绕这些要求提供起始问题，Agent依据材料与回答选用、追问或修正。review.md依据同一份定义审核最终题包，不用作者采用的工作方法代替成品判断。stages按brief、author、blind、experience、reconstruction提供当前阶段需要的说明，不规定统一的出题方法。

Skill正文、引导问题和审核问题要直接说明对象与要求。保留必要的科学术语，并解释它在本题中指什么；避免只写“论证充分”“评价有效”等需要读者自行猜测的要求。
不为没有特殊要求的阶段创建空文件。

科学导航由Agent阅读，程序不解析题型科学内容。Stage02是唯一结构适配点：
程序.skill_questions按当前v1合同读取MANIFEST中的Brief问题库路径，
校验任务内路径、摘要和非空问题列表；具体选用与追问由Agent决定。
Stage06/07由Agent显式提交questions和guidance_sources，不依赖MANIFEST布局。
通用引用由阶段context的generic_references提供；题型包在任务内移动时不依赖
仓库外部相对路径，也不会自动改用最新版本。MANIFEST结构变化时只修改
Stage02适配器并升级本合同，不在各阶段散布解析逻辑。

## 问答交接

新任务必须先完成[实时研究过程](live-inquiry.md)。下述interview-ready仅为旧原生访谈辅助，不是省略提问、调查、复核与追问的入口。问题库和原生代理角色可选，实时过程不可省略。

Stage06/07：prepare后阅读指导；选择记录问答时，提交interview-ready --plan PLAN_JSON。

```json
{
  "questions": ["结合本题选出的研究问题"],
  "guidance_sources": [
    {"path": "skillbank/实际绑定路径/SKILL.md", "sha256": "实际文件摘要"},
    {"path": "skillbank/实际绑定路径/stages/experience.md", "sha256": "实际文件摘要"}
  ]
}
```

实际阅读共同原则、导航、问题或审核文件时也列为来源。计划questions由Agent
结合通用调查目的、题型问题及本题证据组织，不要求机械拼接两套问题。
保存的是公开结论与证据，追问由回答缺口产生；程序不认证阅读或分析深度。

程序只检查问题非空、来源是绑定Skill内安全普通文件、摘要一致。
计划保存在inputs/<stage>/plans，问答绑定题包/决策或经验、题型快照、
阶段Skill及任务配置。finalize再检查实际依据。Stage06/07来源变化后重新prepare/
interview-ready，旧问答归档。原始科学记录保留，不伪造旧问答依据。
guide内部改名只需更新入口和显式计划，阶段代码不用修改。

Stage02保持taskforge_research.initialize接口。Agent组织questions与
guidance_sources；控制器记录新访谈来源，require检查依据变化。
使用访谈记录时，通过显式guidance_sources记录实际读取的来源；科学审核和追问轮数由主控按本题需要决定。
Stage02已有访谈需要采用新依据时，使用[renew-interview](interview-renewal.md)显式归档后重开；initialize不覆盖旧状态。

## 任务协议

全部题型使用research-loop-v2：按analysis_threshold严格大于触发分析，
hint_enabled=false。max_blind_rounds和task.toml时限为运行配置。作者参考解适用性由题型指导论证，
实际要求由任务配置与VALIDATION_CONTRACT确定。

已确认流程：Stage04 → Stage06经验 → Stage07重构 → Stage04，阈值0.6。
这些数值保存在任务政策，不写进题型指导。Stage01保存显式政策，未指定workflow
使用同一现代默认，不按题型分流。新服务收据、结果、决策和发布终态绑定准确配置；
修改协议不能重新解释已经完成的分数。历史任务和证据不自动改写。

## 版本与接受边界

原优化题v1-v7、方法选择v10及实际任务快照保留，新增版本不自动替换任务。
科学主张按共同规范与题型指导审核，程序不以文件、关键词或问题数量评分。
文件与来源检查不能证明出题质量。用实际问答和审核结果检验指导是否有效；是否启动正式盲解或发布仍由用户授权范围决定。
