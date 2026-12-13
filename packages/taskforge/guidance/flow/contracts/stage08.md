# Stage 08：题包冻结与发布契约

阶段八读取当前题包、科学审核、用户要求和 `inputs/publish/editorial-review.json`。低分盲解进入整题科学审核后，依据审核结论选择冻结、发布或返回科学重构。

## 操作路径

只出题任务执行：

```text
freeze-prepare → 双语编辑与审阅 → freeze
```

完成盲解和整题科学审核的任务执行：

```text
prepare → 双语编辑与审阅 → finalize
```

只出题冻结记录 `frozen` 与 manifest `final_freeze`；正式发布记录 `published` 与 manifest `final_publication`。

## 公共目录

```text
<question-directory>/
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

`problem/` 承载完整运行题包和评分器。`trace/` 承载解题过程中产生的追踪记录。`source_materials/` 承载实际参考材料。科研问题解读文件统一为 `problem/interpretation.md`。

阶段八必须在候选题包中生成或更新 `interpretation.md`，最终交付路径为 `problem/interpretation.md`。面向不了解该领域的读者，按[共同质量要求](scientific-question-quality.md)讲清研究问题、研究价值、已有研究和研究卡点，再解释本题让解题者做什么、怎样评价答案、结果能说明什么。本题涉及比较、复现或性能改进时，再按实际内容解释baseline、指标和结果；不为补齐解读而新增研究任务或虚构已完成的实验。文档必须为非空UTF-8文件，纳入题包摘要与编辑审阅；缺失时不能冻结或发布。最终目录根部只保留三个子目录。

阶段八负责题面编辑、双语审阅和目录整理，不生成压缩包。

## 文件与审阅

阶段八允许编辑 `instruction.md`、`instruction_ch.md`、`instruction_en.md`，以及生成或更新 `interpretation.md`；其余题包文件保持源包字节一致。两份语言文件都存在、使用 UTF-8 且内容非空。\n\n题面按[通用阅读结构](../taskforge_author/skill/instruction-authoring-standard-v1.md#阅读结构)实际编排：科学含义不变，段落顺序、章节组织和表达可以调整。可读性先从候选正文判断，再核对作者依据；具体审阅要求读[Stage08 Skill](../taskforge_publish/skill/SKILL.md#两项审阅)。不强制改写清楚的原文，也不以原样复制、解读文件齐全或一句自评替代审阅。代码不按标题、章节数或审阅关键词判定质量。

最终交付包含 `problem/environment/resource.json`。唯一的历史兼容例外：源包缺失时，可按[资源规范](external-resources.md)在候选中新增说明，并在 `resource_addition_review` 中确认它仅整理已有公开信息、未改变科研条件。已有资源文件不可在本阶段改写。需要新工具或改变条件时回到设计修订，不通过编辑补录绕过验证。

`editorial-review.json` 包含：

- `source_package_sha256`
- `candidate_package_sha256`
- `equivalence_review`
- `readability_review`
- `resource_addition_review`：仅历史源包缺少资源说明、在本次补录时必需
- `decision`：`accept` 或 `rewrite`

`decision=accept` 后执行冻结或发布。现有同内容产物支持幂等重试；新内容使用新版本记录。`current_package` 和 `initial_package` 继续指向源设计版本，编辑后的题包通过冻结或发布记录追溯。

阶段八保存源版本、源验证状态、编辑审阅、候选摘要、双语文件摘要和最终信号。阶段八产物整理与外部平台上传分开执行。
