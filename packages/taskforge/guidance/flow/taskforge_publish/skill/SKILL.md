---
name: question-stage08-publish
description: 在保持科学设计和评价契约的前提下，编辑双语题面，完成语义与可读性审阅，并按阶段八目录规范冻结或发布题包。
---

# 阶段八：题面编辑、科学核对与目录冻结

读取 `inputs/publish/agent-context.json`、源题包、用户要求和本题科学审核。先确认背景、研究卡点、任务目标、评价指标、评分含义、可作答依据及结论范围。题型判断按绑定题型 Skill 复核。

## 路径

- 新任务的只出题冻结复用Stage03的实时研究及实际题包复核凭据，不再初始化空访谈来登记接受。历史任务的记录按原依据读取。

只出题任务使用 `freeze-prepare` → 双语编辑与审阅 → `freeze`，记录 `frozen`。
- 完成盲解和整题科学审核的任务使用 `prepare` → 双语编辑与审阅 → `finalize`，记录 `published`。

冻结或发布都是本地产物整理；后续平台上传由独立交付流程处理。

## 最终目录

```text
<题目目录>/
├── problem/
│   ├── instruction.md
│   ├── instruction_ch.md
│   ├── instruction_en.md
│   ├── interpretation.md
│   ├── task.toml
│   ├── environment/
│   │   ├── resource.json
│   │   └── resources.yaml
│   └── tests/
├── trace/
└── source_materials/
```

`problem/` 是唯一运行和评分边界，包含完整双语题面、环境、数据、脚本和测试。除三个题面文件和 `interpretation.md` 外，题包文件与阶段八绑定的源题包保持逐字节一致。

交付前核对 [resource.json 规范](../../contracts/external-resources.md)。仅当历史源包缺少该文件时，允许在 `environment/resource.json` 补录已有公开资源的来源与用法；将科学条件未变的依据写入 `resource_addition_review`。新增工具、改变版本或科研条件须返回设计修订。已有资源文件保持原字节，不在本阶段安装或实现工具。

`trace/` 保存解题过程中产生的追踪记录。

`source_materials/` 保存实际使用的参考材料；科研问题解读文件统一为 `problem/interpretation.md`。

阶段八必须在候选题包中生成或更新 `interpretation.md`，最终交付路径为 `problem/interpretation.md`。面向不了解该领域的读者，按[共同质量要求](../../contracts/scientific-question-quality.md)讲清研究问题、研究价值、已有研究和研究卡点，再解释本题让解题者做什么、怎样评价答案、结果能说明什么。本题涉及比较、复现或性能改进时，再按实际内容解释baseline、指标和结果；不为补齐解读而新增研究任务或虚构已完成的实验。文档必须为非空UTF-8文件，纳入题包摘要与编辑审阅；缺失时不能冻结或发布。最终目录根部只保留三个子目录。

阶段八负责题面编辑、双语审阅和目录整理，不生成压缩包。

## 双语题面编辑

先按[通用题面规范的阅读结构](../../taskforge_author/skill/instruction-authoring-standard-v1.md#阅读结构)从头阅读实际题面，判断背景怎样引出任务，条件、提交与评价是否容易定位。可重排段落、设置章节、拆解长句、消除重复和解释术语；科学含义保持一致，不要求措辞、段落顺序或题面字节不变。完善表达时保留符号、单位、参数、数据范围、边界条件、预算、容差、概率语义、基准职责、输出格式和评价时序。

中文 `instruction_ch.md` 与正文保持一致；英文 `instruction_en.md` 与中文内容语义等价。科学设计、难度、算法空间、物理模型、评分器和提交规则保持原样。原题面已经清楚时可以保留，但接受理由要来自实际阅读，不能把逐字节复制当成质量保证。interpretation帮助理解背景，不能替正文承担任务说明。

## 两项审阅

1. **读者可读性审阅**：先读实际候选题面，引用具体章节或句子说明背景、任务、条件、提交和评价怎样衔接，关键术语是否解释。发现跳跃、缺失层次或难以定位的信息时，指出位置并修改后重读；保留必要专业知识要求，但不能用“需要专业背景”解释基本组织缺陷。接受结论应有正文依据，不能只复述作者意图或列举文件。
2. **科学等价性审阅**：再与源题面、公开资源和评价契约核对，确认编辑未改变科学含义。保留的条件与消除的歧义要能定位；发现科学缺陷时返回设计修订，不能靠润色、补局限说明或作者自述消除。

将两项审阅及 `source_package_sha256`、`candidate_package_sha256`、`decision` 写入 `inputs/publish/editorial-review.json`。`decision=accept` 后进入冻结或发布。

## 验收

代码核对编辑范围、文件完整性、摘要绑定、双语文件、非空 UTF-8 解读文件和审阅记录；科学等价性与可读性由审阅正文承担。科学含义发生变化时回到科学设计或验证阶段。冻结记录保留源版本、源验证状态和编辑审阅；仅作者审核的冻结状态标记为 `frozen`，完成科学审核后的正式状态标记为 `published`。

使用 taskforge_research 时，按[进度页规则](../../contracts/progress-page.md)提供浏览器预览入口并说明实际展示状态，再报告题包路径、冻结/发布信号和验证范围。未确认渲染或预览故障不阻塞冻结、发布或交付，不等待用户确认。
