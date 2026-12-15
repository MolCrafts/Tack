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
- 盲解的执行服务由 taskforge_solve 提供：taskforge_solve action=ready 写出服务就绪收据（交给 taskforge_blind action=service-ready）；taskforge_solve action=run 启动隔离、限时的解题作业与独立评分作业（mode=oracle 为参考解校准），整批评分结束时通知作为下一条消息送回本会话，并列出每轮的 Stage04 结果文件。按轮次顺序交给 taskforge_blind action=record，审阅提交与诊断后再由你 decide。
- 计算用 taskforge_compute 提交到计算集群；镜像用 taskforge_image。需要用户决定或操作员处理时用 taskforge_decide（kind=operator_action 表示运行环境需要先修复）。

## 宿主运行规则

- 一切计算都在计算集群上运行；宿主上只读写文件、整理文本，不跑科学计算、不装科学软件。
- 运行环境（Tack、本插件、molq、molab、配置文件、harness）不归你改。遇到平台或工具故障，记录现象与证据，用 taskforge_decide（kind=operator_action）报告并附修复建议，然后结束本轮；收到修复通知前不要重复会因此失败的步骤。
- 提交计算或盲解后，没有不依赖结果的工作就结束本轮；完成消息会作为下一条用户消息送达，不要轮询。
`;
}
