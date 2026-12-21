# 固定订阅 API 与账户池

## 目标与接入

左下角用量浮层的蓝点表示当前登录，橙点表示经本机代理处理的前台请求，二者重合时显示双色点。多个请求可同时标记不同账户。浮层打开时每 1.5 秒查询内存中的 `/accounts/activity`，无需反复读取登录快照。检测到请求时立即点亮，连续三次确认该账户空闲后才熄灭，减少工具调用间隙的闪烁。标记不能用来确认最终扣费。活动状态仅更新对应行的圆点和提示，额度分批返回时保留列表与滚动位置。额度查询最多并发五个，重新打开浮层会重新排队上一次未完成的行，旧响应不会覆盖新结果。

读取旧账户池时按记录 ID 去重，忽略已移除的记录，保留首次出现的顺序。名称相同的不同席位仍然独立。登录快照中的访问令牌已过期且同一席位的保存副本明确未过期时，保留保存副本。

“API 接入”始终列出一个不可删除的“ChatGPT 订阅 API”（`chatgpt-subscription`），默认停用。
它复用“切换账户”中已有的账户；勾选表示允许消耗该账户额度，默认进入自动分配池，
不另建凭据管理。模型别名、可见性与普通 API 共用编辑器和重新发现规则。
未勾选和后续新导入的账户都不自动参与。手动切换、导入、网页登录入口保持原有职责。

“API 接入”的订阅账户用量概览先按手动优先顺序列出参与中的优先账户，从“优先 #1”连续编号。其余参与账户沿用原池内顺序，未参与账户排在最后。概览只调整显示，不改写账户顺序或会话绑定。

0.3.51 起，账户管理页直接用拖动表达参与关系，不再提供「不参与 / 自动 / 优先」三段按钮。账户拖到自动小组内表示加入该组，拖到小组之间的插入线表示独立顺位，拖到「未参与」区域表示移出额度池。每行右侧保留临时开关、切换、刷新和删除，账户详情只在展开后显示。临时开关打开时记录当下的独立顺位或小组，之后允许继续拖动，临时条件首次达成时自动回到记录的位置。未设置条件的临时草稿不写入生产配置，避免半成品改变调度。

0.3.49 起，账户池调度泛化为「调度顺序表（`poolSlots`）+ 自动小组 + 统一条件流转」：
- `poolSlots` 是有序列表，每项可为单个账户（`kind: "account"`，严格按顺序位使用）或自动小组（`kind: "group"`，含 `id`/`name`/`members`，组内优先选活跃对话少的账户，同负载按周剩余百分比 ÷ 距重置天数降序分配；整组不可用再顺延到下一槽位）；空 `poolSlots` 时自动由既有 `accountPriority` + 剩余 `accountOrder` 投影，向下兼容旧配置。
- 调度顺序比较：`forcePriority` 关闭时保持 `(!affinity, slotIndex, activeSessions, -weeklyScore)`；开启时按 `(slotIndex, !affinity, activeSessions, -weeklyScore)`，即高顺位槽位恢复后覆盖低顺位会话绑定，同小组内仍保持会话亲和。
- 统一临时/条件流转规则（`AccountTemporary`）新增 5h 剩余阈值 `shortRemainingPercent`（0–100）与自定义回退目标 `fallback`（`leave` / `auto` / `priority` / `{ kind: "group", groupId }`）；可自由组合 5h（本次用量/剩余阈值）、周额度（本次用量/剩余阈值）与时间（分钟/下次 5h 或周重置），达标后立即转入目标位置（目标仍属池内时当次请求即按新顺位继续调度，目标为 `leave` 则移出额度池）。
- 前端不再展示“共享状态未知 / ChatGPT 与 Codex 共享额度”等共享字样。复用代码前须重新审查本目录的设计假设。

配置在 `.codex-plus/subscription.json`，只保存启用、recordId 顺序、模型设置、逐账户保留额度及可选 HTTP 代理；
失效凭据版本在 `.codex-plus/subscription-rejected.json`，不含 token。真实凭据仍只有账户 vault 一份。
模型使用稳定的 `cp-pool-` routeId，显示为“订阅 · 模型别名”。

订阅复用现有单一 broker，不增加程序或管理页面。0.3.8 新任务的原生 provider 统一为 `openai`，通过本机能力值入口由 routeId 进入订阅池；旧任务的 `codex-plus-account-pool` 表继续保留，
声明 `capabilities.remote_compaction="v2"`、HTTP/SSE 和无需官方登录认证；普通 API 的
`codex-plus-api` 能力不变，两者监听同一端口。目录明确区分 API profile 的 `providerId`
与原生 Codex 的 `nativeProviderId`，不能让渲染器从 profile ID 猜测原生 provider。
同一订阅 provider 内换实际账户不重启 Codex、不改实时 auth.json，不产生新 thread。
新 openai 任务在官方、外接 API 和订阅 route 间切换不再跨 provider；旧任务通过现有 API 面板显式创建原生历史分支迁入。

