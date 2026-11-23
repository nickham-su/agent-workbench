# 技术、实体与协议

## 权威状态与责任

| 实体 | 位置与内容 | 责任 |
| --- | --- | --- |
| Session 结构代次 `historyEpoch` | 新增 `agent_session.history_epoch INTEGER NOT NULL DEFAULT 0 CHECK (history_epoch >= 0)`；内部读取，不改变公开 Session schema。旧库与新／Fork 会话默认 0。 | Revert、真正改写已定稿历史（包括所有生效的回拨入口）、切换摘要 root 时，与原写入同事务递增。普通追加、Run 创建/结束、Stop 本身、流式尝试的 replace/discard 不递增。 |
| Session 通用 `revision` | 现有 `agent_session.revision`、`headMessageId`、`contextRootMessageId`。 | `revision` 仍负责读写 CAS 与 Timeline 增量；摘要提交递增。**不判断候选新旧**：生成在途期间发生合法追加，允许提交到更新坐标。 |
| 冻结输入 | 一次闭合读快照：workspace/session、来源 Run（诊断）、`cutoffMessageId`、旧 `contextRootMessageId`、`historyEpoch`、取样 `revision`、已定稿源块、API 返回的 `oneShotSystem/uiLocale`、Worker 按语言物化的任务提示和配套 profile；规划后固定非空 `retainedFromMessageId`、前缀和保留窗口。 | 只供这次摘要生成及其模型重试使用；不为失败重新读 live source。现有 planner 负责如何选择原文尾部，成功计划始终非空锚。 |
| 就绪候选 | 仅内存：会话作用域、冻结 cutoff/root/epoch、非空锚、来源 planner fingerprint/语言等必要信息、摘要文本、稳定摘要及文本 Part ID、可选来源 Run ID。 | 不保存执行凭证、附件字节、完整 `CompactionSource`、原文前缀列表。来源 Run 不是写入授权，也不是比较最近 Run 或要求成功终态的依据。 |
| 提交载荷 | 领取者为当前 `runId`；绑定最新期望 `head/revision`、本次主模型投影身份、候选冻结坐标、IDs、锚、文本、第一次提交的 `createdAt`；手动增加既有成功意图。 | 同一组尝试一旦发出不换任何字段。产物 `originRunId` 归提交 Run；确认按同一提交身份，不回借旧 Run。 |
| 摘要产物 | 既有 `completed` `compaction` Message 及一条摘要 Text Part；`previousMessageId` 指向提交前最新 head，`retainedFromMessageId` 指向保留原文第一条。内部可空列 `agent_message.compaction_commit_fingerprint` 绑定精确重放所需的冻结 cutoff/root/epoch 和投影身份；旧产物及无 `candidate` 的手动同步产物为 `NULL`，公开 Message DTO 不变。 | 更新摘要、Part、既有索引流程以及 Session head/root/revision/epoch；不需要改历史节点或新增候选表。 |

