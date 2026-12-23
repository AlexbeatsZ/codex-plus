# 多 API 与智能 Provider 路由

## 产品边界

API 接入属于 `codex-plus.exe` 的正式功能，不创建独立管理页面或辅助 EXE。仅支持 OpenAI 兼容的 Responses 与 Chat Completions 协议。官方 ChatGPT 登录、账户 vault 和原生账户控制保持独立且同时可用。

个人资料菜单顺序固定为：设置 → API 接入（Lucide `Cable`）→ 切换账户 → 退出登录。注入目标必须由同一菜单容器中的原生“设置”与“退出登录”共同识别；顶部应用菜单即使包含“设置”也不得注入。

API 接入与账户管理共用同一套 Codex 原生化视觉约束：16×16px 菜单图标、低对比灰阶分组面板、12px 弹窗圆角、30px 紧凑按钮、Codex 蓝色主操作以及深浅主题适配。列表项使用组内分隔线，不回退到绿色强调或逐项独立卡片。

## 数据与 bridge

仓库根 `.codex-plus/providers.json` 是版本化数据文件，结构为 provider 列表：

- provider：`id/name/baseUrl/apiKey/protocol/enabled/models`；
- model：`routeId/modelId/displayName/visible/contextWindow?/toolMode?`（toolMode 为 `direct`/`deferred`）；
- `routeId` 由 provider ID 与真实 model ID 的 SHA-256 摘要生成，在编辑和重新发现后保持稳定；不同 API 的相同 model ID 得到不同 routeId；
- API Key 按用户选择明文保存，写入使用同目录临时文件、flush 和原子替换。

renderer 只使用 `/api-providers/list|discover|save|delete|catalog`。`list` 只返回 `hasApiKey`，`catalog` 只返回可见模型描述；两者都不得包含 key。bridge 失败日志只写路由和错误文本，不记录请求 payload。

`discover` 规范化 URL 后在用户填写的精确 base URL 后追加 `/models`，不得自行插入 `/v1`；需要版本前缀的服务由用户在 base URL 中提供。请求使用 Bearer Key。首次发现的模型默认全部可见；重新发现按真实 model ID 保留 alias、visible 和 routeId，新模型默认隐藏。启用的 API 必须至少有一个可见模型。

外部模型发现同时保留真实 ID 和友好名称，名称依次取首个非空字符串 `display_name`、`displayName`、`name`，均无有效值时回退 ID；兼容直接返回字符串 ID 的接口。按 ID 去重和排序，重复项可为尚无友好名称的同一 ID 补充名称。重新发现时，旧名称为空或等于 ID 的条目采用供应方名称；其他已保存名称视为自定义别名保留。`modelId`、`routeId`、可见性规则和实际请求模型 ID 不因名称变化而改变，友好名称随保存进入模型目录。

固定订阅 API 的顺序、凭据策略与原生压缩见 [account-pool.md](account-pool.md)。`ApiIntegrations` 统一所有 API 的列表、模型发现、目录和路由；bridge 使用 `/api-providers/subscription/get|save|discover` 管理固定项，复用外部 API 的模型编辑与 rediscovery 规则。

## 单 broker provider

启动顺序是：`stop → lock → broker → config → launch → inject`。broker 只监听 `127.0.0.1`，只接受 codex-plus 配置的本机 Bearer token，并拒绝 Host 不是 `127.0.0.1`/`localhost`/`::1` 的请求（防 DNS rebinding 网页）。0.3.14 起 token 为首次启动时生成的随机值，保存在 `.codex-plus/broker-token`（0600），之后保持稳定：运行中的 Codex 持有它启动时读到的 token，轮换会让该会话的 API 路由全部 401。从旧版升级时，已在运行、未重启的 Codex（仅 `--attach-existing` 场景）在重启前会对 API 路由报 401。首选稳定端口为 43121，刻意避开 Windows 默认动态客户端端口范围 49152–65535；若该端口仍因普通占用、Windows 保留范围或 WSL mirrored networking/FSE 端口跟踪而无法绑定，必须直接绑定系统分配的空闲本机端口，并在保持该 listener 的同时把实际端口写入 Codex 配置。不能先探测再释放端口，也不能因一个固定端口失败而终止整个接管生命周期。