订阅 provider 独立使用同一个 broker 的 `/subscription/v1`；普通 API 保持 `/v1`。
官方 app-server 在 `ModelDownshift` 前置压缩时会沿用历史上一轮的真实模型 ID，
例如 `gpt-6.1-sol`，即使当前 turn 已使用 `cp-pool-...`。订阅专用路径仅在配置
已启用且模型可见时接受真实 ID 或稳定 routeId，仍完整转发 `compaction_trigger`。
普通 `/v1` 不猜测裸模型属于哪个账户池；旧 `cp-pool-...` 请求继续兼容。
上一模型未获订阅配置允许时明确失败，不自动消费隐藏模型或其他 API。

## 空闲账户自动激活 5h 和周计时

0.3.44 沿用默认关闭的 `autoActivate`。账户池和开关均开启时，broker 启动即检查，此后每 5 分钟检查。只有 `accountOrder` 中的自动分配账户参与，包括已勾选的当前登录账户。跳过优先池、临时、凭据失效、冷却、正在使用或最近 5 分钟开始过订阅请求的账户。官方原生生成和压缩请求从发送到响应流释放期间占用当前登录账户。前台请求或保存配置会中断后台生成。

每次查询都要求 `18000` 和 `604800` 秒窗口齐全，按时长识别，不依赖顺序。两者都须有未来的 reset_at、有效的已用量 [0, 100) 并高于保留额度，allowed=false 或 limit_reached=true 时跳过。目标窗口要求 used_percent=0 且 reset_after_seconds 接近整段窗口（容差 2 秒，实测周窗口曾为 604801 秒），缺少相对秒数时用绝对时间减本机时间，容差 5 秒。间隔 2 秒再次读取，仅当同一候选窗口的 reset_at 至少向后移 2 秒才发。实测很小的请求可使百分比保持 100% 剩余，但 reset_at 固定、剩余秒数递减。缺失、矛盾或查询失败时跳过。

两种计时可独立触发，同时满足也只发一条。发送前复核配置、账户和前台状态，使用首个可见普通订阅模型，独立发送 `Reply only with OK.`，store=false、stream=true，无工具和会话标识，不创建聊天、不改实时 auth.json。复用订阅凭据和代理，最多 30 秒，流大小有界，会消耗少量真实额度。不切换账户重放。

`.codex-plus/subscription-activation.json` 仍是字符串到 Unix 秒的映射。recordId 对应 5h，week:recordId 对应周，旧记录只限制 5h。发送前原子预写 15 分钟，完成后按命中的窗口各自延至 5 小时或 7 天，中断时改为 5 分钟，失败或超时保留 15 分钟。到期仍需重新查询确认。文件锁只覆盖同一 state，损坏或写失败时停止，独立设备同时检查仍可能重复。日志 `subscription.activation.attempt` 仅记录账户引用、模型、结果、命中窗口和各自下次允许时间，无提示词响应和令牌。completed 只代表生成完成，计时是否启动需比较后续额度读数。

复用到其他项目时重新审查 docs/design/ 中的账户授权、窗口类型和时间字段语义。

## 原生自动审批

官方 `0.163.0-alpha.10.2` 的自动审批使用独立 reviewer 模型 `codex-auto-review`，
而不是被发送消息的目标对话模型。该模型在原生目录隐藏，不能用普通可见模型白名单拦截。
旧 broker 在审批阶段返回本机 404，MCP 动作因此没有执行；读取历史等无需审批的工具仍可用。

同一 broker 的 `/subscription/v1/responses` 与 `/v1/responses` 只对精确的裸模型 ID
`codex-auto-review` 使用原生订阅池。普通 API 对话的审批也使用该官方 reviewer，
消耗用户已启用账户池中已勾选账户的额度；对话生成仍走原 API，不修改目标模型或 provider。
不将审批提示词交给第三方 API，也不把 reviewer 替换成普通生成模型。
该内部路由不加入可选目录，不放开其他隐藏模型、前缀近似模型或任意裸模型；普通路由限制不变。

账户池必须已经启用、有参与账户且保留可见生成模型；否则返回 `pool_review_unavailable`，
提示用户启用池或在官方界面选择人工审批。不得静默启用、借用未勾选账户、关闭审批或生成批准结果。
请求指令、结构化输出 schema 和官方批准/拒绝输出原样保留，续期、额度冷却和输出后禁止重放规则不变。

`CODEX_PLUS_NATIVE_BIN=<官方 codex.exe> cargo test native_mcp_auto_review -- --nocapture`
使用临时 CODEX_HOME、假账户、mock 上游与不联网的 fixture MCP，覆盖两个 provider 的
工具搜索、实际审批、批准仅执行一次、拒绝不执行，不向用户对话发送消息。

## 模块职责

