# 开发实施

本分册保留实施依赖和审查要点，源码链接指向实际落点。各阶段保持可运行：先落基础事务和契约，再接入 Worker；退避重读与输入重新绑定一同接入。

## 依赖与验收导航

| 任务 | 先完成 | 覆盖决定 | 对应验收 |
| --- | --- | --- | --- |
| `P-HISTORY` 结构代次、冻结与提交 | 无 | `D-HISTORY`、`D-POINT` | `A-EPOCH`、`A-ORDER`、`A-COMMIT` |
| `P-BACKGROUND` 拆生成与会话单飞 | `P-HISTORY` 冻结契约 | `D-TRIGGER`、`D-SLOT` | `A-FAST`、`A-CARRY`、`A-BOUNDS` |
| `P-ATTEMPT` 唯一安全点、输入绑定和重试 | `P-HISTORY`、`P-BACKGROUND` | `D-POINT`、`D-RETRY` | `A-POINT`、`A-QUEUE`、`A-RETRY`、`A-COMMIT` |
| `P-READ` 保留范围与 Fork | `P-HISTORY` | `D-READ` | `A-ORDER`、`A-READ`、`A-FORK` |
| `P-MANUAL` 共槽与显式反馈 | `P-ATTEMPT` 的未定提交确认 helper | `D-SLOT`、`D-MANUAL` | `A-MANUAL`、`A-COMMIT` |
| `P-VERIFY` 验收与合并 | 以上均完成 | 所有决策 | [所有验收](05-testing-and-acceptance.md) |

## `P-HISTORY`：先提供能证明正确的短事务

