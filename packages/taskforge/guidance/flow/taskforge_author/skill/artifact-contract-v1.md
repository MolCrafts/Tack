# Paper2Task Harbor 题包固定规范 v1

本规范适用于所有题型。题型差异写在 `VALIDATION_CONTRACT.json`，不要为每种题型复制一套目录合同。

## 必需文件

最终题包必须包含 `instruction.md`、`task.toml`、`environment/`、
`environment/resources.yaml`、`environment/resource.json` 和 `tests/test.sh`。

`instruction.md` 必须说明目标、输入、输出、约束和可验证验收标准，并指向
`resource.json` 与 `resources.yaml`。它不得泄漏隐藏数据、阈值、参考值或标准答案实现。

`task.toml` 必须声明 `[task].name`（组织/题目格式）、可拉取的不可变预构建镜像、
真实绝对工作目录、资源上限以及 Agent/Verifier 超时。顶层 `name` 不会被当作题目名称；
缺少 `[task]` 或 `[environment]` 会在冻结前拒绝。Harbor-LBG 使用 `schema_version = "1.3"`。
`[agent] timeout_sec` 是 Researcher 执行阶段的墙钟上限，必须在执行前锁定；
它不是出题阶段的生成时限。`metadata.target_solution_time_sec` 如存在，只是解题目标
元数据，不进入 QuestionDesignBrief，也不参与出题约束；它不要求小于 agent 时限。
平台只校验实际执行上限的安全范围，不把 1800/3600/7200 写死成唯一合法墙钟。

`environment/` 是 Agent 可见的初始工作目录。它不得包含 Dockerfile、Compose、
标准答案、检查器、隐藏参考、提示或凭证。`resources.yaml` 必须完整声明捆绑、
外部和预安装资源。凭证只能引用环境变量名称。

`resource.json` 按[外部工具与资源规范](../../contracts/external-resources.md)记录真实来源、用法、科研条件和获取限制；没有外部资源时保留空列表。清单中声明外部资源不要求预装或捆绑。预构建镜像提供执行基础环境，不要求包含所有科研软件；解题者按题面允许的方式获取和使用资源。

`tests/test.sh` 必须在成功和失败路径都输出有限 reward，并评价科学结果而非某个
固定实现。无作者参考解时，它仍必须能用已知性质样例、无效提交和边界案例校准
grader；这些测试不是目标题的参考答案。

## 作者参考解与科学判断

当 validation.repeats 已设置时，准备私有 build/Dockerfile、solution/baseline.sh 和 solution/solve.sh。使用 taskforge_image build 构建 build 目录，将返回的完整摘要镜像引用写入 task.toml。禁止把凭证、私有文件或求解代码写入 Dockerfile。无 repeats 的旧题复评与只出题流程可以省略参考解。

没有作者参考解仍需独立评分与有意义的校准，不能把格式校准冒称满分解。挑战可达性、科学难度和科研价值由材料及实际验证证据判断，低分不能独立证明题目成立。结构齐全也不等于科学审核通过。

## 发布与方法边界

保留结构与可见性检查、有效评分器、真实隔离的Researcher证据及用户规定的执行范围。访谈、逐问审核、参考解和复现是主控可选方法；没有程序审核次数上限，不强制整轮重访谈。正式盲解的用户时限与轮数仍执行。

## 独立评分和文件交接

通用题包目录不变：`environment/` 是唯一公开文件装载源；`tests/` 仅送入独立评分沙盒，
`solution/` 仅供出题侧 Oracle 使用。不得将完整题包或个人存储挂载到解题沙盒。
预构建镜像必须是无本题评分器、答案和私有数据的干净基础环境；Dockerfile 只可放在私有 build/ 下。

生成 `task.toml` 时必须包含以下配置（source 与题面约定的实际答案目录一致）：

```toml
schema_version = "1.3"
artifacts = [{source = "/app/outputs", destination = "outputs"}]

[task]
name = "org/question-name"

[environment]
workdir = "/app"
docker_image = "registry.example/image@sha256:<immutable-digest>"

[agent]
timeout_sec = 600

[verifier]
environment_mode = "separate"
timeout_sec = 600
```

`artifacts` 是顶层字段。整目录收集，不允许排除提交文件或覆盖评分器路径。

`/logs/artifacts` 是 Harbor 的 verifier 运行时发布目录，不属于题包输入或
提交物。题包不应声明它，也不应为了满足 regrade 而创建它；regrade 只检查
题包显式声明的提交产物。
提交物在宿主侧封存摘要，评分重试使用相同字节的新评分沙盒，不重新执行解题。
评分器异常、环境故障和证据缺失不属于科学失败，不增加科学轮次。