**迁移要求。** 旧 v28 库经 [`initSchemaInternal` 的增量迁移](../../../apps/api/src/infra/db/schema.ts#L1423-L1445) 保留数据，在同一次 v29 迁移中用 [`ADD_COMPACTION_HISTORY_FIELDS`](../../../apps/api/src/infra/db/schema.ts#L11-L19) 添加结构代次和可空指纹列；版本／列白名单、canonical schema 验证和已支持的旧升级链均对齐 v29，保持新建库与升级库一致，不能让旧库误进重建。基础表见 [`agent_session` 定义](../../../apps/api/src/infra/db/schema.ts#L1027)。[`updateSessionPointer`](../../../apps/api/src/modules/agent/agent-message.store.ts#L396) 仍为共享写点，只有成功的 Revert、真正移动定稿 head 和摘要提交才显式递增结构代次。对照 [`revertBeforeUserMessage`](../../../apps/api/src/modules/agent/agent-message.store.ts#L892) 与不递增代次的 [`discardStreamingAssistant`](../../../apps/api/src/modules/agent/agent-message.store.ts#L843)。

## Worker 与受保护 API 的接线

- `CompactionSource` 在现有一致读事务中增加历史代次；冻结调用以当前闭合 head/revision 为预期坐标，读到其它坐标则本次不启动。内部 `PromptContext` 一并暴露同一坐标的代次，用于安全点的快速失效判断；后端写事务仍是权威。同步改 TypeBox、路由、APIClient 与 fixtures，不把这些字段补进公开 Session 响应。API 保持[在 `getCompactionSource` 返回 `oneShotSystem/uiLocale`](../../../apps/api/src/modules/agent/agent.composition.ts)，[Worker 用 `compactionPrompt` 组装任务提示](../../../apps/agent-worker/src/runtime/compaction/executor.ts)，冻结包含该物化结果，不迁移提示归属。
- 压缩执行器拆出冻结输入的“生成候选”和提交两阶段；复用 planner、无收益判断和退避。手动空槽保留原重规划边界，自动不重新取源。自动用后台独立 signal，不挂 Run 生命周期；Worker 的外部运行方式/进程退役能力仍按当前策略（没有 Worker 的既有 fallback 不新增自动压缩实现）。
- **候选相容性**重用来源 [planner 的 `computeCompactionProfileFingerprint`](../../../apps/agent-worker/src/runtime/compaction/planner.ts)，比较生成时和本次已解析 profile 的主／摘要模型和 Provider、适配器、窗口等规划条件；手动另比较提示语语言（只有 `zh-CN` 选中文，其余走英文）。它不是完整设置快照，也不证明 API 与本次出站请求的投影一致。候选本身不兼容：自动可释放，手动明确本次未执行、保留仍有效的候选。
- **当前投影身份**由 Worker 从本次已解析的 profile 生成，自动路径使用实际发包的同一 profile。字段仅为 Provider ID、适配器种类（含 Provider `npm` 所对应的主投影标识）、内部模型 ID、规范化后的实际 Provider model ID。[shared 的 `primaryProjectionIdentity`](../../../packages/shared/src/agent-primary-projection.ts) 采用规范化的模型 ID，与 [Runner 的 `runModelStep`](../../../apps/agent-worker/src/runtime/runner.ts) 发包选用的 profile 一致。内部提交传入该身份；API 先比对当前 Run 固定的 Provider/模型选择和配置下解析出的合法投影身份，相同后才用该身份校验保留锚及 replay 可见性（尤其官方 OpenAI Responses 的 replay-only Assistant 起点）。不一致返回可区分的明确未写结果（示例 `projection_identity_mismatch`），**即使锚在双方投影中都有效也拒绝本次新写入**。这是内部结果，不是用户契约或新的 UI 错误；原候选可待下个合法点，Worker 不用 API 解析出的新 profile 替换本轮发包 profile。无需锁设置，也不传 base URL、凭证、任意 Provider options；精确重放先查已有产物身份，不受晚到配置变化影响。
- [内部压缩提交契约 `AgentApiCommitCompactionWithTerminalIntentRequestSchema`](../../../packages/shared/src/internal-contracts/agent-api-message.ts) 将冻结 cutoff/root/epoch 与当前投影身份组成 `candidate`，用当前 `runId` 和当下 CAS 坐标提交 `ready`。自动新写必须带 `candidate`；显式手动空槽仍兼容不带 `candidate` 的同步载荷，沿用当前快照绑定和有界重规划。区分已写入、明确未写入（可再尝试的坐标冲突、投影身份不一致、已失效或失权），以及传输／结果不明；第三类是客户端观察而非数据库成功状态。遗留 `ignored` 不表示成功或可重新投递的确定冲突。

## 提交事务与重放（`D-HISTORY`）

自动写入只在模型安全点领取；显式手动 Run 走自己的写入入口。单 Worker 已占槽仍需数据库校验；停止、回退、运行收敛和迟到 RPC 并不由进程内 `Map` 保证。所有以下数据库检查、原子写入在同一 SQLite 写事务内；把摘要网络请求、退避和文件处理留在事务外。

- **精确重放识别放在新写入校验前。** 身份与载荷完全配对的存量产物（含旧格式）可确认成功，即使 head 已前移、手动意图已收敛或当前配置已变更；不再用当前 profile 或历史坐标重新校验原请求。已有同 ID 但归属或载荷不同不是正常冲突，不覆盖也不返回成功。确认 API 仍只接受当前 `workspace/session/提交 Run/摘要 ID`，不允许跨会话借用。
- **写入授权。** 会话与 Run 归属当前 workspace；对应会话存在且未越过删除保护；Stop 屏障已解或不存在；提交者是该 Session 当时的活动 Run，phase 仍 `work_pending`/`work_in_progress`，没有终态意图。普通用户或 Subtask 的活动 Run 只写产物；只有显式手动 Run 可以带原有 `compaction_completed` 意图。不能用已结束的来源 Run 补写。
- **新写边界已闭合。** 自动与手动新写均拒绝 streaming／active Assistant 或当前有效路径上未闭合的工具块；无 `candidate` 或无保留锚的手动载荷也不能跳过该检查。不能让读侧过滤掉坏块后误判为可写。
- **冻结历史仍有效。** 候选的 epoch 和 root 必须等于当前值，cutoff 在当前 head 的祖先链（可等于 head），非空保留锚在同 workspace 的冻结有效窗口内、最晚不超过 cutoff。冻结前缀已由一致读和完整块 planner 验证；epoch 约束结构改写，定稿块/已闭合工具不得改写。无需把完整快照重传或重新对整份历史生成摘要。按一致的投影身份校验锚和 replay，并验证每个工具调用的一一对应及终态。
- **当前写入 CAS 与原子成功。** 将领取时最新 `expectedHeadMessageId/expectedRevision` 和实际值比较，不能拿冻结时 revision 当提交 CAS。满足才以最新 head 为前驱追加产物，原子设置 `head=root=S`、递增 `revision/history_epoch`，并清空只代表旧上下文的上次 token 用量。**自动提交**保留 `runNoticeText`、`modelRequestError`、`retryCount`、`nextRetryAt`，不触发普通 Run 完成事件；**显式手动成功**按原规则清理这四项。手动摘要事务是 `compaction_completed` 意图的唯一首次写入点；通用终态入口不能凭空创建该成功意图，但既有意图仍可按原规则幂等重放并正常收敛，完成事件也只在收敛时发布。

例如冻结在 `epoch=6, revision=42, head=C`。正常追加到 `epoch=6, revision=51, head=D`，仍用 `epoch=6` 验候选，但用 `revision=51, head=D` 验这次写入。如果曾从 `D` 回退，哪怕旧 `C` 仍在链上，`epoch=7` 也会使候选失效。

表中模型路径重读均遵守[共用重读规则](02-flow-and-business-rules.md#唯一自动写入口模型尝试准备d-point)。

| 内部提交结果／Worker 观察 | 后续处理 |
| --- | --- |
| 已写入或严格确认已写入 | 消费槽。模型路径重读 `PromptContext` 并按共用重读规则处理，不能复用提交前的完整请求。 |
| 投影身份不一致，明确未写（如 `projection_identity_mismatch`） | 本次新写入在校验锚前被拒绝，与锚失效及 CAS 冲突区分。没有先前不明写入时，有效候选可回 `ready`，本次不循环抢写；自动路径重读上下文并按共用重读规则处理，不更换 profile；手动走既有未执行反馈。该结果不证明任何先前不明写入已经关门。 |
| 其他权威响应证明本次未写入 | 单纯追加导致本次 CAS 落空且冻结历史仍有效：恢复 `ready`，本次不循环抢写，留给下个安全点；模型路径重读并按共用重读规则处理。epoch/root/锚失效：释放槽。失权遵循现有 Stop/终态控制，不发模型。 |
| 超时、连接断开或响应无效，可能已到达 | 持有 `submitting`；仅固定载荷精确重放加有界产物确认，不换 ID、提交者或坐标。一次 `not_committed` 仅是观测；若先前已有不明请求，不能把可恢复的失败响应当成旧写入不再可能的证明。 |
| 有界重放／确认后仍未知 | 固定载荷留在 `submitting` 槽，复用 `commit_outcome_uncertain` 控制退出：不发下一个模型请求、不按生成失败或普通冲突处理、不自行写新终态。之后只在合法模型安全点或显式手动 Worker 入口确认旧请求，不再重放。 |

### 未定提交的后续确认

- [内部确认契约 `AgentApiConfirmCompactionCommitRequestSchema`](../../../packages/shared/src/internal-contracts/agent-api-message.ts) 仍用原 `workspace/session/提交 Run/摘要 ID`。同一 SQLite **读快照**先查匹配已完成产物（手动仍校验已有成功意图／终态码），有则 `committed`；没有产物且同一归属 Run 的持久阶段是 `terminal_intent_persisted` 或 `terminal`，才返回 `closed_without_artifact`。这两种阶段不可恢复为该 Run 的工作阶段，旧写入 fence 已永久关闭。其它情况只返回原 `not_committed`（目前未见，未证关门）；同 ID 的身份不匹配也不能伪装成已提交或确定无产物。一次空读、进程退出、运行退休或换了活动 Run **单独**都不能证明旧请求写不了。
- 后续合法模型安全点与显式手动 Worker 入口共用同一 helper，只对旧 `submitting` 做一次有界只读确认。它只用原提交身份读取，只在结果仍对应同一个槽时更新槽，不拿新 Run 的身份重发。`committed` 消费槽；`closed_without_artifact` 释放槽，旧载荷即使迟到也不能再写。
- 确认已写或已关闭无产物后，模型路径重读当前上下文（有旧产物且未再变更时用其 root），按[共用重读规则](02-flow-and-business-rules.md#唯一自动写入口模型尝试准备d-point)处理。手动路径从当前历史进入空槽的正常流程，按原 planner／no-op 决定是否生成，不把旧产物算作本次手动成功。若暂时 `not_committed` 或 RPC 结果未知，两者都保留原槽：模型路径按既有不确定控制路径退出，不发包；手动路径明确本次未执行，不开始生成或提交。
- 必要时由现有 Stop 或启动恢复收敛旧 Run。API 可读且 Stop 已权威收敛时，下次模型安全点或直接重试 `/compact` 都能在同一读快照证明有产物或已关闭无产物，无需先发聊天。没有合法模型安全点或显式手动 Worker 入口就不主动查；不增加 Idle 确认、定时确认、持久待办或跨实例协调。

实现参考：[store 的 `commitRunCompaction`、`confirmCompactionCommit`](../../../apps/api/src/modules/agent/agent-message.store.ts)、[Stop 屏障](../../../apps/api/src/modules/agent/runtime-control/runtime-control.store.ts#L74)、[Worker 的 `confirmPendingCompaction`](../../../apps/agent-worker/src/runtime/runner.ts)。不增加跨 Worker 锁、持久任务或一般提交协调框架。

## 模型重试与既有交互输入（`D-RETRY`）

**冻结的是同一步已经使用的 User/receipt 集，不是上一次出站消息数组。** 注入是一笔追加 User 和 receipt 的事务，`injected` 表示已经入库，不是 Provider 确认消费。失败重试可能重复把该 User 发给 Provider，但不会再次注入历史或消费排队项。

- 流失败仅在原重试预算允许时重试。按现有顺序收口流及 flush，捕获内存中尚未落库的 Part，等相关写入结束；失败尝试留下 superseded 证据但不在有效链。退避到点后，用既有 `discardStreamingAssistant` 原子撤下当前失败节点并清 active 指针；如有绑定，同事务使旧绑定退出可用状态，不改 receipt。`replaceStreamingAssistant` 会立即占据新 streaming head，不能在采用此路径后再插摘要。复用现有 Timeline reset 处理旧 head 不可见或 root 变化，不能伪造跨摘要的 `replaces` 边。
- 确认撤下后，先重读 `PromptContext` 并检查 `pendingTools`；工具边界闭合才走统一摘要检查，若该检查需要刷新上下文，重读后再检查 `pendingTools`。任一次发现待处理工具都走现有控制退出（`FencedWriteIgnoredError`），不发模型请求，也不重新取队列。用最后读到的上下文解析 Provider 回放、工具定义、媒体和请求参数；静态部分继续用当前 Run 已有缓存，失败尝试的临时 Parts/replay 一概不注入。模型成功完成才创建 ToolExecution，失败流的半个 ToolCall 不执行。
- **新 `begin`、不是新的队列取件。** 首轮与重试共用 `evaluateInteractiveModelContext`，由已知有效的 `PromptContext` 做 adapter/物化/hash；重试不调用 `prepare` / `inject`。从新 PromptContext 的权威交互策略读取 receipts，与同一步初次已注入的集合相符；按新动态消息与工具、附件重算 `snapshotHash/inputRevision`，用既有 `bindInteractiveAssistant` 在新 `begin` 原子校验当前作用域/receipt/版本。不可拿旧 `retry_same_input` hash 贴新视图，不把新 queued 用户消息加入此次重试，不因绑定重算改变 FIFO。重读校验不符走原控制错误路径，不继续发包。
- **同一步重试 `begin` 不清前台错误。** 现有 [`appendStreamingAssistant`](../../../apps/api/src/modules/agent/agent-message.store.ts) 的新建路径默认立即清 notice、重试次数/时间，并由 `writeRunState` 连带清模型错误。内部 `begin` 的 `retry` 字段携带预期 head 和 revision；同一步重试新建流式头及绑定时不更新这四个字段。首次 `begin` 和精确重放行为保持。重试在首个有效输出成功 flush（可见文本、非空 reasoning 或工具调用）或成功完成时，复用 [`clearRetryNoticeAfterSuccess`](../../../apps/agent-worker/src/runtime/runner.ts) 的既有清理节奏；空事件、新建流式头、摘要提交都不是清理信号。这与槽状态和本次有无摘要提交无关，最终模型失败仍按原规则展示失败。

依据：[Runner 的重试撤流与边界检查](../../../apps/agent-worker/src/runtime/runner.ts#L3453-L3474)、[store 的 `discardStreamingAssistant`](../../../apps/api/src/modules/agent/agent-message.store.ts#L843)、[输入作用域和绑定的 `readEffectiveInputPolicy`、`bindInteractiveAssistant`](../../../apps/api/src/modules/agent/message-queue/interactive-input-binding.store.ts)。

## 读侧与 Fork（`D-READ`）

- 写入后 `… → P → B → D → S → N`，`retainedFromMessageId` 从 `B` 第一条开始，`S.previousMessageId` 落在最新 `D`（无新增时为 `B` 末尾）。[`ModelContextResolver` 的逻辑投影](../../../apps/api/src/modules/agent/read-side/model-context-resolver.ts)直接得到 `S → B → D → N`；旧摘要仍在数据库但过滤，不把它们重播成第二条系统摘要。`S` 只是 `messages` 中的 system 消息，不替换 Run 的独立 `request.system`。Assistant 工具调用与紧跟的投影 ToolResult 仍按同一块、不按 Part 切割。
- Timeline 与 Revert 保留物理语义；root 变化复用已有 delta reset。Archive 保留以 `root.previousMessageId` 为起点的规则（本就与保留原文重叠），无归档迁移或新增分类。飞书 `/l`、`/t` 的 query 层只把**当前有效原文尾部**补到活跃历史查询里，按当前分支物理新旧定位最新结果；不要从全库/旧摘要之前取结果。尽量复用与模型保留区间相同的锚与祖先逻辑，保留查询现有的对象选择规则和返回契约。运行完成文本仍按 Run ID 查，不从摘要获取。见 [窄读与 `getRunFinalText`](../../../apps/api/src/modules/agent/read-side/sqlite-message-query.ts)。
- 公开历史 Fork 从所选 User/Assistant 往回定位当时的 root。`D` 不继承其后写入的 `S`，`S` 之后的合法目标继承 `S`；已存在的子分支不受影响。显式稳定 Fork 路径已有摘要边界支持，不改。
- 隐式 Subtask Fork 取发起 Assistant 的直接前驱（[边界来源 `resolveSubtaskForkBoundaryMessageId`](../../../apps/api/src/modules/agent/agent.composition.ts)、[内部调用 `internal-resolved`](../../../apps/api/src/modules/agent/session/session-interaction-application.ts)）。仅受信内部 `internal-resolved` 路径，前驱为有效 `completed` 摘要时允许目标类型，并**显式设子会话 head/root 都是它**；从目标前一条寻找 root 的通用历史逻辑不可用于此特例。复用现有摘要形态、分支祖先、保留锚与工具闭合校验；校验失败拒绝，不转去更老的消息。公开与定时历史入口仍不接受摘要作为用户选点；禁止改共享 `previousMessageId`、复制 Part 或执行。见 [历史选点 `forkHistoricalMessageSession`](../../../apps/api/src/modules/agent/agent-message.store.ts)、[稳定 Fork 校验 `resolveStableForkBoundary`](../../../apps/api/src/modules/agent/read-side/model-context-resolver.ts)。

## 手动结果与客户端反馈

- 保留 [`/compact` 响应 `AgentCompactSessionResponseSchema`](../../../packages/shared/src/contracts/agent-message.ts#L368) 和 dedup 语义；真正的 Worker 入口对槽作判定。仅本次手动 Run 确实写入才用 `compaction_completed`；正常 no-op 保持原有 `compaction_not_needed`、`compaction_no_progress` 等码。忙、旧提交仍未定或设置不相容，使用明确的非提交终态（手动失败码 `compaction_background_in_progress`／`compaction_background_incompatible`，`detail=null`），Web 走已有 Run 结果展示和本地化。不要伪造 `scheduled: false`、不返回虚假 `runId`，也不改 API 的并发占用行为。
- 飞书按**本次手动 Run 的终态 `code`**反馈，不再只看 `completed` 事件。插件通过[受内部 token 保护的窄路由](../../../apps/api/src/modules/agent/routes/agent-peripheral.routes.ts)复用 [`getRunStatus`](../../../apps/api/src/modules/agent/agent.composition.ts) 查询： `GET /api/internal/agent/sessions/:sessionId/runs/:runId?workspaceId=…`，复用既有 run-status schema 和 workspace/session/run 匹配，不让插件借内部 token 请求需要 Web cookie 的公开路由。普通对话完成通知继续按 Run 读最终 Assistant、不受影响。手动结果处理见 [飞书的 `createManualCompactionFeedback`](../../../plugins/feishu/src/manual-compaction-feedback.ts)。
- 只为手动反馈使用此读取：pending 登记后首查一次，覆盖 Run 在登记前已结束；已登记手动 Run 的终态 SSE（含失败／取消）也触发同一结果处理。**按 Run 合并的是进程内并发发送，不丢已收到的终态触发。** 若 SSE 在首查在途时到达，先记下该 Run 已有终态触发，再合并处理。首查若返回 `running`，消费此触发补读一次；若无该触发则不补读，等现有 SSE。首查若已返回终态，用该次结果收敛，不因同一事件再查或再回。首查之后到达的事件照常触发查询；同一终态的重复事件不追加补读。沿用已有发送去重，成功投递后删除 pending；未确认终态不回报成功。
- 不增加轮询、新事件、ACK 或持久推送，也不改变现有 SSE 漏事件或进程崩溃时的投递语义。