登录自启会在同一 launcher 进程内反复接管 Codex。每轮受管生命周期结束时必须取消并等待该轮 broker 任务退出、释放 listener，再进入下一轮；仅丢弃 `JoinHandle` 会让服务器继续运行并占住旧端口。

用户级 `config.toml` 只增量维护：

```toml
[model_providers.codex-plus-api]
name = "codex-plus API broker"
base_url = "http://127.0.0.1:43121/v1"
wire_api = "responses"
experimental_bearer_token = "<.codex-plus/broker-token 中的随机值>"
```

以上是首选端口示例；发生回退时 `base_url` 使用本次 broker 实际持有的端口。0.3.8 增量维护顶层 `openai_base_url`，将内置 openai 的模型流量交给受能力值保护的同一 broker；原官方 URL 记录在忽略的 native-gateway.json 中。默认 provider 仅在原为 codex-plus 两个旧 provider 时迁回 openai，其他自定义默认 provider 明确拒绝接管；官方 auth.json、ChatGPT 控制平面、其他 provider 和未知配置保持原样。第一次变更前保留 `config.toml.codex-plus.bak`。

broker 从请求的 `model` 读取 routeId，加载对应 provider 与真实 model ID，替换后并发转发。原生网关与旧 provider 入口共用同一个 `dispatch` 管线（预检 → 订阅/外接解析 → 转发），原生入口不再构造带固定 token 的内部请求。上游返回非 2xx 时，即使请求是 stream，也按 JSON 错误原样给出状态码与有界错误体（最多 1 MB），不能交给 SSE 转换器生成空的 `response.completed`。

请求路径上的模型目录按来源容错：`providers.json` 或 `subscription.json` 任一损坏只撤下它自己的路由并记一次 `integrations.catalog.degraded`，不影响官方模型目录和另一来源；API 编辑器的 `/api-providers/catalog` 仍严格报错，保存前不会用默认值覆盖损坏文件。Responses 上游保持原协议和 SSE；Chat Completions 上游转换输入、非流式响应和流式事件，保留工具调用、推理内容、usage 与错误隔离。不存在、停用或隐藏的 routeId 必须明确失败，绝不回退到其他 API。

## 原生模型目录与路由

登录或切换账户后，桌面端可能在同一窗口替换本地请求客户端。连续两次原生目录探测失败后，心跳会重新查找本地客户端，每分钟最多触发一次这种查找。找到新客户端后立即重新读取原生模型列表，验证成功前继续保留待同步状态。

2026-10-29 手机 Remote 可见性研究见 [mobile-remote-providers.md](mobile-remote-providers.md)。
当前内嵌 CLI `0.165.0-alpha.1.2` 的隔离实测表明，下文历史设计中的 `modelProviders:null`
实际只选默认 provider，`[]` 才表示全部；0.3.8 已修正，并增加原生目录与统一 openai 网关。

注入模型 descriptor 时：

- `model/id` 使用 routeId；
- `displayName` 使用用户 alias；
- `description` 显示 API 名称和真实 model ID。

模型目录和任务请求经过 React runtime 中的真实 `AppServerRequestClient`，不经过冻结的 `window.electronBridge`。注入器必须包装最低层 `enqueueRequest`，完整保留 scheduler 的 options、dispatch 和 trace 参数，并同步更新 `models/list` Query 缓存。预热使用 `prewarmThreadStart → enqueueRequest("thread/start")`，绕过上层 `sendRequest`。

Codex `26.928.2636.0`（Windows）/`26.928.21956`（macOS）已不含旧 `setMessageHandler` host 特征，`app-initial` 的 `Txt` 导出也已对应无关函数。v17 从 React context、hook/ref/useMemo 值的能力形状发现 scope、request client 与 conversation manager，不再依赖组件源代码或压缩变量名。v17 的就绪条件要求本地 manager 和 client 同时存在。v31 起按目录区分，见下文。跨 provider 分支的原生 helper 通过唯一的 `forkConversationFromLatest`/`forkConversationFromTurn`/`readResumeInputs` 合同特征识别；匹配不唯一则禁用该操作并阻止发送，不能猜一个导出调用。

### v31 模型就绪与界面响应

