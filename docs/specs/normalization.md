# Tack 规范化：计算、会话、单一数据源

状态：分阶段实施。阶段 1（`@tack/compute`，以及把 autodev 迁过去）和阶段 2 的会话绑定部分（`tackTasks` 投影、自动弹出 Compute 和 Autodev 标签页、autodev 看板持久化）已于 2026-12-12 完成；superagent 的每个任务也已绑定一个会话（第一次尝试时打开，之后复用；每次尝试都是会话里的 `superagent` 后台作业，并有 Superagent 标签页）。阶段 3 已完成：taskforge 的批处理在 tack web 里运行，每个条目绑定一个会话（kind 为 `taskforge` 的作业，Taskforge 标签页），计算经 `@tack/compute`。阶段 4 已完成：`@tack/research`（最初是单独的 `@tack/research-jobs` 包，2026-12-14 并入）通过 DSH 的 `tools/post-execute` 钩子记录每次成功的 `molab_start_execution`，把这次 molab 执行作为发起会话里 kind 为 `research` 的作业，一直跟踪到结束，并提供 Research 标签页。

## 三条规则

1. **计算统一走 molq → Lavas。** Tack 只有一个计算入口 `@tack/compute`，用 molq 把任务提交到 Lavas。集群只注册一次，存在 molq 的全局注册表 `~/.molcrafts/molq/registry.db` 里，所有会话共用，Tack 这边的配置也只有 `$TACK_HOME/compute.json` 一份。插件不能自己拼 molq 命令行，也不能自己读集群配置。
2. **每个插件任务都绑定一个会话。** 不管 research、autodev、taskforge、superagent 还是计算任务，都属于某个 DSH 会话：从对话里调工具启动的，用调用方的会话；从网页面板或命令行启动的，新开一个带标题的会话。打开这个会话，右侧栏会自动弹出对应插件的面板。
3. **后端驱动前端，只有一个数据源。** 所有插件只在 `tack web` 一个进程里运行，状态也只存在那里（DSH storage domain 或持久化文件）。命令行和网页都只是同一后端的客户端：命令行通过 `@tack/devkit` 访问 `tack web`，没有在跑时会自动启动。UI 只读后端推过来的数据，不读命令行进程的内存，也不自己去读磁盘。

## 现状（2026-12-12 调查）

| 插件 | 计算 | 会话 | 状态 | UI |
|---|---|---|---|---|
| taskforge | 代码里直接调 molq CLI，集群写在 `$TACK_HOME/taskforge.json` | 没有绑定会话，跑在自己的 harness Host 和 CLI 进程里 | 散落在磁盘上的多份文件 | 没有 |
| autodev | worker 按 prompt 在 shell 里调 molq，配置借用 taskforge 的 | 已绑定 | 内存里的看板加 lab 记录，重启后丢失 | 面板每 3 秒轮询 |
| research / reproduce / manuscript | 经 molab HTTP 提交，默认 `local`（本机） | 已在会话里，但 molab 执行记录里没有会话 id | molab | 没有 |
| superagent | 本机子进程 | 没有绑定会话 | storage domain | 面板每 3 秒轮询 |

## 设计

### `@tack/compute`（所有 profile 都加载）

- **配置**：`$TACK_HOME/compute.json` 是唯一的配置，字段有 `molq`、`molqImage`、`cluster`、`definition`（集群定义文件）、`defaultImage`、`imagePreparer`、`runRoot`。
- **注册**：`tack compute register` 根据定义文件执行 `molq cluster register`；集群已存在时改为 `update`，并自动递增 revision。
- **后端（运行在 tack web 里）**：
  - 账本放在 storage domain `compute` 里，每个任务一行：`{id, ref, sessionId, plugin, label, projectRoot, state, ...}`。
  - 提交统一用 `molq job submit --request-key`，同一请求重试不会重复提交。
  - watcher 用 `molq job status` 轮询所有未结束的任务。
  - 每个 molq 任务同时登记成该会话的一个 DSH job，这样带来三点好处：会话的 Jobs 控件能直接看到它；agent 可以用 `job_wait` / `job_output` 等它；任务结束时会话会自动收到通知。`tack web` 重启后，按账本把还没结束的任务重新登记成 DSH job。
