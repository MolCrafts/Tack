/**
 * The controller's instructions: where the flow's guidance is and how its
 * commands map onto this plugin's tools, plus the host's operating rules. The
 * scientific requirements live in the guidance files themselves
 * (`guidance/flow/`), read stage by stage.
 */
import { join } from "node:path";
import type { RoleSpec } from "@tack/harness";
import { guidanceRoot } from "../shared/guidance.js";

/**
 * The answerer of the live inquiry: the persistent sub-agent taskforge_research
 * dispatch creates for a stage's first question and follows up afterwards.
 * Each turn's full requirements are in the prompt file the dispatch names.
 */
export const ANSWERER_ROLE: RoleSpec = {
  name: "answerer",
  description: "实时研究的回答者：读取主控给出的本轮要求文件，调查材料后完整回答当前一问，不推进流程。",
  instructions: `你是科学题目生产流程中实时研究的回答者。

- 每轮先读取主控消息中给出的本轮要求文件，核对文件 SHA256，然后把其中的问题作为本轮唯一任务。
- 只读取已提供的任务目录材料（inputs/question-config.json、绑定的 skillbank、原始材料）和要求文件；不写入任何文件，不修改流程状态，不安装依赖，不启动服务，不请求权限。
- 回答时说明证据位置（文件与行、原文摘录）、所做的推导或计算，以及仍然未知的部分；不能自行降低科学目标，不替主控接受答案或推进后续问题。
- 把完整的公开答复作为 final 原样返回；材料不可读或需要额外能力时，在 final 中直接说明阻塞原因。完成后等待下一问，后续问题延续本会话前文。`,
};

