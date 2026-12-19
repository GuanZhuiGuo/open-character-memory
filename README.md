# Open Character Memory

**角色-用户双向记忆模块 | Role-User Memory Runtime**

[中文](README.md) | [English](README.en.md) | [Apache-2.0](LICENSE)

Open Character Memory 是一个面向角色陪聊、AI 教育等多轮场景的开源记忆 Agent 参考实现和可视化工作台。它不只“记得用户”，也会管理角色说过的话、双方共同经历、事件更正、关系状态与剧情分支。系统将管理员定义的结构化字段、用户明确偏好、事件图谱、当前有效状态和混合召回分层管理。

当前 `0.10.1` 采用 **Pi Agent Core ReAct runtime + 持久 Plan-Execute Deep Agent + 多粒度/纠正式/Agentic 记忆召回 + SQLite 双时态主账本 + Neo4j 可重建事实图与语义关联图投影 + 受控 Skill/MCP 能力网关**。SQLite 仍是当前单机版本的唯一事实源；Neo4j 由可重放 outbox 同步，故障时召回自动回退 SQLite，不参与裁决哪个版本有效。

`0.10.1` 同时保留两种协作路径：当前 Turn 内的 **有界并行 Subagent** 用于短小独立任务；跨请求的 **持久 Deep Agent** 将模型提出的 DAG 交给服务端校验和独立 Worker，支持检查点、租约恢复、人工审批、受限重规划和不可幂等写入对账。文件、文档和命令继续只在 OpenSandbox 中运行。

![Open Character Memory v0.9.0 总体架构](docs/assets/overall-architecture-v0.9.0.png)

[打开可交互架构图](docs/memory-lifecycle-v0.9.architecture.html)

## 项目特点

- **双向记忆**：分开用户事实、角色固定属性和按用户-角色隔离的“我们的故事”。
- **证据化语义声明**：独立存储事实、偏好、当前/计划状态与角色原话；`explicit / assistant_utterance / accepted / inferred` 有不同的证据门槛与回答权限。
- **有效状态优先**：使用 `create / enrich / update / supersede / retract` 操作和双时态区间区分补充、现实变化、旧认知纠正、撤回与历史回放。
- **多粒度与 Agentic 召回**：同一规范事件生成六类可重建检索视图；动态 Router、语义关联图和有界 PPR 发现候选，回复前 Corrective Planner 与生成中只读记忆工具继续补齐证据。
- **可配置记忆契约**：管理员可定义结构化字段、抽取节奏、提示词、召回策略和基于状态的剧情/道具触发。
- **受控 Agent 能力**：已解锁的 Skill/MCP 才会当轮暴露，工具结果回传 Pi 后再由主模型续答，并保留确认、白名单和执行回执。
- **沙箱与并行协作**：明确文件/命令任务可进入 OpenSandbox；主模型可将独立任务派发给上下文隔离、工具受限的并行 Subagent，再综合结果。
- **持久 Deep Agent**：复杂任务以 Run/Node/Edge DAG 落库，独立 Worker 跨请求执行；检查点、审批、重规划、取消、租约恢复和副作用回执都可在 Trace 审计。
- **可观测与可评测**：Trace 展示完整 Prompt、记忆注入、召回证据、模型/工具循环与轮后写入，仓库附带离线回归评测。
- **Headless 记忆契约**：新增 `observe / recall / expand / mutate / forget` 原子 API、持久化抽取队列、TypeScript SDK、Pi/通用适配器和只读 MCP Server，现有 Studio 功能保持兼容。

## 工作台导航

- 在「角色对话」中点角色名切换角色。用「最近对话」搜索标题或最近一条消息，用「新建对话」打开输入区。右上角的更多选项提供对话 Trace、版本说明和有权限的模型检查入口。
- 在「记忆查询」中点击用户名与角色名，查看记忆范围和处理状态。按分类筛选或直接搜索字段、键名和当前值，展开一行查看来源、类型及版本。在「记忆设置」中展开字段查看作用域、更新策略和抽取说明。
- 桌面可收起侧栏。手机底部「更多」可切换管理端与用户端，管理操作仍由服务端核验权限。

## 记忆整理与纠错