- 在 [Agent schema `initSchema`](../../../apps/api/src/infra/db/schema.ts) 的同一次 v29 迁移中添加结构代次和内部可空列 `agent_message.compaction_commit_fingerprint`，后者只用于绑定候选的精确重放；旧产物及无 `candidate` 的手动同步产物为 `NULL`，公开 Message DTO 不变。先写保留 v28 数据的迁移用例（会话指针、Message/Part/ToolExecution、Run／队列关联和已有索引），保留 v28 旧签名，同步更新当前定义、列白名单、版本分类、旧迁移链和 v29 canonical 定义。检查新建库与升级库的 canonical 结果一致；不能仅让新库测试通过。
- 盘点 [store 的 `updateSessionPointer`](../../../apps/api/src/modules/agent/agent-message.store.ts) 调用。明确在回退、有效的 `moveMessageHead` 和所有写 compaction root 的事务递增代次；普通 append、终态收敛和流式 supersede 保持旧代次。检查 Fork 新 Session 的默认值以及共享祖先未动。
- 在 [内部读契约 `AgentApiCompactionSourceRequestSchema`](../../../packages/shared/src/internal-contracts/agent-api-read.ts)、[Worker 读路由](../../../apps/api/src/modules/agent/routes/agent-worker.routes.ts)、[resolver 的 `resolveForCompaction`](../../../apps/api/src/modules/agent/read-side/model-context-resolver.ts)、[Worker `AgentApiClient`](../../../apps/agent-worker/src/runtime/apiClient.ts) 增加冻结预期坐标和输出代次、PromptContext 的内部代次。快照坐标必须在同一次读事务验证；更新 strict body key allowlist、schema、测试 fixtures，保留 API 返回 `oneShotSystem/uiLocale` 及手动入口的现有调用（不在 API 外重读它来绑定 epoch）。
- 在 [压缩服务 `commitCompactionWithTerminalIntentFromWorker`](../../../apps/api/src/modules/agent/agent.composition.ts) 与 [store 的 `commitRunCompaction`](../../../apps/api/src/modules/agent/agent-message.store.ts) 实现[原子提交与重放](03-architecture-and-data-model.md#提交事务与重放d-history)：自动新写必须带冻结候选，显式手动空槽兼容旧同步载荷。所有新写校验活动 Run、工作阶段、Stop/删除保护、无 streaming、工具块闭合和当下 CAS；冻结候选另校验结构 epoch/旧 root/祖先 cutoff 和非空合法锚。落库复用现有索引；只有摘要写事务能首次产生 `compaction_completed`，通用 `persistRunTerminalIntent` 不得凭空创建成功意图。自动写入拆除覆盖前台 notice 的副作用；手动原有清理除非与已定共槽语义冲突不重做。做出可区分的内部结果，不把无响应当确定无写。
- 复用 [shared 的 `primaryProjectionIdentity`](../../../packages/shared/src/agent-primary-projection.ts)，在内部提交 schema/路由/客户端传递身份。先识别存量产物的精确重放（不重新校验当前设置）；新写时将 Worker 本轮身份比对 API 按 Run 选择解析的当前合法身份，一致后才校验锚。用可区分的明确未写结果（如 `projection_identity_mismatch`），不把它塞进无原因的 `ignored` 或锚失效结果，不新增 UI 错误。来源规划 fingerprint 与此字段分别校验，不把执行配置或凭证加入载荷或日志。
- [产物确认 `confirmCompactionCommit`](../../../apps/api/src/modules/agent/agent-message.store.ts)：同一读快照先检查产物身份，再判定**原提交 Run**已持久关闭写入权且无产物，才返回 `closed_without_artifact`。冻结期内 `not_committed` 不转换为空槽，不能以 Worker 返回／退休或仅见到另一个活动 Run 替代持久阶段证据。
- 先以 SQLite 行级断言验收。不用跨实例竞争 mock；可用受控制的延迟或已有双连接事务 fixture，覆盖正常追加、回退与确认响应丢失。

## `P-BACKGROUND`：只允许冻结快照进入后台

- [执行器](../../../apps/agent-worker/src/runtime/compaction/executor.ts) 拆分 `freeze`、`generateFromFrozen`、`commitFrozen`；冻结保留 `oneShotSystem` 与 Worker 从 `uiLocale` 物化的任务提示。共用输入物化、planner、摘要模型选择、无收益判断和延时函数；提示职责不移到 API。后台纯生成方法的依赖不应包含 API 写入／Run notice。
- Runner 使用 [`SessionCompactionSlots`](../../../apps/agent-worker/src/runtime/compaction/session-slots.ts)，在新的放行边界预留槽与生成额度，冻结成功后启动不 `await` 的生成。为生成、关停取消、成功丢弃源、失败释放、迟到 Promise 失效建 mock 门闩。保留当前 Worker `finally` 立即释放前台槽，不把摘要加入 Run 的子任务追踪、Stop 注册或 drain 判据。
- 接通 [Runner 的 `processRun` 与 `startBackgroundCompaction`](../../../apps/agent-worker/src/runtime/runner.ts)：不改变 usage 触发，收到 `pendingTools` 先处理，下一轮闭合确认后只同步取冻结输入、随后继续普通模型步。去掉旧自动失败抛错与旧自动压缩 notice；不要为了吞错误捕捉真实的 Run 取消或控制写入异常。

## `P-ATTEMPT`：按“真的要发”建立统一写入点

- 用 [Runner 的 `maybeApplyReadyCompaction`](../../../apps/agent-worker/src/runtime/runner.ts) 在主循环步数和取消检查后、普通首轮/工具续轮准备前检查待办。后台 Promise 只置 `ready`；在检查点用当前已解析 profile 提交，重读后**同一 profile**构包，不在 RPC 返回处替换 adapter／model。投影不一致时不写摘要，以当前上下文和原 profile 正常发包。保持 streaming 回复和工具收口时序。
- 把 `complete_or_continue` 的 `continue` 标记保留到下一轮 `prepare`；该轮首次尝试不提交，`finish` 仍走原意图，避免撤回刚才排队项后多发模型或写摘要。普通交互首轮安全检查在 `prepare` 之前，`prepare → inject → begin` 原样连续。恢复中的已有 Assistant 走原认领/替换，不直接切 root。
- [Runner 的 `runModelStep`](../../../apps/agent-worker/src/runtime/runner.ts) 在每次尝试实际构包并 `begin`；按原计数退避，撤下失败 streaming 节点并验证控制结果，再走正常路径共用的待办检查。复用 `evaluateInteractiveModelContext` 的输入物化和 hash 计算，但不重新取队列；新尝试只从已注入 User 的 PromptContext 计算 hash 和 revision，在 `begin` 原子绑定。`discard` 更新 superseded 与失效绑定，既不重放部分失败回复也不重执行工具；恢复分支仍保留 `replace` 及其测试。
- 给同一步内部 retry `begin` 显式保留状态语义，避免 [store 的 `appendStreamingAssistant`](../../../apps/api/src/modules/agent/agent-message.store.ts) 提前清 notice、模型错误、计数与下次时间。无／有已提交摘要都一样；仅在有效输出或成功完成时由 [`clearRetryNoticeAfterSuccess`](../../../apps/agent-worker/src/runtime/runner.ts) 清理，首轮开始语义不变。
- 保留 `maxRetries: 0`、模型错误与本地／控制错误的类型分界。删除绑定路径中把 Provider 上下文码直接跳出同一重试策略的检查，而不是删除用于安全诊断的白名单。当前写入未定按已有控制路径退出，不被普通 `catch` 重分类为模型失败，也不覆盖前台状态。
- 为后续 [`submitting` 确认](03-architecture-and-data-model.md#未定提交的后续确认)共用 Worker 的 `confirmPendingCompaction`，模型安全点和显式手动 Run 各在其已有入口调用。helper 绑定原提交身份，只发一次有界只读确认；校验仍是同一槽再消费／释放，未知保留；不做写入或重投。普通空槽或 `generating` 不发确认 RPC；仍未知时模型路径按原不确定控制退出，不发包、不等待后台。Idle 无确认。

## `P-READ`：保留模型与窄查询，不改共享历史

- [`ModelContextResolver`](../../../apps/api/src/modules/agent/read-side/model-context-resolver.ts) 沿用摘要、原文尾部、后续消息投影；增加 `D` 跨 Run 回放、多个工具结果／旧摘要过滤的样例。如果模型读侧无需行为代码改动，不为形式整洁重写它。
- 在 [窄读 `getLastAssistantText`、`getLatestTodolistToolExecution`](../../../apps/api/src/modules/agent/read-side/sqlite-message-query.ts) 将当前摘要的有效保留区间纳入 `/l` 和 `/t` 查询。借用 resolver 的同一锚范围语义，不扩大到归档或非祖先；独立保留按 Run ID 的最终文本查询、归档边界、Timeline 与回退。
- [Fork 存储入口 `forkHistoricalMessageSession`](../../../apps/api/src/modules/agent/agent-message.store.ts) 把已有内部/公开边界策略透传到真正选点处，仅内部隐式前驱可接受已完成摘要。模型 root 如果目标本身是摘要须设成目标，验证整个保留区间，走现有子会话引用创建。确保独立定时 Fork 与公开 API 的类型门槛未放宽。

## `P-MANUAL`：有手动 Run 才显式提交，结果可见

- 在 [手动 Worker 入口 `runManualCompaction`](../../../apps/agent-worker/src/runtime/runner.ts) 与自动 runner 共用槽；区分 ready 兼容可复用、生成中／不相容未做、过时可释放。碰到旧 `submitting` 调用上述共享 helper：`committed` 或 `closed_without_artifact` 均转入正常空槽手动 planner／no-op；仍未知才本次未执行，保留槽、不换身份重投。旧产物不产生本次手动成功意图。没有 API 竞态预检，不要求先发聊天；仍走手动 `runId`/dedup，实际写入与成功意图同事务。
- 未执行码 `compaction_background_in_progress` 和 `compaction_background_incompatible` 走[共享终态元组 `AgentTerminalResultCodeSchema`](../../../packages/shared/src/contracts/agent.ts)与 [Web 的 `agentRunTerminalMessageKey`](../../../apps/web/src/features/workspace/tools/agent/agentRunTerminalPresentation.ts)，复用既有的中英文本机制和 Worker／API 校验。不把“可否用候选”状态公开变成一套新协议。
- 扩充 [外围只读路由](../../../apps/api/src/modules/agent/routes/agent-peripheral.routes.ts) 复用已有受保护 Run 结果。在 [飞书的 `createManualCompactionFeedback`](../../../plugins/feishu/src/manual-compaction-feedback.ts) 为登记后首查与终态 SSE 共用手动结果处理，按 Run 合并并发发送并沿用发送去重。先记录在途首查收到的终态触发，再合并；首查 `running` 时由该触发补读一次，首查已终态时直接收敛，不重复读或发。用门闩覆盖首查已读 `running`、终态 SSE 先于首查回执到达的交错，也覆盖终态早于登记。普通对话通知不改，不新增轮询、新事件或 ACK。

## `P-VERIFY`：提交前核对

- 按 [验收场景](05-testing-and-acceptance.md) 提交可重复的测试名称、涉及的风险及结果。对命令区分定向定位和完整回归；不要把设计期未运行的命令写成已通过。
- 审查新字段仅内部、产物索引和指针原子、发布自然完成事件不重复、冻结生成不持有 SQLite 写事务、摘要不泄露到日志。把范围外的性能和生产接入建议另行记录，不扩大本次合并口径。