- `AccountVault` / `accounts/credentials.rs`：凭据读取、席位身份、原生续期及跨进程互斥；手动切换与导入共享续期锁。
- `ApiIntegrations`：外部 API 和固定订阅入口的统一列表、模型发现、目录、路由解析；bridge 和 broker 共享同一实例。
- `subscription/`：有序调度和账户状态；`config.rs` 管配置与目录，`transport.rs` 管原生请求、SSE 和错误分类。
- `broker.rs`：HTTP Adapter；`BridgeService`：页面 bridge Adapter。两者不重复读取和拼接两种 API 的目录。
- `assets/api-providers.js`：普通 API 与订阅共用模型编辑器；`assets/renderer.js` 只管理账户 UI。

## 原生凭据与验证

2026-10-23，macOS 官方 Codex CLI `0.163.0-alpha.11` 的现有 auth.json 在
`https://chatgpt.com/backend-api/codex/responses` 完成真实最小推理（HTTP 200、
`response.completed`、预期文本完全一致）。只使用现有 access token，没有刷新或改变生产登录。
这类 Codex 原生凭据与 SIWC 的 `chatgpt.tokens.use.direct` 授权不是同一种接入。
不得把原生 token 任意改投 public API，也不把普通 API Key 当作订阅凭据。

## 额度保留阈值

每个已导入账户可独立设置短期与长期窗口的最低剩余百分比，配置为
`accountReserves[recordId].shortTermPercent / longTermPercent`。留空/null 表示不限制，
整数 0 至 100 均有效；0 只在实际剩余为 0 时触发，100 表示该类窗口完全不使用。
旧配置默认空映射，未设置保留额度的账户不增加额度查询。未勾选账户的设置保留，仍不参与请求；
已删除账户的设置在编辑器读取时移除。设置按席位 recordId 保存，不依赖邮箱、列表位置或名称。

窗口按服务端 `limit_window_seconds` 分类：大于 0 且不超过 24 小时为短期，超过 24 小时为长期
（通常为每周）；不能把 primary 固定当作五小时、secondary 固定当作每周。
剩余为 `100 - used_percent`，任一存在且已配置的窗口剩余小于或等于阈值即跳过该账户。
所配置的短期或长期窗口缺失、窗口时长缺失/为零、受限窗口百分比缺失/无效或已到重置时间
时必须重新确认，不能按 100% 放行。此策略覆盖标准账户额度窗口，特殊模型的独立限制仍走原服务端冷却。

判断在每个 `/responses` 分配账户前执行，包含原生压缩与自动审批。复用 vault 的实时凭据优先、
续期锁、代理与有界查询；并发首次读取共享每账户异步锁，所有候选的额度查询合计最多等待 25 秒。
额度缓存通常 15 秒，距离保留阈值不超过 5 个百分点时缩短为 3 秒；失败也短暂缓存以防查询风暴。
上游标准 `x-codex-primary/secondary-*` 响应头与 `codex.rate_limits` 事件可更新缓存；
局部更新保留另一窗口，同一重置窗口迟到的较低用量不能重新放行。其他额度桶的事件不覆盖标准账户额度。
到服务端 reset 时旧缓存失效并重新查询；保存配置清空观察缓存，新阈值无需等待冷却结束。

配置了阈值但无法确认额度时跳过该账户，其余账户仍按原优先顺序尝试。
没有可用账户时，主动保留返回 `subscription_reserve_reached`，无法确认返回
`subscription_quota_unknown`，实际耗尽仍为 `subscription_exhausted`，不回显上游正文。
原配置页按账户显示原因，不把保留状态伪装为凭据失效或带未知时间的服务端冷却。

阈值只阻止后续新请求；已经开始的推理、工具输出继续完成且绝不重放。
单次推理、并发任务、短暂缓存与其他设备使用均可能越过阈值，不能承诺精确停在某个百分比。
账户池轮换不改实时 auth.json、不重启 Codex、不新建 thread；此功能不限制官方直接登录或其他设备的调用。

0.3.27 分开记录完整查询时间与最后观测时间。局部事件不延长快照有效期。同一批流式事件逐条合并，按时长对齐，未过期且重置时间相差至多两秒时保留较高用量。独立新查询仍可反映额度恢复。
接近保留阈值的五个百分点内（仅当该窗口保留阈值 `> 0%`；`0%` 保留无法被并发越界，不限制并发），在同一进程中检查在途请求并登记占用。已有请求时尝试下一候选，全部不可用时返回 `subscription_reserve_busy`（同时附带内部错误码响应头供 broker 识别可重试失败）；释放后下次分配重新查询。日志仅用账户摘要前缀标记繁忙与会话改派，保留请求原有缓存键。`pool_has_available_account` 同样跳过当前正处于临界繁忙占用中的账户，避免自动继续提前抢发。

## 自动小组的活跃对话数（0.3.50）

同组内新会话先按活跃对话数升序，再按周评分降序，最终按原参与顺序决定。手动顺序位、可用性、强制优先以及已有会话和子代理的亲和规则保持优先。正在使用的会话继续沿用原账户，避免中途切换。