15 秒心跳检查本地客户端、目录加载和真实模型探测结果。全原生目录（含空目录）允许缺少旧式会话管理器，单独报告 `managerReady`。混合或旧式目录仍需本地管理器，跨 provider 事务检查照常执行。远程客户端不能替代本地探测。目录或模型探测重试复用已绑定的本地客户端。

旧版在缺少管理器时，每次心跳都会遍历 React 树并反复读取共享 Signal Graph 绑定，长会话中曾阻塞输入数秒。首次发现按对象和绑定集合去重，每 32 步检查约 4 ms 的时间预算，必要时让出主线程。去重只在本轮生效，以便重试时找到后挂载的绑定。复用到其他项目时需重新核对客户端、管理器和事务边界。


缓存刷新必须先移除 codex-plus 的 `cp-` descriptor 再按当前目录重建，使 alias、visibility、provider 删除立即生效。已删除或隐藏的 routeId 不得被当作未知官方模型透传。不得全局包装 `Response.json`，以免污染无关 HTTP 响应。

v19 在真实 `model/list` 探测成功后直接记录官方模型 ID 与显示名，不依赖 Query 缓存的键形状或 `enqueueRequest` 的返回值。`cp-` 前缀始终保留给 API 路由，旧缓存中的已删除 descriptor 也不得进入官方模型字典。点击只显示官方名称的选项时，应清除持久化的 API 选择并废弃旧预热任务。

安装路由包装时必须清除安装前已经创建的预热任务；原生选择器改变模型时也必须再次清除缓存。之后的普通创建、预热创建和首轮发送都从同一 `enqueueRequest` 包装进入，保证 routeId 与 `codex-plus-api` 同时提交，不能出现 routeId 搭配 `openai` 的混合状态。

创建任务时以原生选择器实际提交的 `model` 为准，同时修正 `modelProvider`：官方模型使用 `openai`，routeId 模型使用目录明确给出的 `nativeProviderId`（网关已配置时均为 `openai`；两个旧 provider 仅用于旧任务兼容），不得用过期的 renderer 选择状态覆盖本次原生选择。`thread/list` 的 `modelProviders` 使用当前原生 CLI 已验证的 `[]` 全 provider 语义，同时原样保留 `sourceKinds`、`archived` 等目录范围参数，不改变原来源及项目范围。

同 provider 的 API→API 切换只覆盖下一次 `turn/start.model`。Codex `26.803.10989.0` 的 provider 在任务 ID 创建时固定：`thread/resume` 不能改变 provider，`thread/shutdown` 已移除，二者都不得用于跨 provider 切换。

`turn/start` 的目标模型只取本次原生请求：优先 `collaborationMode.settings.model`，其次顶层 `model`，与官方 `26.1013.3656.0` 的模型优先级一致。两处均为空时原样发送，让服务端沿用该会话设置；同步兼容入口和真实 client 包装都不得回退到全局 `selectedModel()`、localStorage 或尚未消费的官方点击状态。显式模型仍走同 provider 切换或确认后的跨 provider 历史分支，原生 collaboration 设置、调度参数和历史流程保持完整。模型选择缓存只用于界面状态，不能作为其他会话发送或分支的依据。

跨 provider 发送仅允许空闲或上一轮失败的任务，并采用明确确认的历史分支流程。确认后调用新版原生 helper（scope、hostId、sourceConversationId/model），由它提供原生 resume inputs、历史投影和任务注册；最低层路由同时写入目标 model/provider。必须确认返回 `status=created`、`synchronization.status=complete`，再 `thread/read` 验证 provider，最后才发送到新 threadId、复制原标题并导航。用户取消或任一步失败时恢复选择并阻止发送，保留原任务。v17 不再用裸 `thread/fork` fallback 创建未被 UI 注册的任务。

v21 将跨 provider 迁移提升到原生 manager 的 `executeTurnStart` 事务入口，在原生创建乐观 turn、登记 completion observer 和执行队列之前完成确认、分支和 provider 核对，并用目标会话 ID 同时调用原生事务及其 request。旧版只在 `enqueueRequest("turn/start")` 改 threadId，会让源会话持有永远收不到目标完成事件的 inProgress turn；底层现在只做同 provider 路由，发现漏过的跨 provider 请求则阻发，不能再补做隐式分支。

