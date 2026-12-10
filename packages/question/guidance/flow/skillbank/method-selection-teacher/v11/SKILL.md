---
name: method-selection-teacher
description: 为方法选择题提供按阶段加载的研究问题、证据判断与科学审核指导；与通用阶段流程及任务协议组合使用。
metadata:
  revision: v11
---

# 方法选择题研究指导 · v11

使用任务绑定的本版本。读取[MANIFEST.json](MANIFEST.json)，先读common，
再只加载当前阶段的guidance；当前阶段声明questions时读取并结合通用调查目的
组织实际问题，审核当前科学内容时读取review。导航由Agent解释，程序不解析。

| 当前工作 | 阶段键 |
|---|---|
| 研究题纲 | brief |
| 完整初版 | author |
| 解释盲解结果 | blind |
| 成功原因分析与经验 | experience |
| 科学重构（旧difficulty语义） | reconstruction |

本Skill只补充方法选择题的科学判断；通用研究规范、问答和审核操作读取当前阶段context的generic_references；
缺少该入口时说明具体缺口并读取任务已提供的通用规范。任务协议提供阶段
顺序、时限、阈值、Hint和审核轮数，题型问题不重复规定它们。

Agent公开调查结论与可核查依据，回答留下缺口时持续追问。问题数量和加载记录
不能认证科学质量。不适用的研究对象不强行加入；缺失指导或冲突说明具体缺口。
只出题时按授权范围交付，不自行启动盲解或平台发布。

来源：保留v10科学指导，在新版本重组职责；原版本与任务快照不自动替换。