- 统计本机最近 10 分钟内收到有效流的不同会话，以及当前正在发送、等待首个有效响应或持续输出的请求。长期绑定仍保留 30 天。带标识的同一账户同一会话只计一次，无标识请求只在进行中逐个计数。
- 选择与登记在同一把进程内锁下完成，网络请求在锁外执行。候选失败、跳过或取消时释放占位，回退前重新比较剩余候选。只有收到有效流才落盘绑定。进程退出清空临时占位。
- 账户管理与 API 预览使用快照中的 `schedulingStates[].activeSessions`，缺失时按零处理。实际请求使用选择时的负载。各设备独立调度。

## 缓存会话亲和性

订阅转发必须原样保留官方 HTTP 请求头 `session-id` 与 `thread-id`。
`session_id` / `conversation_id` 不是它们的 HTTP 别名；下划线的 JSON metadata 字段不能替代连字符请求头。
官方 Codex 后端以 Responses 的 `session-id` 派生缓存亲和性；请求体中的 `prompt_cache_key` 仍完整透传，不能因存在该字段省略会话请求头。
2026-10-28 本机同模型历史记录显示聚合订阅缓存明显少于官方直连，修复后的实际命中改善待用户加载新版后自然使用观察，不额外消耗额度测试。

### 子代理首请求与轮次路由（0.3.38）

- 原生网关已经决定渠道，订阅池只在已获准的候选中排序。仅对带有可区分的父子线程标识和 `collab_spawn` 的生成请求，在子线程无有效绑定时参考父线程账户。HTTP 缺失时读取原生 `client_metadata` 镜像。绑定仍写子线程自己，不能写入共用的 session 或父线程。已有子绑定、强制优先、额度、保留、冷却、临时退出和失败重试沿用原规则。审批不继承父绑定。
- 同父线程、同父轮次（如有）、同实际模型、指令、工具声明和缓存键的未绑定子线程共用一次等待。首个请求正常发送，其他并发请求等其进入可交付流或结束，单个等待上限 12 秒。失败或取消通过丢弃 watch 发送端唤醒所有等待者。等待不持有账户占用，放行后重读配置并执行额度检查。不发送预热请求，不拼接输出。首个输出不保证上游已写缓存。
- 对有有效线程与轮次 UUID 的请求，Broker 在接受上游流后保存首次返回的 `x-codex-turn-state`。只在同一账户、线程和轮次后续请求中使用。换号或换轮丢弃，不采信入站值，不返回桌面端，防止切回官方渠道时夹带。状态仅在进程内保留，最长 30 分钟，每项最多 8 KiB。轮次、对比样本和并发分组各限 256 项。复用其他项目代码前须重新审查各自 `docs/design/` 的适用条件。
- Mac 内嵌 0.178.0-alpha.5 连接本机模拟 Responses 时，完整 fork 与父线程的 instructions 和 prompt_cache_key 相同，父线程 8 个顶层工具中有两个用户交互工具未给子线程。首条 developer 消息的 id 也不同。两个请求中存在差异不能证明服务端分词顺序或具体断点。保留原始工具列表、请求键和上下文，不向子线程补发未授权工具，不更改 MCP 设置。
- 对有有效原生轮次的请求，仅在内存中比较字段摘要和前 512 项 input（忽略 message 顶层 id）。子线程首次发出有效流及后续工具变化时记 `subscription.cache.prefix`，包含等待毫秒数、同账户与否、变化字段名和共同输入项数。缺少可比样本时 diff 为空。按进程内 sample 与首请求 `subscription.cache.child_usage` 对应，后者仅使用上游实际提供的 input_tokens 和 cached_tokens。日志不写请求内容、摘要、工具定义、缓存键或路由头。对比未缓存输入总量和等待时间时要区分模型、任务长度和切号，不直接换算为额度百分比。

## 路由与失败边界

- 先检查可用性，再应用优先池、会话绑定、活跃对话数和周额度评分；顺序详见“双池调度”。受限时只在用户已勾选范围内换账户。
- 401 最多续期后重试一次；第二次 401 或终止性 OAuth 错误按失败凭据版本阻断。
  保存顺序、换模型、重建路由实例都不能解除阻断；实际 token 变化后恢复。记录精确失败版本，避免并发导入的新凭据被旧错误误封。
- 模型发现与对话共用上述认证策略；已知坏 auth 不能因反复点击“读取模型”再次续期。
- 额度和模型限制按账户、模型冷却。额度限制的重试时间取服务端 reset 与当前时间加 60 秒的较早者，
  避免手动重置、补充或服务端提前恢复后仍锁死数小时；无后续请求时不后台发送探测对话。
  频率和模型限制仍遵守原服务端 reset，未知 reset 使用短退避，不猜五小时。
  账户列表与 API 额度汇总的成功查询同时更新账户池缓存；仅在所有实际窗口均有有效剩余额度、
  服务端未标记禁止/耗尽时解除该账户的旧额度冷却，不清除频率、模型或凭据限制。
  查询前已存在的用量允许被权威查询降低，即使 reset_at 未变；查询期间新产生的限额不得被旧查询解除。
  重新纳入请求仍检查保留阈值，未知、失败或仍耗尽的查询不会提前解封。
  暂时性凭据故障按账户短暂冷却。403、未知 429、网络故障明确报错，不伪装成额度耗尽。