原生模型选择器还会先发 `thread/settings/update`。跨 provider 的 model/effort 按 hostId 与 threadId 暂存，不把目标路由写进旧 provider 的持久配置；空输入续跑从同一会话暂存恢复目标，不能读取全局选择。分支确认后恢复源会话的原生 model/effort，再在目标会话调用完整原生发送事务；取消或验证失败也恢复源设置，且不创建原生 pending turn。附件、稳定消息 ID、协作模式、调度回调和 trace 原样保留；同 provider 的模型设置仍走官方路径。单会话切换在途时拒绝重复发送，其他会话互不干扰。真实官方应用的 manager 能力需只读核对；mock 事务回归不等于已加载新版或真实生产切换验收。

旧版 `26.810.4967.0` 的 `excludeTurns` 限制不能直接套在新版上：`26.928` 原生普通 fork 为分页历史也会提交 `excludeTurns:true`，并通过自己的 history projection/resume 处理继承内容。保持原生 helper 的历史流程；不要自行添加该字段或靠返回的 turns 是否为空判断持久历史是否丢失。

## 验收不变量

- 密钥不出现在 bridge 返回值、模型目录或日志；renderer 只在用户正在编辑时保留密码输入框中的草稿；
- 两个 API 可同时流式工作，相同真实模型名不会串线；
- 官方裸模型始终归当前官方账户，外接及订阅路由精确隔离；
- API 出错只影响命中的 routeId；
- Codex 重建 target 后三类注入脚本可重复安装且不产生重复菜单项。

手机原生目录、官方凭据补充边界、HTTP/SSE 回退与旧任务显式迁入入口见 [mobile-remote-providers.md](mobile-remote-providers.md)。

0.3.10：外接模型可配置真实上下文窗口并从上游目录读取；保存校验 1024～10000000，清空恢复自动匹配。请求固定部分预算保护与协议能力分工见 mobile-remote-providers.md 的 0.3.10 节。

0.3.11：未匹配官方模型的窗口、外接 Responses 的工具策略必须由用户填写，未配置完整的模型不进入目录、保存时报出缺项；见 mobile-remote-providers.md 的 0.3.11 节。

0.3.13：登录账户额度/Reserve 只按当前 composer 的实际模型隔离；原生 managed 父任务 reviewer 复用已启用订阅池，详见 [quota-routing.md](quota-routing.md)。

0.3.20：客户端按未知模型兜底（工具全部内联）的请求在本机拒绝；上游目录刷新改用 br/gzip 并自行解码，见 mobile-remote-providers.md 的 0.3.20 节。

## 0.3.26 模型名称与可选状态

官方登录显示 `GPT-6.2 Sol`，固定订阅池显示 `Codex/GPT-6.2 Sol`，外接 API 显示 `来源名/模型名`。
数字版本原样保留，GPT 大写，英文后缀首字母大写。其他产品名与自定义别名保留。从 0.3.53 起订阅池的名称规则见下节。菜单选中项优先使用路由 ID，只有文字时先匹配最长完整名称，以兼容附加的推理等级。

原生网关下，编辑器目录决定哪些路由已启用，各客户端未包装的 `model/list`（分页且含隐藏项）决定是否已加载。只有两边都有的路由可见。复用原生描述，禁止把 React 查询缓存、旧注入条目或其他主机的结果当作凭据。保存后立即核对，缺失时按 1 至 15 秒间隔重查，API 接入单独展示等待状态；查询失败或分页循环撤销结果。查询只反映本机目录，无法强制 app-server 从上游刷新。

对显式创建（含预热）、分支、模型设置和发起轮次在原生请求前检查。创建时禁用 provider 模型回退。省略模型时仅用同客户端同任务已知的选择进行检查，保持请求参数原样。目录恢复后允许在原任务重试，永不自动重放消息。最终由网关逐轮检查真实能力。

## 0.3.27 外接 API 一致性

配置读改写使用跨进程文件锁，在阻塞线程完成，拒绝编辑已删除配置。新增返回明确的 providerId。自动保存和发现检查当前编辑页，旧页面回调不得覆盖新页面。并发读取共用目录请求，强制刷新以新序号为准。
请求复用外接 HTTP 客户端，保留转换所需上下文。按实际响应类型处理上游数据，保留错误状态，截断、过滤、损坏或提前断开的流不得报告正常完成。