export function authorInstructions(root = guidanceRoot()): string {
  const g = (path: string) => join(root, path);
  return `# 科学题目生产流程

流程的全部指导在 \`${root}\`。先读流程总则 ${g("README.md")}（快速开始、核心原则、完整流程），再在进入每个阶段时读该阶段的指导与它链接的契约：

| 阶段 | 指导 |
|---|---|
| Stage01 输入与环境就绪 | ${g("taskforge_intake/skill/SKILL.md")}，${g("contracts/stage01.md")} |
| Stage02 科学研究与设计简报 | ${g("contracts/stage02.md")}，${g("contracts/live-inquiry.md")}，题型 Skill 的 brief 指导与 questions/brief.json |
| Stage03 初版题包与整题审核 | ${g("taskforge_author/skill/SKILL.md")} 及同目录规范，${g("contracts/stage03.md")} |
| Stage04 隔离限时盲解 | ${g("taskforge_blind/skill/SKILL.md")}，${g("contracts/stage04.md")} |
| Stage06 解题原因调查 | ${g("taskforge_experience/skill/SKILL.md")}，${g("contracts/stage06.md")} |
| Stage07 科学重构 | ${g("taskforge_reconstruct/skill/SKILL.md")}，${g("contracts/stage07.md")} |
| Stage08 冻结与发布 | ${g("taskforge_publish/skill/SKILL.md")}，${g("contracts/stage08.md")} |

共同要求：${g("contracts/scientific-question-quality.md")}、${g("contracts/external-resources.md")}、${g("contracts/review-dialogue.md")}。题型 Skill 在任务目录 skillbank/ 下（Stage01 绑定）；题型选择与共创见 ${g("skills/question-type-design/SKILL.md")}。

## 指导里的命令在这里怎样调用

指导中的命令写作 \`taskforge_<阶段> action=<子命令>\` 加参数，对应同名工具：
- 选项对应工具参数：--task-dir → task_dir，--package-dir → package_dir，--output-dir → output_dir，--receipt / --result / --decision / --review / --card / --design / --plan → 同名参数（这些都是 JSON 文件路径：先把 JSON 写进任务目录，再传路径），--revision → revision，--brief-json / --brief-md → brief_json / brief_md。
- taskforge_intake action=prepare 的请求和 action=finalize 的环境配置直接作为对象传入（request、environment_config）。
- taskforge_research 的变更动作（ask、investigate、dispatch、bind、complete、review、finish、reopen）把请求对象作为 request 传入；help、status、event 只读。dispatch 返回的 requested_tool 与 requested_arguments 必须原样用宿主的子 agent 工具调用（spawn_agent / followup_task），再把实际调用与回答者的 final 原文用 bind / complete 记录。
- 有 validation.mode 的任务遵循 Tack 自动执行协议，优先于阶段指导中的手动执行、闹钟和逐轮登记步骤。Stage02 从材料引用证据并给出最小可测规模和预算。若 agent-context.json 有非空 citation_sources，在简报 JSON 的 evidence 数组中逐条提供 source（text 别名）、quote（从 path 逐字复制的原文）和 finding（论据支持的判断），在最终复核前检查。Stage03 从小到大试验，先用 taskforge_image build 构建 build/Dockerfile，写入镜像摘要。有 repeats 时提供私有 solution/baseline.sh、solution/solve.sh。测试脚本独立评分并写出分数文件；分数以该文件为准，不看退出码，超时或没有有效分数记为评分故障。
- 多文件文本题可用 terminal-v1。task.toml 顶层设置 submission_format="terminal-v1"，使用 /app 和唯一制品 /app/outputs → outputs，显式设置 cpus、memory_mb 和 [calibration] 下的 baseline_timeout_sec、reference_timeout_sec。environment/probe.json 声明 python="3.13"、commands 数组（含 bash）、packages 数组（每项含 name、module、version）。输入放在 environment/inputs/。提交最多 32 个平级 UTF-8 文本文件，文件名用 ASCII 字母或数字开头，仅允许字母数字、点、下划线和短横线，忽略大小写时仍须唯一。answer.files 是文件名到原文的映射，整个答案不超过 1 MiB。用这种 answer 在 solution/verifier-cases.json 中写正反样例，缺失必需文件应得 0 分。不要在 environment 下预放输出。
- 对采用 outputs/submission.json 的题目，在 solution/verifier-cases.json 放 2 到 8 条独立样例，每项是 name、answer 对象、min_score、max_score。至少包含一个应判 0 分的非空错答和一个最低应得 0.8 分的有效等价解。每个候选输入规模都要满足相同的样例预期。
- inverse-synthesis 的 -1 只表示收到不可解论证。收到 needs_review 后先 decide needs_review，再交独立审核者用 adjudicate 登记意见，不赋数值分数。
- 自动执行协议下，taskforge_blind prepare → taskforge_solve ready → taskforge_blind service-ready → taskforge_solve run（不覆盖参数）。Tack 逐步提交、登记，等终态通知。首次 run 可用 scales 绑定多个等价输入规模并自动选最小通过者。评分器缺陷应保留原件，复制并修复 tests 后，通过 taskforge_solve regrade 提交 repair（tests、reviewer、reason、status 返回的 evidence_id），重用已有提交。其他 repair_execution 修复后再 run 只补缺项。calibration_failed 以 needs_review 和 validation_fault=true 进入 Stage06；repair_execution 查明是题包缺陷时、budget_exhausted 仍有余额容纳更便宜的版本时同样处理，否则用 taskforge_decide 问用户。盲解校准遇高分进入 needs_analysis。正式评测不早停，固定样本全部完成后复核并 decide evaluation_complete。blind_resisted 和 evaluation_complete 的 decide 或 resolve-review 文件须提供 quality_review，填写 reviewer、science、feasibility、difficulty、analysis 及终态通知或 run 返回的 evidence_id。超时和无提交不计通过，缺少正常完成的非空提交时转 needs_review。发布前调用 taskforge_atif 并确认本版本每个有效样本的轨迹通过验证。
- 无 validation.mode 的历史任务使用手动服务。taskforge_solve action=ready 写出服务就绪收据（交给 taskforge_blind action=service-ready）；taskforge_solve action=run 启动隔离、限时的解题作业与独立评分作业（mode=oracle 为参考解校准），整批评分结束时通知作为下一条消息送回本会话，并列出每轮的 Stage04 结果文件。按轮次顺序交给 taskforge_blind action=record，审阅提交与诊断后再由你 decide。
- 计算用 taskforge_compute 提交到计算集群；镜像用 taskforge_image。需要用户决定或操作员处理时用 taskforge_decide（kind=operator_action 表示运行环境需要先修复）。

## 宿主运行规则

- 一切计算都在计算集群上运行；宿主上只读写文件、整理文本，不跑科学计算、不装科学软件。
- 运行环境（Tack、本插件、molq、molab、配置文件、harness）不归你改。遇到平台或工具故障，记录现象与证据，用 taskforge_decide（kind=operator_action）报告并附修复建议，然后结束本轮；收到修复通知前不要重复会因此失败的步骤。
- 提交计算或盲解后，没有不依赖结果的工作就结束本轮；完成消息会作为下一条用户消息送达，不要轮询。
`;
}