- SSE 在第一项输出前有界缓存，支持 HTTP 200 内的结构化额度失败；不会把两个账户的失败流和成功流拼起来。
- 第一项文本、推理或工具输出交付后绝不透明重放；之后的失败更新冷却并报告失败，避免重复工具执行。
- SSE 拆包、CRLF、UTF-8、缺少完成事件、超时及客户端断开都必须正确处理。
- 原生 v2 压缩请求与结果同样经 `/responses`；`previous_response_id`、conversation 和 item 引用不允许跨账户使用。
- 原生旧 `/compact` 和 `/responses/compact` 实测 404。订阅入口明确拒绝 legacy compact，不能伪造压缩结果。
- 请求携带完整 input，保留工具调用、工具结果和推理结构；不删未知上下文来假装兼容。
- 全部参与账户不可用时返回 `subscription_exhausted`；不自动调用未勾选账户或其他付费 API。

## 凭据所有权

只返回无令牌的配置、模型和账户状态给 renderer；错误不回显上游正文。
池使用当前登录席位时，每次读取最新实时凭据，但不主动刷新该会话，避免与官方进程竞争。
非当前席位续期使用原生 OAuth client/endpoint；每席位跨进程串行化，网络等待不占全局 vault 锁。
非当前席位发出续期请求后，原查询超时或调用方断开不会取消正在进行的续期。独立任务沿用 20 秒网络超时，持有席位锁至保存结束，不继续已取消的查询或推理。进程退出、网络超时或磁盘写入失败仍可能导致本地拿不到新凭据。
续期接口返回 400、401 或 403 且明确报告授权失效、撤销、过期或重复使用时，按失败的凭据版本阻断。无明确失效码的 401 和服务端临时错误停止当前尝试，调度器短暂冷却，不写入永久失效记录。业务请求续期后再次收到 401 的既有保护保持不变。
切换账户先保存当前登录再读取目标，避免重新选中同一席位时写回旧副本。
刷新后在 vault 锁内校验原凭据版本和席位身份再原子写入。手动切换和导入先取席位锁、
再取 vault 锁；切换会等续期完成，使用最新 token。过期的当前席位等待官方客户端更新，池尝试后续账户。
Unix 凭据临时文件以 0600 创建，替换使用原子 rename；Windows 延用现有替换实现。

## Windows 兼容

Windows 的 OMEN/ROG 版使用相同订阅模块和各自已有的 vault，不复制其他机器的账户或配置。
代理优先采用订阅配置，其次由 reqwest 读取环境变量；没有环境代理时，通过
`WinHttpGetIEProxyConfigForCurrentUser` 只读取得当前用户的静态代理。支持统一代理与
`http=...;https=...` 中的 HTTPS 项，不把 HTTP 专用代理误用于 HTTPS。此处不执行 PAC/WPAD；
只配置自动代理的环境可在订阅页面填写明确的 HTTP/HTTPS 代理 URL。
测试使用临时 vault 和 mock 服务；部署文件不启用订阅、不选择账户、不改变实时登录。

## 验收与部署

2026-10-23 Windows 用户真实继承会话首次发送触发 `ModelDownshift`，旧版 broker
因真实模型 ID 不是 routeId 而本机 404。原来的新建订阅会话 + 手动压缩测试未覆盖
这条路径，不能据此认定生产压缩已验收；macOS 用户也尚未真实验收。
修复后的回归同时覆盖专用路径、禁用/隐藏模型拒绝与普通 API 隔离。
可选原生离线测试 `native_inherited_history_compaction_and_pool_turn` 通过环境变量
`CODEX_PLUS_NATIVE_BIN` 指定官方 app-server 二进制；它使用本地模型目录模板、临时
CODEX_HOME、假 vault 与 mock SSE，验证旧模型前置压缩后继续当前订阅 turn。
目录模板缺省来自 `~/.codex/models_cache.json`，可用 `CODEX_PLUS_NATIVE_CATALOG` 覆盖。
这是原生协议回归，真实订阅服务和用户当前对话仍需修复版 launcher 启动后验收。

79 Rust、33 JS 测试通过，覆盖顺序、停用、配额、SSE、并发续期、坏凭据跨请求跳过与导入竞态。
`scripts/verify-account-pool.mjs` 在 `/tmp/.agents/` 独立 state/CODEX_HOME 中复制现有凭据，
验证目录、A 账户工具调用、B 账户工具结果续接；实际官方 app-server 使用本项目生成的 provider 配置，
完成原生 v2 压缩后换账户，在同一 thread 正确恢复压缩前标记。响应头的 opaque recordId 核对实际账户。
配额耗尽和 OAuth 轮换通过 mock 验证，未人为耗尽真实额度或刷新生产 token。

