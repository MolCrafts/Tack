---
name: inverse-synthesis-teacher
description: 设计、审核或迭代给定目标后构造可行实现的逆合成题；适用于跨领域的结构、路线或方案合成，不用于单纯从观测恢复未知对象。
metadata:
  revision: v2
---

# 逆合成题：从目标构造实现

先读[题型定义](common.md)，按 [MANIFEST.json](MANIFEST.json) 选取当前阶段资料。
题纲、题包和科学重设计以[成品审核](review.md)复核。Brief 的[问题库](questions/brief.json)
是调查起点，由 agent 按当前缺口选用和追问；不是必答清单。

任务使用 generic_references 提供的共同科学规范与阶段指导。本包定义期望的科学工作，
不规定调查次数、盲解轮数、时限或统一评分权重。已有任务保持其绑定版本。

v2 增加本题型专属的论证提交与收件约定；历史任务继续使用绑定版本。

设计题面、编写评分器、接收解题结果时，读取[构造或论证提交约定](submission.md)。