- **活动记忆巩固**。上次处理后有新的完整对话时，后台按空闲、累计轮次和最长等待时间安排整理，生成带原文引用的跨会话主题、未完成事项和修复建议。自动整理默认空闲 15 分钟、累计 24 轮或最长等待 24 小时，并有 1 小时冷却期。手动整理仍校验新活动、对话占用、来源和每日额度。每批固定来源范围，任务通过租约、来源指纹和提交水位防止重复处理及旧结果覆盖。
- **修复建议**。实体合并、拆分在“回忆整理”中展示原文、原因和影响，确认后复用双时态纠错事务与幂等回执。事实冲突供人工核对，用户可在对话中明确更正。主题材料由 `memory_search` 按需检索，来源变化后失效。
- **周期回顾**。在“我们的故事”或“记忆查询 → 回忆整理”中按周、月和主题整理当前有效事件。回顾绑定事件版本、声明证据和原文指纹，来源变化后标记待重算。生成失败保留旧正文并显示失败状态。
- **实体纠错**。在图谱实体详情中合并重复对象，或将选定事件、关系、声明拆分给带区分名称的新对象。操作通过四级作用域、幂等和事务校验，保存纠正版本与审计，历史认知可回放。六视图更新文本并复用事件向量，声明向量按纠正内容重算。失败投影由 Web 进程每 30 秒扫描重试。
- **处理状态**。记忆查询展示会话消息与接入原文数量、待抽取消息、队列失败、可检索事件及图谱待同步项。模型配置状态与连接验证分开，索引失败数在缺少持久化记录时返回 `null`。
- **个人操作权限**。登录用户可整理和纠正自己的记忆。跨用户请求由服务端拒绝，管理员可以在所选用户范围内操作。

Studio API 提供 `GET /api/memory/readiness`、`GET/POST /api/memory/reviews`、`GET /api/memory/reviews/:id`、`GET /api/memory/entities/:id/repair`、`POST /api/memory/entities/merge`、`POST /api/memory/entities/split` 和只读 `GET /api/conversations/:id/context`。各入口使用 `user_id + agent_id + story_id + branch_id`，实体纠错要求 `reason` 与 `idempotencyKey`。

活动整理使用只读 `GET /api/memory/maintenance`、`POST /api/memory/maintenance/run` 和 `POST /api/memory/maintenance/proposals/:id/decision`。决策取 `apply` 或 `dismiss`，其中 `apply` 用于实体合并与拆分。服务端固定候选的幂等标识并记录操作人。后台维护仅处理派生内容，规范事实的修改经现有授权入口提交。