## 订阅模型别名

0.3.53 起，账户管理、模型测试、对话目录和原生预加载共用订阅模型的 `displayName`。读取配置、处理保存草稿、首次发现和重新发现模型时，空白或等于 ID 的别名按数字版 GPT 型号补全，如 `gpt-6.3-astra` → `GPT-6.3 Astra`。只读操作不改写磁盘。清空输入框后，自动保存会回填默认别名。已有自定义别名逐字保留，包括类似 GPT 型号的写法。对话目录只给订阅别名加 `Codex/` 前缀。官方登录目录与外接 API 保留原有规则。

模型测试中，账户来源及结果标签使用「别名 (真名)」，只有一项时显示该项，均缺失显示「未命名账户」，不回退到邮箱。混选 API 和账户时，共同模型行优先显示匹配的订阅别名与订阅 ID。请求仍按各来源的匹配结果发送真实 ID，账户仍按 `recordId` 区分。

## 模型测试与离线重算

测试入口在 `assets/api-providers.js`，后台任务和原版检测器在 `src/model_test/`，账户测试发送逻辑在 `src/subscription/probe.rs`。这套流程独立于正常对话路由。

- 来源和模型允许空选。默认 1 轮，每轮用 Dubias 随机生成 3 条中文探针，长度各异。同一任务内各来源共享每轮题目。同一来源串行，最多并行 4 个来源。每次最多 64 个来源 × 模型 × 轮次组合。
- 账户默认使用 high，可选 low。使用桌面版配套 Codex CLI 和官方模型模板，每条在独立的临时工作目录与 CODEX_HOME 中构建首轮请求，禁用记忆、项目指令、子代理和搜索。CLI 只连接一次性本机接收端，模型输出不交给 CLI 执行。缺少配套 CLI 或模型模板时，账户测试报错。可以通过 `CODEX_PLUS_CODEX_CLI_PATH` 指定配套 CLI 的绝对路径。
- 0.3.62 起，桌面和 Shale 指纹测试直接发送，不预查实时额度，也不按缓存或保留阈值拦截。测试可能消耗保留额度。上游请求失败时停止该组合并保留已收到的样本。请求绑定明确的 recordId，禁止池内换号。外接 API 走现有的 Responses 或 Chat Completions 转换，仅发送探针和通用模型参数。
- 程序内置 [Dubias 离线检测器](../THIRD_PARTY_NOTICES.md)，需本机可运行 Node.js。启动采样前先解压并检查检测器 SHA-256 和档案一致性。`bank.json` 只保留原始档案的版本和模型元数据，排序、校准、重排参数均由原版 `shared_detector.bin` 提供。当前快照有 88 个模型，构建时间为 2026-12-22T02:55:47.320Z。升级时应一并核对生成器、JS/WASM、检测器和档案。
- 每轮用 `shared-detector-v2` 评分，保留前五项。样本不足或数字序列异常时不推断型号。每次去掉一条再用原版部分样本排名，供观察首选是否敏感。多轮只有超过全部轮次一半才给出汇总首选。所有轮次和各自三次去除结果均一致才标为稳定。库内匹配概率无法证实后端身份或降级。
- `/model-test/start` 异步受理，`/status` 查询任务，关闭弹窗只停止轮询。退出启动器会中断尚未完成的任务。`/history` 只返回任务摘要，`/detail` 和 `/rescore` 按 jobId 读取记录。新记录将题目、完整回答、接口返回型号和诊断结果保存在本机 `.codex-plus/model-test-history.json`，最多 50 次。重算不发模型请求，不覆盖原记录。只有回答预览的旧记录可查看，无法重算。`/model-test/run` 兼容同步调用，界面不会在启动失败后自动补发。

常规验证运行 `cargo test --locked model_test` 和 `npm test`。完整离线复现可设置 `CODEX_PLUS_TEST_CATALOG` 指向包含 Astra 的官方目录 JSON，并设置 `CODEX_PLUS_DUBIAS_FIXTURE` 指向独立保存的手测报告，再运行 `cargo test --locked model_test -- --include-ignored`。测试仅访问本地模拟服务，私有样本不进仓库。