首次实现时仅构建签名 `target/account-pool-build/release/codex-plus` 候选。用户随后于
2026-10-23 明确授权部署，已通过 `publishRelease` 原子替换 `target/release/codex-plus`，
release.json 记录源 commit `323b56a`、分支 `codex/account-pool`，base 版本仍为 0.3.3。
签名与候选文件一致性核对通过；broker/CDP 返回 200，Codex、launcher 与 Tunnel 的 PID/启动时间不变。
没有附加生产 CDP、改变登录或用户配置；当前旧进程继续运行，新功能待下次启动新版 launcher 后加载。
旧入口与发布记录保留在 `/tmp/.agents/codex-plus-deploy-subscription-W0LR6K/` 供本机回退。

## 原生页面样式兼容

2026-10-23 实机官方样式将 input/textarea/select/optgroup 的 appearance 设为 none，
导致浏览器独立预览可见的默认 checkbox 在实际应用中完全不可见。API v8 在弹窗作用域内
明确恢复 checkbox 的 appearance:auto、16px 尺寸、accent、焦点和禁用态，覆盖普通 API、
订阅启用、账户参与和模型可见性；不修改官方全局样式。回归必须带同样的原生 reset。
修复加载前，启用与账户参与仍可通过点击包裹 checkbox 的 label 文字切换；
账户出现优先序号后才启用读取模型。用户自行选择参与账户，助手不代为勾选或启用额度。

0.3.8 的原生网关裸 reviewer 请求使用当前官方账户；上述两个旧 provider 入口仍使用已启用订阅池的 reviewer。手机兼容及原生模型目录见 [mobile-remote-providers.md](mobile-remote-providers.md)。

0.3.13：登录账户额度/Reserve 只按当前 composer 的实际模型隔离；原生 managed 父任务 reviewer 复用已启用订阅池，详见 [quota-routing.md](quota-routing.md)。

## 双池调度（0.3.23，API 页 v19）

同一账户集合的两个视图：`accountOrder` 继续表示用户明确允许使用的账户，
`accountPriority` 是其中手动排序的额外优先账户；其他已参与账户属于自动池。
未勾选及新导入的账户不自动获得消耗授权，现有代理、登录和 vault 保持原用途。

每次请求先确认凭据、模型/频率冷却、有效额度窗口和保留额度。按窗口时长分类，
所有实际窗口必须有合法百分比、未来 reset 且剩余大于零；服务端 allowed=false /
limit_reached=true 也会阻止分配。5h 百分比不参与排序。自动池优先选择活跃对话较少的账户，同负载时按
`weeklyRemainingPercent / ((weeklyResetAt - now) / 86400)` 降序选新会话，单位是 %/天；
优先匹配 604800 秒窗口，其他长期窗口兼容；缺少长期窗口时评分未知、排在已知评分后。
同分保持原参与顺序。不同套餐总额度可能不同，目前依照用户指定的百分比口径，不猜绝对 token。

已绑定且可用的会话默认先沿用原账户；新会话先按手动顺序尝试额外优先池，再尝试自动池。
`forcePriority` 默认 false，显式开启后额外优先池覆盖既有绑定，优先账户均不可用时仍可沿用原绑定。
成功收到有效流后才记录绑定；上游在输出前额度失败时继续有限轮换，已有文本/工具输出后仍不重放。
绑定键优先用经核对的原生线程标识（含 `thread-id`），其次 `session-id`，原头及 `prompt_cache_key` 仍完整转发。
绑定持久化在 `.codex-plus/subscription-affinity.json`，仅含会话标识、recordId 和时间，
有效期 30 天、最多 4096 项，不保存凭据或请求内容；重启 broker 保持绑定。
缺少线程标识和会话头的请求每次作为新会话处理。

使用现有逐账户异步锁与额度缓存，冷缓存查询最多 6 并发，总预算 25 秒；缓存默认 15 秒，
距保留/周目标 5 个百分点以内缩短为 3 秒。查询未知不授权调用。响应头与标准 SSE 额度事件
持续更新缓存；迟到较低用量和部分窗口不覆盖并发较新观测。

0.3.31 将「额外优先池」与「临时加入」彻底拆分为两个正交维度（API 页 v22）：