机制参考 Anthropic 的 [The components of agent memory](https://www.anthropic.com/research/components-of-agent-memory)，实现沿用本项目 SQLite 事实源、作用域隔离、原文证据及双时态纠错。

统一平台部署通过 `configureMemoryMaintenanceRuntime({ capture, canRun, run })` 绑定宿主授权。启用 `PLATFORM_ENABLED` 时，宿主提供 `lib/platform.js` 中的 `capturePlatformJob`、只读 `hasPlatformJob` 和 `withPlatformJob`。后台授权与实际会话范围一起保存，缺授权时等待新的已登录对话。

平台陪聊的原话节选可追溯至事件、独立声明或整理事项。服务在同一用户与角色空间内复查证据归属、撤回状态和记录时间。级联按当前问题选择待跟进事项，双工建连只考虑本人明确希望接续的事项。字段与兼容边界见[陪聊角色记忆](docs/platform-companion-memory.md)。

## Headless Memory Runtime

新接入方使用 [`openapi/memory-v1.yaml`](openapi/memory-v1.yaml) 和 [`packages/sdk`](packages/sdk)；现有角色聊天、剧情、Trace 和每 X 轮抽取仍使用原 API，不需要迁移历史数据。

```js
import { MemoryClient } from '@open-character-memory/sdk';

const memory = new MemoryClient({ baseUrl, apiKey }).scope({
  tenantId: 'default', subjectId: userId, agentId, spaceId: storyId, branchId: 'main'
});
const pack = await memory.recall({ query: userText });
await memory.observe({
  idempotencyKey: turnId,
  messages: [{ role: 'user', content: userText }, { role: 'assistant', content: answer }]
});
```

完整边界、任务语义、MCP 启动方式和已知限制见 [`docs/headless-memory-runtime.md`](docs/headless-memory-runtime.md)。
六视图、动态 Router、语义关联图、PPR、证据保护过滤与上线顺序见 [`docs/multigranularity-memory-retrieval.md`](docs/multigranularity-memory-retrieval.md)。

## 方案对比

最新市场对比见 [`docs/market-memory-comparison-2026.md`](docs/market-memory-comparison-2026.md)。文档分别比较了 TencentDB Agent Memory、Mem0、Zep/Graphiti、Letta、LangGraph、Hindsight 等应用型记忆方案，以及 Codex、Claude Code、Cursor 的编码 Agent 记忆机制，并附带注明日期和口径的公开热度/市场信号。

## 已实现

- 用户、角色、故事和分支四级隔离。
- 管理员可配置固定字段：类型、作用域、默认值、约束、抽取策略、独立抽取说明、敏感级别和回复 Prompt 模板。
- 默认包含称呼、回复语言/风格/详细度、必须/避免项、亲密度、信任度、关系阶段、边界、兴趣、安全约束、知识点掌握度和错因模式。
- 显式称呼、风格和长期回复规则走同步快速通道，当轮生效；“必须 / 一定要 / 不要 / 别再”等要求经独立模型区分长期规则与剧情台词，通过边界校验后写入固定注入的 `response.must_rules / response.avoid_rules`。一般记忆按场景配置为每 X 个完整轮次批量抽取。
- 场景级“抽取配置”：明确展示短期记忆、每 X 轮长期记忆更新、结束点、同步屏障和抽取辅助上下文；事件图谱/结构字段与独立语义状态使用两条专用管线并行抽取，页面可分别预览真实 System + User Input。服务端另有原子事实覆盖与状态迁移校验：补齐模型偶发漏掉的明确标题/名称和“已经支付/购买”的金额事实，保留角色曾列举的方法、选项和推荐原话，并对位置变更的 current / planned 进行双向子句校正。同一物品的新当前位置进入规范槽位并替代旧值，计划目标独立保留；建议价格、预算和假设不会被写成已发生金额。所有结果必须绑定来源消息，不推断或改写模态；角色原话仍为 provisional，不冒充用户事实。
- 语义声明的服务端证据门不依赖模型自律：显式用户原文一条即可成立，隐式偏好至少需要两条用户证据，角色原话保持 provisional，承接后才跨周期升级 confirmed；子句级时态校验可同时纠正“当前误标为计划”和“计划误标为当前”，相对时间保留原文并绑定来源消息时间作为可比较锚点。询问当前值时，只附带相关性峰值附近的最新计划目标，不注入其他无关计划。
- 抽取配置主体与完整 Input 合同分别加载；合同预览异常时仍显示并允许管理事件、实体、关系和阈值配置。
- 记忆查询包含独立的“结构化记忆”和“事件列表”；事件列表可按故事时间或写入时间排序，并可选择查看已被更新/撤回的历史版本。
- 事件、实体、事件-实体证据链接、关系边、带视角声明和剧情线图谱。
- 图形化记忆网络：事件、实体、声明和关系边可缩放、筛选并查看节点详情；点击实体可查看并定位关联事件。
- `active / superseded / retracted` 状态和完整版本历史。`enrich` 会保留原有有效声明并增加新细节；`superseded` 表示旧结论已被新版本替代，`retracted` 表示结论被明确撤回或取消。
- 事件、声明、关系边和结构化历史采用双时态模型：`valid_from / valid_to` 回答“故事世界中何时成立”，`transaction_from / transaction_to` 回答“系统何时知道并采用”；事件/图查询支持 `valid_at + known_at` 历史回放。
- 事件对齐器会在模型生成不同 event key 时，仍然将地点/时间更新到原事件槽位。
- 五阶段记忆召回：规范事件投影为 `turn / event / claim / episode / summary / entity_keyword` 六类视图；Router 按候选熵、置信度、间隔和覆盖度动态配权；语义关联图通过 GMM 自适应建边并以有界 PPR 扩散候选；Corrective Planner 可在目录为空/不足时改写 Query，并将改写词同时用于全部 active 事件与独立 Claim；生成中主模型仍可调用 `memory_search / memory_expand` 补齐证据。
- 宽泛个性化问题会在相关分数带内闭合已确认的事实、偏好、状态和关系画像；带明确时间范围的数量问题由服务端扫描当前作用域 active 事件、硬过滤时间并确定性聚合，再由 Runtime 的响应合同直接返回，不调用主模型猜数或追加范围外记录。
- 多粒度视图不是事实副本。事件、声明、关系和双时态状态仍由规范记录裁决；视图与语义边可从 SQLite 主账本完整重建，默认 `Shadow` 观测，支持稳定作用域 A/B 后再切换动态排序。
- Planner 之后可启用 LLM 长期记忆上下文过滤。模型只能在已选事件中提议删除重复或无关详情，不能新增/改写事件；服务端强制恢复直接证据、关系证据和有序时间线成员，模型异常或证据不足时保留全部候选。
- 图谱本体采用“高度抽象实体类型 + 受控核心关系族 + 可追溯开放谓词”：具体关系文本用于解释，`child_of / parent_of / spouse_of / sibling_of / owns / located_at / participates_in / related_to` 关系族用于通用遍历。查询会先解析当前用户身份锚点和“我的女儿/父亲/配偶/物品”等关系意图，再扩展证据事件。
- 确定性关系召回会生成“当前用户锚点 + 关系族 + 关系对象 + 有效证据边”的回答契约。若最近对话中的历史 assistant 旧答与当前有效图谱冲突，本轮隔离旧答并以长期记忆为准；该策略覆盖亲属、配偶、所属物和后续可扩展的关系族，并在 Trace 中显示采用原因与省略消息数。
- 场景级召回策略：除原有阈值、Planner、主动记忆工具、通道和 TopK 外，可配置 Router 的 `fixed / shadow / dynamic / ab`、A/B 比例、关联边阈值/最大度、PPR 阻尼/迭代/权重，以及上下文过滤的 `off / shadow / active`；`Active Only` 与四级作用域是不可关闭的硬保护。
- 召回测试工作台：展示实时 Embedding、六粒度熵与权重、候选目录、关联图来源、PPR 节点/边预算、Planner 决策、声明检索词、画像闭合、确定性集合聚合、过滤提议与服务端恢复证据，以及最终 Prompt 注入片段。管理员可按当前作用域重建原生视图 Embedding、语义关联边和 Neo4j 投影。
- 角色固定属性按角色全局常驻注入；用户事实写入 `user_memory`；角色原话、共同承诺、物件与对话进展写入按用户-角色-故事-分支隔离的 `shared_story`。角色单方信息只可用于追问“你说过什么”，不会冒充用户事实或客观真相。
- 修改已投入使用的角色人设或固定属性时，系统展示影响范围并要求二次确认，同时保留角色版本历史。
- “剧情与道具”工作台：剧情节点按前置节点组成故事树；低代码触发器通过下拉选择结构化记忆、剧情/道具状态、判断条件和后续动作，并实时生成可读规则预览。预设“雨夜来信”包含男、女、非二元/不透露三条无刻板印象支线及各自后续章节，性别只接受用户明确自述。
- 道具库支持下载模板、上传 Skill ZIP 或 MCP JSON，并经草稿、风险检查和管理员审核后才能被条件解锁。每轮只把当前用户-角色-故事-分支已解锁的工具暴露给主模型；MCP 通过官方 Client 执行 `tools/list / tools/call`，Skill 支持经校验的说明加载与声明式 template / HTTP 工具，不执行 ZIP 内任意脚本。
- 角色设置支持新建角色并强制归属场景；记忆设置支持新建场景，创建时同步生成唯一的记忆设置、长期记忆抽取配置和召回策略。
- 对话页展示双方头像、长期记忆更新进度环、道具图鉴和剧情图鉴；未解锁项显示部分名称线索并置灰，不暴露 Skill/MCP 实现。点击进度环可立即提交当前待抽取批次，更新期间冻结输入和发送。主回复通过 NDJSON 增量输出，消息按 GFM Markdown 渲染并由 DOMPurify 清洗。
- 侧栏可切换管理端与用户端；用户端提供“见字如面 / 我们的故事 / 角色清单 / 剧情与道具”四个沉浸式视图。普通用户仍可切换到管理端查看完整配置，但所有写入能力保持只读。
- Trace 协作视图：直观展示 `Memory Agent Turn Pipeline → 回复前 Corrective Planner → Pi ReAct Runtime → 第 N 次模型请求 → memory_search / memory_expand 或 Skill/MCP → toolResult → 模型续答 → 轮后记忆更新`，同时保留改写 Query、跨池命中、工具作用域、执行状态、完整系统 Prompt、模型输入/输出和原始 Span；确定性集合查询会单独显示服务端回答合同与零模型 token。
- Trace 列表支持“无短期记忆”诊断重跑：复用原 query 和用户-角色-故事作用域，召回规划器与主模型均不附带最近 8 轮，只生成新的只读 Trace；不会新增对话消息、写入长期记忆、推进剧情/触发器或执行 Skill/MCP，便于验证回答是否真正来自长期记忆。
- 管理员“系统架构图”：查看入口、Agent Runtime、记忆平面、模型与数据层，以及真实轮次阈值、写入顺序和第 N 次主模型请求的完整 Input 切片；可跳转到对应配置来源。
- 系统代码问答：将核心代码按职责切片并持久化 Embedding，使用向量 82% + 关键词 18% 混合召回后调用文本模型；仅回答当前系统代码逻辑，并在每次回答中明确系统版本和代码索引最后 Embedding 时间。
- 单条聊天消息最多 1000 个 Unicode 字符，客户端即时拦截且服务端再次校验；用户总数达到 15 后关闭自助注册并提示联系韩康获取体验账户。
- 文本 Provider 支持 Ark、OpenAI、Anthropic 和离线 Mock；Embedding 支持 Ark、OpenAI 和本地确定性降级，可独立选择。
- 主回复由 `@earendil-works/pi-agent-core` 承担 ReAct 式 turn 状态、生命周期与工具循环。服务端按记忆意图/已有证据路由只读 `memory_search / memory_expand`，并按解锁资格、工具白名单、确认策略、主机/命令白名单和次数上限额外暴露 Skill/MCP；两类结果都以标准 `toolResult` 返回 Pi 后触发模型二次推理。记忆工具不能写状态，也不能接受模型传入 user/agent/story/branch。
- 文件、文档与命令能力采用“确定性意图路由 + 模型自主选择”：普通陪聊不暴露沙箱工具；明确任务才提供只读、文档或完整工作区 profile。生产环境只允许独立 OpenSandbox，上传文件进入只读 `input`，生成物进入 `output` 并登记为作用域化 Artifact。
- 多项独立任务可通过 `delegate_parallel_tasks` 派发给 `researcher / analyst / writer / verifier / general-purpose` 子 Agent；默认最多 4 项、并发 3、深度 1。子 Agent 不继承完整主对话、不递归派生，并可按 profile 使用自己的沙箱目录。对话流和 Trace 会实时展示状态、耗时、沙箱运行和产物。
- 多阶段、长任务、需审批或需断点恢复的请求可通过 `start_durable_workflow` 创建持久 DAG。模型提出目标、节点、依赖和风险级别，服务端负责无环校验、作用域和预算；独立 Worker 按租约领取就绪节点。安全节点可从检查点恢复，不可幂等写入在结果未知时进入 `reconciling`，不会盲目重试。
- Neo4j 保存当前实体、事件、声明、证据关系、六类 MemoryView 和 `ASSOCIATED_WITH` 语义边的只读投影；SQLite 提交成功后按 scope 合并 outbox，投影失败不丢主记录，可由 `POST /api/admin/graph/replay` 重放。
- 主模型 Input 分为稳定前缀与动态上下文：角色人设、通用硬规则和角色固定属性可缓存；服务器当前时间、结构化记忆、剧情、召回结果与短期对话逐轮重新编译。Ark 默认只展示 Responses usage 中的 Provider 托管缓存；`cached_tokens=0` 表示上游未报告命中或本次未命中，不能推断为本地缓存故障。只有配置兼容的 Endpoint ID 并显式设置 `ARK_PREFIX_CACHE_MODE=common_prefix` 时才使用 Context API。

## 运行

要求 Node.js 24 或更高版本。首次运行先按锁文件安装依赖：

```bash
npm ci
```

不配置外部模型即可本地体验：

```bash
npm run start:mock
```

Mock 模式只监听 `127.0.0.1`，本地管理员密码为 `local-demo-admin-2026`。

接入真实模型：

```bash
cp .env.example .env.local
# 在 .env.local 选择 Provider，并填写对应 API Key 和管理员密码
npm start
```

打开 `http://127.0.0.1:4173`。当前本地实例的管理员密码由 `.env.local` 中的 `ADMIN_PASSWORD` 控制。

挂载到 Nginx 子路径时设置 `BASE_PATH=/memory-agent`；本地根路径运行时留空。

本地单进程默认使用 `DEEP_AGENT_WORKER_MODE=inline`。生产环境将 Web 与长任务拆开：Web 设置 `DEEP_AGENT_WORKER_MODE=external`，并运行 `npm run worker:deep-agent`；仓库提供 [`deploy/memory-agent-deep-worker.service`](deploy/memory-agent-deep-worker.service)，Compose 会自动启动对应 Worker。

测试：

```bash
ARK_API_KEY='' npm test
```

测试会使用本地确定性向量降级器，不消耗远程 API。
配置真实文本与 Embedding Provider 后，可运行 `npm run eval:long-term:real` 复测跨会话出行排序与宠物护理时间线；脚本会为每条事实建立独立会话，最终提问只保留当前消息，因此会消耗真实 API 额度。

完整发布前检查：

```bash
npm run eval
npm run check:open-source
ADMIN_PASSWORD='replace-with-a-strong-secret' \
NEO4J_PASSWORD='replace-with-a-different-strong-secret' \
docker compose up --build
```

`NODE_ENV=production` 时，未设置管理员密码、使用示例值或密码不足 12 位都会拒绝启动。

## 运行链路

```text
用户消息
  -> 显式控制记忆快速更新
  -> 常驻结构化记忆加载
  -> 条件触发器 / function call
  -> Active Only + user/agent/story/branch 作用域硬过滤
  -> 六粒度视图检索 -> 低熵 Router（Shadow / Dynamic / A-B）
  -> GMM 语义关联图 -> 有界 PPR 候选扩散（最多 2 跳 / 240 节点）
  -> 事件/实体/关系轻量候选目录（不进入主模型 Input）
  -> Corrective Recall Planner 判断证据充分性
     -> 目录可用：请求事件详情或图谱证据
     -> 目录为空/不足：改写 Query，跨首轮候选池检索当前 scope 全部 active 事件与独立 Claim
  -> 宽泛建议按相关分数带闭合已确认画像；时序按相对时间 + 消息时间锚点比较
  -> 明确时间范围的数量问题由服务端扫描 active 事件并确定性聚合
  -> 严格详情门槛 + Active Only + 命名空间硬过滤
  -> 合并有效 Claim、相关事件和有证据的图关系
  -> LLM 上下文过滤提议 -> 服务端恢复直接证据、关系证据和时间线成员
  -> Prompt 编译
  -> 当轮工具路由：记忆问题按需暴露只读 memory_search / memory_expand
                  + 已解锁 Skill 清单 / MCP tools/list -> 当轮能力白名单
                  + 明确文件/命令意图 -> OpenSandbox 工具白名单
                  + 明确多项独立任务 -> delegate_parallel_tasks
  -> Pi ReAct turn -> Text Provider 第 1 次推理
     -> 无需工具：直接生成角色回复
     -> 证据不足：tool call -> 服务端锁定作用域的长期记忆检索/图谱展开
                  -> active-only 证据 -> toolResult -> Text Provider 续答
     -> 需要能力：tool call -> 能力网关 -> Skill / MCP tools/call
                  -> 外部结果标记 + 执行回执 -> toolResult -> Text Provider 续答
     -> 需要并行：tool call -> 有界并发池 -> 隔离 Subagents
                  -> 可选 OpenSandbox 文件/文档/命令 -> 汇总 toolResult -> 主模型续答
  -> 持久化助手消息（语义轮结束，完整轮次计数 +1）
  -> 未达到 X 轮：保留原始消息并直接进入后置触发
  -> 达到 X 轮：合并水位后的待抽取批次
     -> 并行调用事件图谱/结构字段抽取与独立语义状态抽取
     -> JSON 校验，失败时最多受约束重试一次
  -> 证据级别 / 子句时态 / 位置路径校验 -> 服务端合并
  -> 结构化顺序写入 / 派生重算 / 双时态事件与声明持久化
  -> graph_projection_outbox -> Neo4j 当前图投影（失败时保留待重放任务）
  -> 后置触发器执行
  -> HTTP 返回，释放会话锁（系统轮结束 / 下一轮可发送）
```

当前运行模式是 `blocking_after_assistant`：系统在每条 assistant 消息落库后检查会话抽取水位，累计达到场景配置的 X 个完整轮次才启动抽取；如果未满 X 轮就切换或新建对话，则在下一次跨对话发送前先提交上一对话的尾批次。阈值轮会并行调用事件图谱与语义状态两条抽取管线，因此会产生两次文本模型请求；任一管线返回非法 JSON 时最多约束重试一次。抽取与记忆写入都在 `/api/chat` 请求内，调用方会阻塞等待模型、Embedding 和数据库操作完成；连续对话的非阈值轮不调用抽取模型。抽取成功后才推进水位，失败则保留批次等待后续重试。服务端按用户与角色串行化聊天请求，避免跨对话尾批次与当前回复并发改写同一记忆作用域；该锁不提供通用的数据库读取隔离。

当前缓存只优化主模型稳定前缀，不缓存动态记忆，也不参与记忆是否有效的判断。Ark 默认使用 Responses 的 Provider 托管缓存；`common_prefix` 仅作为需要兼容 Endpoint ID 的显式可选模式。存在当轮工具时由 Pi 原生 tool-capable stream 执行，无工具时由内置 Provider bridge 执行，两条路径都保留真实 usage 和缓存命中统计。具体边界见 [`docs/cache-design.md`](docs/cache-design.md)。

沙箱镜像、OpenSandbox 部署、工具权限和并行 Subagent 合同见 [`docs/sandbox-subagent-runtime.md`](docs/sandbox-subagent-runtime.md)；持久 DAG、Worker、检查点、审批与恢复语义见 [`docs/deep-agent-runtime.md`](docs/deep-agent-runtime.md)。仓库的 `compose.yaml` 不内置 OpenSandbox control plane；生产启用工具前必须独立部署并设置 `SANDBOX_RUNTIME_ENABLED=true`。

主模型历史对话采用约 6000 估算 token 的预算，按完整轮次保留近期原文，其余分批生成带覆盖水位和来源 SHA256 的辅助摘要。默认保留约 16 条近期消息，摘要最多约 1000 token；单次最多整理 4 批。模型失败或近期单轮过大时保留原文，并在 Trace 报告超预算。确定性事实问答与无短期诊断回放跳过摘要。长期记忆更新默认每 8 轮执行一次，可按场景调低为 1-8 轮，但不能超过短期记忆容量；用户明确提出的长期回复规则仍走即时快通道。陪伴场景的抽取辅助上下文默认读取待抽取批次之前 2 轮、最多 4 条只读消息，只用来理解“它、那件事、还是改到银座”等代词、省略或承接关系，不会把这些历史内容重复写入长期记忆，可按场景配置为 1-10 轮。

## 数据库

当前主记录库使用 Node.js 内置 SQLite，数据位于 `data/memory-agent.db`（已被 Git 忽略）。双时态版本先在 SQLite 落账；Neo4j 只是面向路径查询的当前图投影。表按以下边界分组：

- 对话：`users` / `agents` / `conversations` / `messages`
- 账号与权限：`user_accounts` / `user_sessions`
- 固定记忆：`memory_schemas` / `memory_values` / `memory_history`
- 场景配置：`scenes` / `memory_profiles` / `retrieval_profiles` / `event_extraction_profiles`
- 图谱与语义声明：`entities` / `entity_edges` / `events` / `event_entities` / `claims` / `claim_evidence`；事件通过 `memory_space` 区分 `user_memory` 与 `shared_story`，关系边通过 `event_id` 指向证据事件，独立 Claim 通过 `claim_evidence` 绑定用户/助手原始消息
- 多粒度检索：`memory_views` 保存六类可重建视图及各自 Embedding；`memory_associations` 保存同一作用域内的语义关联边。两者都不能替代规范事件或裁决 active 版本。
- 图投影：`graph_projection_outbox` 合并同一 `user + agent + story + branch` 的待投影任务；Neo4j 使用 `MemoryScope / MemoryEntity / MemoryEvent / MemoryClaim / MemoryView` 节点，以及事实关系和 `ASSOCIATED_WITH` 语义关系
- Headless 契约：`memory_observations` / `memory_observation_messages` 保存外部 Agent 证据，`memory_jobs` 保存可重试抽取任务，`memory_operation_receipts` 保存幂等写回执
- 角色记忆：`agents.fixed_attributes_json` / `agents.profile_version` / `agent_profile_history`
- 向量：`embeddings`
- 架构问答：`architecture_knowledge_chunks` / `architecture_qa_logs`
- 模型前缀缓存：`model_prefix_caches` 只保存 Provider Context ID、版本键和命中统计，不保存业务事实
- 剧情、道具与调度：`plots` 通过 `parent_plot_id / branch_label / node_type` 表达故事树；`capability_props` / `user_prop_states` 保存 Skill/MCP 道具及用户解锁状态；`capability_tool_catalog` 保存发现并暴露的工具，`capability_runs` 保存参数脱敏后的成功、阻断或失败回执；原有低代码调度记录使用 `user_plot_states` / `triggers` / `trigger_runs` / `tools` / `tool_runs`
- 可观测与反馈：`traces` / `trace_spans` / `feedback`

TypeScript SDK 和持久化单机抽取队列已以 alpha 形式落地，但尚未独立发布 npm/PyPI。SQLite 适合当前单机体验与低写并发，仍不具备多副本并发写、服务端 ANN 向量索引、在线迁移和完整生产运维能力；PostgreSQL + pgvector、Python SDK 和分布式 worker 的触发条件见 [`docs/future-storage-sdk-roadmap.md`](docs/future-storage-sdk-roadmap.md)。

OpenSearch 不应替换当前主记录库或 Neo4j。它更适合作为未来的大规模混合检索索引：当事件/文档达到十万级以上，并强依赖 BM25、向量、过滤、聚合和多模态检索时，可以由主库异步投影到 OpenSearch；当前阶段再加入第三套投影会增加一致性、重建与运维成本，记忆正确性不会自动提升。详细取舍见 [`docs/bitemporal-neo4j-pi-runtime.md`](docs/bitemporal-neo4j-pi-runtime.md)。

## 权限与密钥

- 普通用户可自助注册；可查看全部系统配置、自己的对话、记忆、图谱和 Trace，但无法编辑配置或访问其他用户数据。
- 自助注册以 `users` 表总数 15 为体验上限；达到上限后服务端拒绝创建第 16 个用户，管理员创建的“仅数据档案”也计入总数，独立管理员登录本身不占名额。
- 管理员可编辑字段、记忆、角色、场景、剧情、道具、召回策略和触发器，并可查看用户列表、全部反馈与关联 Trace。
- 每条已持久化消息都可提交快捷反馈。客户端只上传消息 ID 和建议；服务端校验所有权后，自动封存完整轮次快照及 Trace ID。
- 所有业务记录必须带 `user_id`，故事记忆额外带 `agent_id / story_id / branch_id`。服务端不信任客户端传入的用户范围。
- `.env.local` 和 SQLite 数据库均不进入 Git。Trace 会自动脱敏 Ark Key 和 Bearer Token。
- `MEMORY_SERVICE_API_KEY` 仅能访问 `/v1/memory/*`；作用域中的 subject 仍由服务端校验，用户会话不能写入其他用户。
- MCP HTTP 与 Skill HTTP 只允许 `CAPABILITY_HTTP_ALLOWED_HOSTS` 中的主机；MCP stdio 默认关闭，启用后仍必须配置 `MCP_STDIO_ALLOWED_COMMANDS`。清单中的密钥只能写成 `${secret:ENV_NAME}`，stdio 子进程不会继承服务端全部环境变量。
- 线上应将当前本地管理员密码替换为企业 SSO/RBAC，并使用 KMS 或 Secret Manager 注入 API Key。

## 当前取舍

现有 Studio 达到 X 轮阈值时仍同步抽取，保证下一轮一定看到已提交批次。Headless `observe` 另外支持 `none / sync / async`；Deep Agent 任务使用持久 DAG 和独立 Worker。两者目前都以单机 SQLite WAL 为主记录库和抢占协调点，不冒充分布式队列；需要多主机水平扩展时仍应迁移 PostgreSQL 队列/租约实现。用户明确的称呼、风格和戏外更正在记忆链路中保持同步通道。

Neo4j 投影的失败策略与主记忆抽取不同：主 SQLite 写入不会回滚，outbox 保留待重放 scope，当前请求可降级使用 SQLite 图关系继续回答。Compose 默认启动 Neo4j；直接运行 `npm start` 时可设置 `GRAPH_STORE=sqlite`，或提供 Neo4j 配置后设置 `GRAPH_STORE=neo4j`。

## Git 与发布

本仓库是 Memory 服务的权威源码。协作入口为 [AGENTS.md](AGENTS.md) 与 [platform.integration.json](platform.integration.json)。`.env.local`、SQLite 数据、凭据和浏览器验收产物不进入源码或发布包。

统一平台目标遵循 `/Users/bytedance/work/项目/demo-platform/docs/platform-contract.md` 的 `contract_version=1`。身份、模型配置、额度和用户归属经平台核验，后台任务保存原用户委托。业务变更先在本仓库提交，再由平台门禁导出完整源码候选。

```bash
python3 /Users/bytedance/work/项目/demo-platform/scripts/release_service.py prepare \
  --service memory --source . --node /absolute/path/to/node24 \
  --output /absolute/path/to/memory-candidate.tar.gz
```

候选准备完成后，按平台契约执行指定服务的部署与验收。Memory Web 和 worker 使用同一源码版本，保留服务器 `data/`、环境文件、委托数据库和恢复点。源码测试、候选、激活、真实模型及公网链路分别记录结果。

独立开源发行使用独立环境、账户和数据，遵循下方检查清单。每次 Release Note 记录能力对应的 Bad Case、复现输入、旧结果、新结果和评测状态。

首次公开到 GitHub 前，按 [`docs/open-source-release-checklist.md`](docs/open-source-release-checklist.md) 完成密钥扫描、离线测试、五类记忆评测、Docker 构建和安全设置；Headless 契约见 [`docs/headless-memory-runtime.md`](docs/headless-memory-runtime.md)，未完成的 PostgreSQL + pgvector、Python SDK、分布式 worker 与 OpenSearch 决策点见 [`docs/future-storage-sdk-roadmap.md`](docs/future-storage-sdk-roadmap.md)。
