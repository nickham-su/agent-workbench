# 测试、验收与代码审查

## 验收方法

优先在现有 Worker 测试注入可暂停的摘要 Provider、主模型流、假的退避计时和受控 API 回执；在 API 用真实 SQLite fixture 检查行、事务和模型投影。用可控事件证明先后顺序，不依赖真实 Provider、固定睡眠长短或线上故障。关键样例应捕获**真正传给模型适配器/SDK 的参数**和模型/工具请求次数，不能只断言 Worker 调用了读取接口。

以下表格列出验收判据和代表性回归入口，执行结果见[本轮验证](#本轮验证)。`D-*` 和 `P-*` 分别见[业务决定](01-requirements-and-product.md#决策与用户行为)与[任务导航](04-implementation-plan.md#依赖与验收导航)。

## 功能与竞态

| 验收 | 场景与可判定结果 | 实现后的测试入口 |
| --- | --- | --- |
| `A-FAST`（`D-TRIGGER`／`P-BACKGROUND`） | 模拟 80% 阈值的带工具成功响应；卡住其中一个 ToolExecution 时不能取到冻结输入，闭合后取快照再放行。卡住摘要和第一次退避，主模型至少再发两次、夹一批工具；断言快照只取一次且不含之后追加的数据，生成重试仍用相同冻结块、`oneShotSystem` 和按 `uiLocale` 物化的任务提示。后台不覆写前台状态；生成到期或重试耗尽，前台照常。低用量、无 usage 或纯最终文本不误启动。 | [工具闭合后冻结](../../../apps/agent-worker/src/runtime/runner.background-compaction.test.ts#L141)、[退避期间前台继续与摘要耗尽](../../../apps/agent-worker/src/runtime/runner.background-compaction.test.ts#L770-L850) |
| `A-CARRY`（`D-SLOT`、`D-POINT`／`P-BACKGROUND`） | 摘要在旧 Run 正常完成、失败或 Stop 后才返回；Run 已释放执行位，空闲期间无摘要消息、无完成事件与模型请求。Stop pending/unknown 拒绝写；有效候选不因 Stop 屏障解除或下一 Run 变化丢弃，下一正常 Run 写 User 后可接手。候选在新 Run 的流内才就绪时，新 Run 不等、不抢占，等后续合法首请求/续轮/重试才消费。持续触发、跨 Run 均只生成一次。 | [跨 Run、源 Run 失败及 Stop](../../../apps/agent-worker/src/runtime/runner.background-compaction.test.ts#L141-L237) |
| `A-BOUNDS`（`D-SLOT`／`P-BACKGROUND`） | 生成额度满时其他会话正常发对话，自动压缩不另存等待快照；放行或取消释放额度。后台超时（含主配置为 0 的兜底）、工作进程关停、旧 Promise 迟到不写入或污染新槽；ready 不持有凭证/完整源。进程重启丢弃待办属于验收预期，不测试恢复它。 | [后台独立额度与关停](../../../apps/agent-worker/src/runtime/runner.background-compaction.test.ts#L273)、[截止与迟到结果](../../../apps/agent-worker/src/runtime/runner.background-compaction.test.ts#L542) |
| `A-POINT`（`D-POINT`／`P-ATTEMPT`） | 分别在 streaming Head 已建立但还没首字、流式输出中、工具批次中、已进入恢复认领时令摘要就绪。期间均没有 compaction 写；收口后有下一轮才提交。步骤或 Run 已结束不为了摘要增加调用。普通空槽或 `generating` 时不等待、不发生写 RPC 或提交确认 RPC；已发写入未决的 `submitting` 另按 `A-COMMIT`。 | [流式未收口时不提交](../../../apps/agent-worker/src/runtime/runner.background-compaction.test.ts#L590)、[工具与恢复边界](../../../apps/agent-worker/src/runtime/runner.background-compaction.test.ts#L658-L698) |
| `A-QUEUE`（`D-POINT`、`D-RETRY`／`P-ATTEMPT`） | 已绑定首/工具续轮进入 `prepare→inject→begin` 后才就绪，本次首次尝试不改 head。`continue` 已记录时让最后一条 queued 消息撤销，`prepare` 仍返回 `finish`，摘要未写、模型不多发。另测仍有队列项时按原 FIFO 注入一次；下一合法点可提交。 | [就绪不打断绑定](../../../apps/agent-worker/src/runtime/runner.background-compaction.test.ts#L433)、[撤回不多发](../../../apps/agent-worker/src/runtime/runner.background-compaction.test.ts#L499)、[SQLite FIFO 与注入重放](../../../apps/api/src/modules/agent/message-queue/interactive-input.test.ts#L125)、[撤回后 `finish`](../../../apps/api/src/modules/agent/message-queue/interactive-input.test.ts#L137) |
| `A-RETRY`（`D-RETRY`／`P-ATTEMPT`） | 控制后续 ToolResult 使模型拒绝大请求；模拟无可识别码及之前触发交互短路的同类码。失败有内存未 flush Part／已有持久化 Part／无输出都适用；假退避期间令摘要就绪，下一实际发包包含新摘要、完整 `B/D`、正确适配器回放/附件/工具，不含失败尝试的 Parts/replay；既有 User/receipt 只入库一次，退避中新排队输入仍 queued，新 binding 版本和 hash 取新快照，一次完成只执行本次成功工具。验证下述重试状态保留；另测未就绪仍发重试、0 次预算或耗尽不增加尝试，Stop、附件／本地校验、提交结果不明都不进入模型退避。 | [真实出站与退避状态](../../../apps/agent-worker/src/runtime/runner.background-compaction.test.ts#L286)、[SQLite `discard`／`begin` 与退避字段](../../../apps/api/src/modules/agent/integration/agent-frozen-compaction.integration.test.ts#L138)、[输入绑定及不消费后续排队项](../../../apps/agent-worker/src/runtime/runner.interactive-input.test.ts) |
| `A-EPOCH`（`D-HISTORY`／`P-HISTORY`） | v28 打开升级保留全部相关记录且为 0，新建和 Fork 默认 0；普通追加、启动/收敛 Run、Stop、撤下失败流不递增。Revert 即使只撤掉 cutoff 后的新增，旧候选仍不得写，必须以 epoch 区分；写摘要或真正改定稿结构与 epoch 同事务。用合法坐标的新 Run 不因旧 Run 的终态类型丢候选。 | [v28→v29 迁移保数据](../../../apps/api/src/infra/db/schema-v28-migration.test.ts)、[双连接读快照](../../../apps/api/src/modules/agent/read-side/model-context-resolver.test.ts#L415)、[结构变更与代次](../../../apps/api/src/modules/agent/agent-message.store.test.ts) |
| `A-ORDER`（`D-HISTORY`、`D-READ`／`P-HISTORY`、`P-READ`） | 截至 cutoff 之外有跨 Run User／Assistant／多工具结果 `D`，另加提交后消息 `N`；比对物理与投影精确 IDs 和角色序列 `S → B → D → N`，旧摘要不过来，工具调用/result 一一对应。冻结候选拒绝空锚、失效 cutoff、兼容模型中不可回放的 anchor；新写拒绝未闭合工具；失败无半条 Message/Part/索引或指针变化。另验证下述出站投影身份。 | [跨 Run 工具块与逻辑投影](../../../apps/api/src/modules/agent/read-side/model-context-resolver.test.ts)、[API 明确拒绝投影身份不一致](../../../apps/api/src/modules/agent/integration/agent-frozen-compaction.integration.test.ts#L12)、[SDK 出站身份与 replay](../../../apps/agent-worker/src/runtime/runner.background-compaction.test.ts#L367) |
| `A-COMMIT`（`D-HISTORY`、`D-POINT`、`D-MANUAL`／`P-HISTORY`、`P-ATTEMPT`、`P-MANUAL`） | 正常追加使当前 CAS 失配，权威确认未写且候选仍有效时保留到下一个点；Stop 先达时不获写权。同一摘要、Part ID、提交者和载荷精确重放，已写产物只一份。`not_committed`、确认耗尽、退出或换 Run 不当作未写；后续模型安全点与直接重试 `/compact` 的断言见下。自动提交不清前台重试/错误，不发送普通完成事件；手动提交与成功意图一起存在或一起不在。 | [真实 API 提交、重放与持久确认](../../../apps/api/src/modules/agent/integration/agent-frozen-compaction.integration.test.ts#L12)、[SQLite 新写闭合边界](../../../apps/api/src/modules/agent/agent-message.store.test.ts#L1741)、[手动入口确认旧载荷](../../../apps/agent-worker/src/runtime/runner.background-compaction.test.ts#L333)、[模型安全点确认旧载荷](../../../apps/agent-worker/src/runtime/runner.background-compaction.test.ts#L524) |
| `A-FORK`（`D-READ`／`P-READ`） | 摘要恰是调 Subtask 的 Assistant 的直接前驱，隐式 forks 到 `head=root=S`，继承完整保留尾、不含发起调用或其 pending 执行；非法/未闭合保留拒绝。公开和定时历史不可直接选 `S`，公开 Fork 到 `D` 或合法 `N` 分别保留目标时点 root；已有子分支不因追加摘要变化，无共享记录被复制或改写。 | [隐式 Fork 接受直接摘要前驱／拒绝未闭合工具](../../../apps/api/src/modules/agent/integration/agent-session-visibility.integration.test.ts#L89)、[公开历史 Fork](../../../apps/api/src/modules/agent/agent-historical-fork.test.ts) |
| `A-READ`（`D-READ`／`P-READ`） | `D` 中最新的 Assistant / todolist 已在 `S` 前但仍保留，飞书 `/l`、`/t` 查到；只有归档内容或另一条 Fork 分支有结果时查不到。按 Run ID 的最终回复推送原样，Timeline root reset 不丢行，下一轮触发 User 在 `S` 前时即使模型失败也不可回退。空闲期间原回退范围不因 ready 改变。 | [飞书 API 保留尾部与分支隔离](../../../apps/api/src/modules/agent/integration/agent-peripheral-status.integration.test.ts#L211)、[SQLite 窄读](../../../apps/api/src/modules/agent/read-side/sqlite-message-query.test.ts)、[Web Timeline 回退](../../../apps/web/src/features/workspace/tools/agent/agentMessageTimeline.test.ts#L180) |
| `A-MANUAL`（`D-MANUAL`、`D-SLOT`／`P-MANUAL`） | 空槽按显式手动路径；compatible ready 零新增 Provider 摘要调用且出现一条实际摘要；generating 和不相容（模型、语言或锚）不等、不占第二槽，对原自动候选无干扰。HTTP 保持 `runId/scheduled`/去重。Web/飞书只在 `compaction_completed` 有真实成功提示，忙、失败和正常 no-op 都明确无新摘要；旧提交未定时直接重试 `/compact` 见 `A-COMMIT`；飞书首查／终态 SSE 交错见下，普通回复通知不变。 | [Worker 共槽与候选相容性](../../../apps/agent-worker/src/runtime/runner.background-compaction.test.ts#L255)、[通用终态不可冒报压缩成功](../../../apps/api/src/modules/agent/integration/agent-frozen-compaction.integration.test.ts#L105)、[飞书首查与终态 SSE](../../../plugins/feishu/tests/manual-compaction-feedback.test.ts)、[普通通知不被阻塞](../../../plugins/feishu/tests/manual-compaction-gateway.test.ts#L162)、[Web 终态展示](../../../apps/web/src/features/workspace/tools/agent/agentRunTerminalPresentation.test.ts) |

### 重点交错的断言

**`A-COMMIT`：未定提交、Stop 收敛与后续入口。**

- 用门闩延迟旧提交，把首个确认固定为 `not_committed`，再用受控回执耗尽该轮的确认预算。断言原固定载荷仍占槽、不换 ID 或提交者、不展示确定失败/成功，不继续用旧上下文发包；Worker 退出或提出退休也不证明未写。同槽不发第二个摘要请求。
- **先写成功，回执仍丢失**：先放行旧写成功，再走 Stop 的权威收敛和新 Run。新 Run 安全点只确认 `committed` 而不再提交，消费槽，下一实际请求重读并使用已写入的 root；旧载荷重放不能再次写入。
- **先关闭写入权，未写成功**：旧请求仍未落库，先让 Stop 权威收敛，再让新 Run 到安全点；同一确认读返回 `closed_without_artifact`，释放原槽、按当前历史发包，重放或放行旧载荷都不能写入；后续合格阈值能启动新的摘要生成。若这次确认 RPC 暂时不通，不猜测落库也不等待无穷，下一合法点能按恢复后的持久结果消费或释放。
- **Stop 收敛后只重试 `/compact`**：保留同一 Worker 的旧 `submitting` 槽，Stop 后先断言 Idle 没有确认 RPC 或自动写，再直接调度显式手动 Run，不发聊天、不经过模型安全点。断言对旧身份只发一次只读确认，不重放旧载荷，也没有主模型发包或归为自动提交的写入。旧写已存在的分支返回 `committed`，消费槽并用当前历史进入 planner；选择正常 no-op 的历史，断言不发摘要模型、不新增产物、不报本次 `compaction_completed`。旧写未发生且已确认关门的分支返回 `closed_without_artifact`，释放槽；选择可压缩的历史使 planner 放行，断言只以本次手动 Run 生成并写入新摘要，且同事务写真实成功意图；放行迟到旧载荷不改变结果。
- **手动确认仍不明**：让确认回执超时，或在未证明关门的确认分支返回 `not_committed`。本次手动明确未执行，不跑空槽 planner、不发模型或写 RPC，原 `submitting` 与原载荷保留；之后仍能用原身份确认。
- **新写与成功码的边界**：无冻结候选的自动新写被拒绝；手动空槽可用旧同步载荷，但新写同样不得跨越 streaming／未闭合工具。已有产物仍可精确重放，不复验当前配置。无实际摘要时拒绝通用终态首次写入 `compaction_completed`；真实摘要和成功意图原子写入，随后可幂等重放及收敛。

**`A-RETRY`：前台错误何时消失。** 分别在空槽／未就绪与摘要已提交两条路径，用门闩卡住同一步的 retry `begin` 之后、首次有效输出成功 flush 之前，允许进入新请求但只给空事件。断言四个字段 `runNoticeText`、`modelRequestError`、`retryCount`、`nextRetryAt` 仍等于退避时的值，查询/UI 能看到；放行有效输出或使重试成功完成，再断言按现有节奏清理。首次非重试 `begin` 保持原规则；耗尽后的最终失败仍可见。

**`A-ORDER`：明确拒绝投影身份不一致，且真实发包不换身份。**

- **不能靠锚拒绝。** 用在两种投影下都可见、合法的普通 User 消息作为同一保留锚，其他提交条件均满足。Worker 固定已解析 profile 并通过 planner 相容性检查后，在 API 校验前保持 Provider ID 和内部模型 ID 不变，独立改变 API 的规范化实际 Provider model ID 或 adapter，每次只变一项。两组都断言内部返回可区分的明确未写结果（如 `projection_identity_mismatch`，不是锚无效、CAS 冲突或泛化 `ignored`），无新摘要、Part 或索引，head/root/revision/epoch 不变。用各自身份匹配的正对照验证同一 User 锚在两侧都能提交，确实能区分漏掉身份匹配，而非锚检查刚好挡住写入。
- **真实出站反例。** 保留官方 OpenAI Responses 的 replay-only Assistant 作锚的场景，同样在 Worker 固定 profile 后改变 API 实际模型或 adapter。捕获提交载荷和实际出站：拒写后 Worker 不换 model/adapter，保留原 profile 本可使用的 replay，不发送另一投影视图的新摘要；身份一致的正对照实际发出 `S`、锚 replay 和原文。内部身份不含 base URL、凭证或 options。用可控 API 解析时序，不访问真实外部 Provider。

**`A-MANUAL`：飞书登记后的首查不能吞掉终态 SSE。**

- 用门闩让 pending 登记后的首次状态请求在服务端已读到 `running`，但暂不返回该回执。使同一 Run 持久化终态并送达终态 SSE，确认插件在首查在途时已收到事件，再放回之前的 `running` 回执。断言由已收到的事件触发恰好一次补读，按终态码恰好发一条结果反馈，不计调度受理提示。分别用本次手动已写（`compaction_completed`，反馈“压缩完成”）和本次手动未执行（无本次写入，不报成功）两种终态；不靠第二条 SSE 或定时查询解卡。
- 对照首查已经读到终态、回执未到时 SSE 到达：只用首查结果，发送去重、不补读。另覆盖终态发生在 pending 登记之前，首查即可收敛；首查返回 `running` 且未收到终态事件时，不补读、不报成功。

## 本轮验证

独立全面审查的功能与维护性均通过。在项目内隔离 `HOME`、临时目录并将可用 CPU 限为 4 核后，从仓库根执行 `npm run typecheck` 和 `npm test`，均退出 0。

| API | Worker | Web | Shared | 飞书 | CLI | 合计 |
| --- | --- | --- | --- | --- | --- | --- |
| 2605（含真实 Worker 集成 36 项） | 1432 | 1340 | 154 | 23 | 421 | **5975（零失败、零跳过）** |

验收由 Worker 实际 SDK 请求体、API／SQLite 事务和真实 Worker 集成等分层用例共同覆盖，不把分层用例算作一条完整的 Worker → SQLite → Provider 端到端测试。未访问真实生产 Provider，未做上线验证，也未执行根 `npm run build`。

## 运行命令

从仓库根 `agent-workbench/`，已安装依赖。以下命令用于定位定向回归；定向测试不替代全量门禁。

```bash
npm run build -w packages/shared
npm exec --workspace=apps/api -- tsx --test \
  src/modules/agent/agent-message.store.test.ts \
  src/modules/agent/read-side/model-context-resolver.test.ts \
  src/modules/agent/read-side/sqlite-message-query.test.ts \
  src/modules/agent/message-queue/interactive-input.test.ts \
  src/modules/agent/agent-stable-source-fork.test.ts

env -u AWB_TOOL_ERROR_STORE_ENABLED npm exec --workspace=apps/agent-worker -- tsx --test --test-concurrency=1 \
  src/runtime/compaction/executor.test.ts \
  src/runtime/runner.background-compaction.test.ts \
  src/runtime/runner.streaming-flush.test.ts \
  src/runtime/runner.interactive-input.test.ts
```

全仓门禁（也可按需单独运行各 workspace 的测试）：

```bash
npm run typecheck
npm test
```

这些脚本见 [root](../../../package.json)、[API](../../../apps/api/package.json)、[Worker](../../../apps/agent-worker/package.json)、[Web](../../../apps/web/package.json)、[shared](../../../packages/shared/package.json) 和 [飞书](../../../plugins/feishu/package.json)。API 的 `test:all` 包含单测、路由集成和 Worker 集成；Web 脚本包含组件门禁。环境缺浏览器或 native SQLite 依赖时记录未运行的层级，不能把跳过当通过。根 `npm test` 会先构建 shared/CLI，再执行各 workspace 测试。

## 审查清单

- **事务与图。** 对照数据库证明区分冻结 epoch 与当下 revision；Stop/终态 fence、cutoff 祖先、非空 B 和工具完整性有实质检查；没有修改共享 `previousMessageId` 或绕开现有 fork/授权。v28 迁移不重建或清库。检查锚校验身份和真实发包身份一致：来源 fingerprint 不能代替本次传入的非敏感投影身份；双方锚都合法时身份不一致仍有独立的明确未写结果。
- **快路径。** 有限冻结读保留 API 的 `oneShotSystem/uiLocale`、Worker 的任务提示职责；不等待生成/退避或复用后台 notice。普通 `generating` 没有提交确认；仅 `ready` 短提交或 `submitting` 合法点有界确认。手动自动共槽，无 Idle 写、Idle 确认或新轮询。
- **模型请求。** 安全点不跨界，原队列 `continue`/撤销/FIFO 决定不变；请求实际消息、回放、附件和 Tools 重新构建，receipt 所有权不变。重试 `begin` 无论有无摘要都保留前台错误，成功输出/完成才按原节奏清理；次数没增加、控制异常不参与模型重试。
- **写入确定性。** 已完成产物、明确未写和未知三态有独立证据。旧 `submitting` 固定身份跨 Run，只查同一快照的产物／原 Run 持久关闭状态，不以退休或一次阴性当作关闭，不换身份重投。模型安全点和显式手动入口共用一次有界只读确认，旧产物不能变成本次手动成功；手动成功意图、前台错误和普通完成事件互不串扰。
- **端侧。** UI 按既有物理回退规则和 delta reset；飞书保留原文查询不泄露已摘要的范围，手动结果以本次 Run 的终态码为准。并发发送去重不得吞掉首查在途时的终态 SSE；只在首查仍 `running` 时按已收到的触发补读，不承诺修复 SSE 漏事件或崩溃。开发提交应附 fixture/命令结果，明确没做真实 Provider 故障、跨进程恢复或负载承诺。