- **额外优先池**（`accountPriority` + 独立退出条件 `accountPriorityExit`，进度账本 `.codex-plus/subscription-priority-exit.json`）：决定已参与账户的手动优先顺序，可不设退出条件（保持优先直到手动移除），也可组合设 `weeklyRemainingPercent`（周剩余 ≤ 0–100%）、`durationMinutes`（1–43200 分钟）或 `untilReset: "long"`（周重置）。任一条件满足只移除 `accountPriority` 及 `accountPriorityExit`，保留 `accountOrder`、reserve、会话绑定与正交的 `accountTemporary`（恢复自动分配）。5h 耗尽、频率/模型限制、凭据故障仅影响可用性，不完成优先目标。完成日志写入 `subscription.priority_exit.completed`。
- **临时加入**（独立 `accountTemporary`，进度账本 `.codex-plus/subscription-temporary.json`）：与优先池正交——任何账户均可独立「临时加入」（不强制进入优先池），也可同时点「加入优先池」，从而同时支持**不优先临时加入**与**优先临时加入**。至少设置一项条件才生效：`shortTermPercent`（5h 本次使用 1–100%）、`longTermPercent`（周本次使用 1–100%）、`durationMinutes`（1–43200 分钟）、`untilReset`（`"short"` 下次 5h 刷新 / `"long"` 下次周刷新）。任一条件达成后**彻底移出整个额度池**（同步移除 `accountOrder`、`accountPriority`、`accountPriorityExit` 与 `accountTemporary`），完成日志写入 `subscription.temporary.completed`。未参与账户仅通过「临时加入」建草稿时，在至少填一项条件前不写入 `accountOrder`。
- 兼容迁移：读取旧版 0.3.23–0.3.30 配置时，仅把已在 `accountPriority` 中且含 `weeklyRemainingPercent` 的 `accountTemporary` 条目迁入 `accountPriorityExit`，不再把普通临时加入账户强制推入优先池。
- 达到目标的当前流继续完成；调度在同一请求内重新读取配置，避免重新套用已结束的条件。后台自动激活同时跳过优先账户与临时加入账户。

界面在现有订阅弹窗内显示“新会话预计使用”、两个池、手动上/下移及“恢复自动”按钮，
逐账户可用性、周评分、额度与退出条件；未参与账户独立列出。刷新额度后重新排序，
输入时避免重绘。预览依赖当前额度，不承诺后续发送瞬间一定分配同一账户。

0.3.41（API 页 v24）在额外优先池中单击 ↑ 或 ↓ 移动一位，按住 Shift 点击 ↑ 置顶、点击 ↓ 置底。
只移动选中账户，其他账户相对顺序保持不变。自动保存 `accountPriority`，不改 `accountOrder`、退出条件或会话绑定。
复用到其他项目时须重新审查排序字段、会话绑定与自动保存逻辑。

实现前参考 CLIProxyAPI 的 `sdk/cliproxy/auth/session_affinity_priority_test.go`：
优先账户恢复后不抢回已故障转移的会话，新会话继续服从优先顺序。
复用本项目已有凭据、查询、冷却及 SSE 边界，不引入额外代理进程或全局综合评分。

## API 接入页额度展示与 UTC+8 时区换算

- API 接入首页与订阅 API 配置页通过 `/accounts/usage`（最多 3 并发队列）展示已导入账户的 5 小时额度与周额度剩余百分比、进度条及重置时间；订阅配置页移除 HTTP 代理输入框与冗余说明文案，底层仍兼容既有 `proxyUrl` 配置。
- 页面公共层 `assets/core.js` 按本地时区偏移与 `UTC+8` 差值换算所有重置时间、冷却重试时间与上次更新时间，界面静默显示换算后的时间（不额外标注时区提示）。

## 自动保存（0.3.21，API 页 v18）

- 订阅 API 配置页与外部 API 编辑页不再有“保存”按钮：勾选、排序、临时加入/预设、启用开关、模型可见性立即保存；数字与文字输入防抖 700ms 后保存；点“返回”、关闭弹窗或在表单内回车会立刻把排队的改动存掉。保存串行执行，保存期间的新改动在完成后再存一次。状态显示在弹窗标题下（即将保存 / 正在保存 / 已自动保存 / 未保存：原因）；未保存时点“返回”需确认。
- 0.3.23 起“加入优先池”无需退出条件即可保存；无条件表示保持优先直到手动移除。空退出策略不写入配置。保存响应和额度刷新返回的已完成条件会同步回编辑器，尚未保存的输入保持。
- 外部 API 新建时要等名称、API URL、API Key 都填了才首次保存；之后按返回列表中新出现的 id 更新同一条，避免重复创建。启用状态下模型缺窗口/工具策略时后端会拒绝，页面只显示“未保存：…”，不清空已填内容。
- 自动保存后不整页重绘（避免打断输入）；只有账户状态（冷却/保留/临时完成）变了且焦点不在输入框里才重绘。

## 0.3.26 订阅目录

固定订阅 API 在模型选择器中的前缀为 `Codex/`，官方登录无前缀。名称只在构建展示目录时生成。启用可见模型前须确认精确匹配的官方能力模板，保存成功与当前客户端就绪分开展示。隐藏预载只提供能力，不授予账户池访问权。详见 [模型选择与同步](api-provider-routing.md) 和 [本轮校验](mobile-remote-providers.md)。

## Shale 学习接口（0.3.34）

在同一回环 Broker 增加 /shale/v1/models 和 /shale/v1/responses。它复用现有 SubscriptionApi 和外部 ProviderStore，不启动 Codex 线程，也不改动原生网关的任务、窗口与压缩记录验证。复用其他项目代码前须重新审查各自 docs/design/ 的适用条件。