- **接口**：
  - 工具：`compute_submit`、`compute_status`、`compute_cancel`、`compute_logs`，自动绑定调用方的会话。
  - HTTP 路由：`/api/tack/compute`。
  - 命令行：`tack compute register|list|status|submit|cancel|delete|logs`，是 devkit 客户端。
  - 只能用 shell 的 Codex worker（比如 autodev 的 worker）调 `tack compute submit`。Codex provider 会把 `TACK_SESSION_ID`（父会话 id）和 `TACK_WEB_URL` 放进 worker 的环境变量，所以 worker 提交的任务也会记到同一个账本、同一个会话下。
- **UI**：右侧栏的 Compute 标签页，列出当前会话的任务，也可以看全部任务。

### 会话绑定与自动弹出（`@tack/devkit` + `@tack/ui`）

- 后端：不写自定义记录。每个 Tack 插件任务本来就是会话拥有的 DSH 后台作业（kind 为 `compute`、`autodev`、`superagent`、`taskforge` 或 `research`），DSH 自己会把 `job/registered` 和 `job/settled` 写进会话日志。DSH 禁止仓库外的插件调用 `appendPluginRecord`，所以这里不用它。
- 投影：`@tack/ui` 注册 `tackTasks` session projection，只折叠上面两种官方事件，得到 `{kinds, running, tasks}`。它随会话列表推送给浏览器，并由 projection cache 持久化，重启后不需要重放日志。
- 前端：`@tack/ui` 订阅 `sidebarRight.mounted` 和会话列表。会话一上屏，就为 `kinds` 里每个已注册的标签页类型调用一次 `sidebarRight.openTab(kind)`；每次重新进入会话都会再打开一次。每个插件注册一个与作业 kind 同名的右侧栏标签页：`compute`（@tack/compute）、`autodev`（@tack/autodev）、`superagent`（@tack/superagent）、`taskforge`（@tack/taskforge）和 `research`（@tack/research）。标签页从 tack web 的后端读取数据，并在投影变化时重新读取。
- 注意：DSH 的 README 规定只有 DSH 自己的 experimental 代码才能调用 `appendPluginRecord`。运行时并不拦截，但这是违反约定的用法，需要和 DSH 方确认，或者请他们开放一个正式接口。

### 单一数据源

- 面板不再轮询各自的 HTTP 路由，改为每个插件开一个 Typert Remote 流（`mode: 'stream'`，做法同 `@tack/attach`），或者直接读会话投影。命令行用的 HTTP 路由和流读同一份后端状态。
- autodev 的看板持久化到 storage domain，重启后能从那里恢复。
- taskforge 的批处理改到 tack web 里运行：BatchRunner 由插件服务托管，每个条目对应一个 DSH 会话，`tack taskforge batch ...` 改成 devkit 客户端。这一条推翻了 `docs/specs/taskforge.md` 里"不依赖 DSH 会话"的设计，需要同步修改那份 spec。
- research：molab 的执行请求没有可以放会话 id 的字段，所以绑定放在 Tack 这一侧做：`@tack/research` 观察 `molab_start_execution` 的结果，在 tack web 的账本里记下"会话 ↔ 执行"，并把执行作为会话里的 `research` 作业。
  - 计算目标由 molab 的 target 决定，目标应指向 molq 里的 lavas 集群（`molab target add`，registryId 和 clusterId 取自 molq 的注册表）。
  - 用 `local` 跑的执行会在作业输出和 Research 标签页里标出来。
- superagent：每个任务开一个会话（标题是 `owner/repo#n`），任务的阶段变化写成插件记录。

## 阶段

1. `@tack/compute`（配置、注册、账本、watcher、DSH job、工具、命令行），并把 autodev 迁过来。
2. 会话绑定、`tackTasks` 投影、右侧栏自动弹出；autodev 看板持久化（`$TACK_HOME/autodev/board.json`）；superagent 每个任务对应一个会话。
3. taskforge 迁进 tack web（会话、计算、面板）。
4. research 系列：执行记录带上会话 id，计算目标统一，加面板标签页。
