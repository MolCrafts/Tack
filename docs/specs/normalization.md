# Tack 规范化：计算、会话、单一数据源

状态：分阶段实施。阶段 1（`@tack/compute`，以及把 autodev 迁过去）已于 2026-12-12 完成。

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
  - 命令行：`tack compute register|list|status|submit|cancel|logs`，是 devkit 客户端。
  - 只能用 shell 的 Codex worker（比如 autodev 的 worker）调 `tack compute submit`。Codex provider 会把 `TACK_SESSION_ID`（父会话 id）和 `TACK_WEB_URL` 放进 worker 的环境变量，所以 worker 提交的任务也会记到同一个账本、同一个会话下。
- **UI**：右侧栏的 Compute 标签页，列出当前会话的任务，也可以看全部任务。

### 会话绑定与自动弹出（`@tack/devkit` + `@tack/ui`）

- 后端：`bindSession(session, {plugin, kind, id, title})` 往会话日志里写一条 `plugin:tack/task` 插件记录（`appendPluginRecord`，带 ignorable 标记，所以 DSH 重启后会话照常能加载）。
- 投影：`tackTask` 这个 session projection 把上面的记录折叠成 `{plugin, kind, id, title}`，再通过 DSH 的控制流推送给浏览器，不需要额外的 HTTP 轮询。
- 前端：`@tack/ui` 订阅 `sidebarRight.mounted`。打开的会话如果带 `tackTask`，就自动打开对应插件在右侧栏的标签页（`sidebarRight.openTab`）。每个插件都注册一个 `session` 作用域的右侧栏标签页。
- 注意：DSH 的 README 规定只有 DSH 自己的 experimental 代码才能调用 `appendPluginRecord`。运行时并不拦截，但这是违反约定的用法，需要和 DSH 方确认，或者请他们开放一个正式接口。

### 单一数据源

- 面板不再轮询各自的 HTTP 路由，改为每个插件开一个 Typert Remote 流（`mode: 'stream'`，做法同 `@tack/attach`），或者直接读会话投影。命令行用的 HTTP 路由和流读同一份后端状态。
- autodev 的看板持久化到 storage domain，重启后能从那里恢复。
- taskforge 的批处理改到 tack web 里运行：BatchRunner 由插件服务托管，每个条目对应一个 DSH 会话，`tack taskforge batch ...` 改成 devkit 客户端。这一条推翻了 `docs/specs/taskforge.md` 里"不依赖 DSH 会话"的设计，需要同步修改那份 spec。
- research：发起执行时把 `dsh_session_id` 带给 molab；molab 一侧的计算目标统一成 molq 里的 lavas 集群，不再默认用 `local`。
- superagent：每个任务开一个会话（标题是 `owner/repo#n`），任务的阶段变化写成插件记录。

## 阶段

1. `@tack/compute`（配置、注册、账本、watcher、DSH job、工具、命令行），并把 autodev 迁过来。
2. 会话绑定、`tackTask` 投影、右侧栏自动弹出；autodev 看板持久化并改为推送；superagent 每个任务对应一个会话。
3. taskforge 迁进 tack web（会话、计算、面板）。
4. research 系列：执行记录带上会话 id，计算目标统一，加面板标签页。