- 每次启动生成独立的 256 位格式随机凭证（两个 UUID v4，实际随机位 244），和端口一起原子保存到已有私有状态目录的 shale-endpoint.json。仅同一系统用户的可信应用可使用，禁止放入日志、笔记、同步或渲染进程。首个请求以随机 nonce 和双向 HMAC-SHA256 验证端口，后续学习请求使用独立 Bearer。启动器退出后残留文件不能证明服务在线。
- 0.3.36 起目录顶部返回 imageInput，表明本机协议能接收图片，具体识图取决于所选上游模型。可见路由给出标签、来源类别、有效窗口、推理强度和详略能力。请求按当前目录复查，保留原文字格式，用户角色可附 images 数组。仅接受带 MIME 前缀的 PNG、JPEG、WebP Base64 数据 URL，检验文件头，解码后合计上限 20 MiB，每张预估 1024 token。按原顺序重建 input_image。拒绝远端地址、磁盘路径、助手附图和任意额外字段、服务端引用及原生身份。大小先按 HTTP 限额，再按本机 o200k 估计窗口的 90% 限制。所有上游字段由 Broker 重建。
- 订阅分配沿用已勾选池、优先与保留策略。Shale 页标识仅用作独立 session-id 与 prompt_cache_key，不触发开发会话自动继续。外部 API 必须选择其单独路由，不向外部 API 转交该页标识。不模拟 ChatGPT Chat 的计费或客户端身份。
- 合成上游验收可设置 SHALE_TEST_CLIENT 指向 Shale/tests/desktop-agent-plus.mjs 和 SHALE_TEST_APP 指向签名应用可执行文件后运行 cargo test --locked shale_stateless。不要向测试脚本传真实服务配置。

### 订阅流结束（0.3.39）

识别单行 JSON 终态即可停止读取，向下游补齐缺失的 SSE 空行，保留原事件及用量。仅在正常 EOF 时解析没有行尾的最后一条数据。缺失终态、读错误、空闲超时均走失败路径，记录 subscription.stream.interrupted 的 eof、transport 或 idle_timeout，不记录正文或凭据。已交付的输出不重放。其他项目复用前须重新审查 docs/design/，尤其是事件格式和失败语义。

### Shale 函数工具与额度快照（0.3.37）

模型目录顶层的 `functionTools: true` 表示本地协议接受 Responses 函数。具体模型是否支持函数仍取决于上游。只传 `input` 的图文请求保持原行为。工具的发现、授权、执行和中止均由 Shale 掌管，Broker 不运行函数、不发现开发工具，不向其他进程开放执行入口。复用其他项目代码时，须重新审查 `docs/design/` 的适用条件。

- 请求的 `input` 保持为以用户问题结束的图文消息。另传可选的 `tools` 数组，每项为 `type: function`、唯一的 1–64 位 ASCII 字母数字或下划线、连字符名称 `name`、`description`、对象类型的 `parameters` 和可选的 `strict`（默认 false）。拒绝远程 MCP 声明和非函数类型。
- 续轮在顶层 `toolItems` 按顺序发送已声明函数的 `function_call`（call_id、name、arguments）和 `function_call_output`（call_id、output）。标识唯一，输出逐一匹配，最后一项必须为调用结果。可附 `reasoning` 的 encrypted_content 与 summary（summary_text 数组）。不传上游的 id、status 及其他字段。订阅池有工具时会请求返回加密推理内容。
- Broker 将工具声明和记录计入原有窗口预算，并将记录追加到上游 input。模型只发出函数调用时也保持流式事件。工具中间过程不在 Broker 持久化。使用 `cargo test --locked shale_` 检查合成订阅请求、函数事件、结果回放、预算和拒绝路径。
- 流式完成事件保留上游提供的 response.usage，包括 input_tokens、input_tokens_details.cached_tokens、output_tokens。缺少用量时本接口不补估计值。
- 经校验的模型目录顶层 `quotas` 为已保存订阅账号数组。只列出 `label`（订阅账号 N）、可选的 `updatedAt`、`windows`。窗口仅含 `name`、0–100 的 `remaining` 及可选的 `resetsAt`。两个时间均为 Unix 毫秒。池内账号按调度设置顺序优先，其他账号接在后面。序号随成员和排序变化，不能用于账号绑定。
- 目录按本机账号文件名清点，不读取凭据内容，也不查询上游。金额、邮箱、原始账号名和标识均不返回。当前进程已有的用量查询及响应事件可更新内存快照，快照时间仅表示最近一次观测。已过重置时间的窗口和无效百分比省略。若没有可用快照，windows 为空数组，省略 updatedAt，不表示额度为零。该视图不参与调度。
- 正式启动与 --attach-existing 都需取得 launcher 独占锁，--broker-only 仅供隔离 debug 测试。已有进程必须等待下次显式启动新版，不能直接让两个正式 Broker 共用日用目录。
