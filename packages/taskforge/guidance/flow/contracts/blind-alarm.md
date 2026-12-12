# 每轮盲解完成闹钟

闹钟属于 Stage04 通用执行职责；题型特定的分数含义由绑定题型 Skill 解释。
用户已确认：唤醒后核验、汇报结果与下一步建议，随后在已有授权内继续。

执行服务在私有 runtime 目录提供 started.json：supervisor_pid、started_at（带时区）、
timeout_sec。宿主 Linux /proc 必须与 PID 所属命名空间一致。结束时原子写 process.json，
至少包含 termination=finished/time_limit、exit_code；完整评分仍按 Stage04 原合同。

每次求解启动后立即运行 `python -B -m taskforge_blind.alarm_cli arm`，参数见 --help。
CODEX_THREAD_ID 必须来自启动会话的受信任运行环境；注册后监听器无需该环境变量。
以新的 execution_id 区分同一科学轮的故障重试。通知目录保存在当前版本
trace/validation/alarms/{event_id}；包含题包/配置/服务摘要，禁止跨运行复用。

随后在宿主独立会话启动 `python -B -m taskforge_blind.alarm_cli run --alarm-dir ...`，
stdin=/dev/null、stdout/stderr=watcher.log、start_new_session=True、close_fds=True，
避免被交互工具退出杀死；保存启动 PID，并确认 watcher.json 和存活状态。没有真实
监听证据不能称闹钟已设置。若服务尚未提供 started.json，应先适配服务启动交接。

结束收据立即通知；无收据的监督进程消失通知故障；超过截止120秒仍无收据通知
截止异常。该120秒只是终止收据/清理容差，不延长科学求解时限。闹钟不会终止
求解或代替执行器监督，不会仅凭退出码赋科学分。

Desktop 队列适配使用受信任的绝对 Codex 二进制；queue 返回成功仅代表已排队。
最多20次、每30秒重试；失败留 delivery.json，需修复通知层。event_id 稳定，
采用至少一次交付与消费者去重：收到消息先读 ack.json，completed 忽略；consumed
表示处理中或中断后待接续，读取检查点继续，避免重复评分、汇报或启动下一轮。
使用 ack 命令登记 consumed，完成核验/汇报/接续检查点后登记 completed。

汇报应给出版本/轮次、模型及时限、实际结束原因和耗时、评分与科学指标、证据位置、
解释的局限及下一步建议。模型/网络/运行器/评分器故障省略科学分，不占科学轮次。
只有结果持久化、用户汇报及接续检查点齐全才完成通知处理。自动通知不增加授权范围。

本地监听器可重启并沿用持久状态。宿主重启后的自动拉起尚未部署；重新进入任务时
检查 watcher.json，必要时重启监听。单个宿主监听器不能承诺在整机停机期间通知。
