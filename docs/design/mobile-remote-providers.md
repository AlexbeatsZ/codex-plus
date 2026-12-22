# 手机 Codex 的外接模型与任务可见性

## 范围与状态

2026-10-29 用户确认问题发生在手机 ChatGPT 的 Codex 远程电脑入口：外接 API / 聚合订阅任务
不显示或刷新后消失，同时无法选择这些模型。本文件记录研究与 0.3.8 的原生兼容实现；手机实机验收仍待加载新版后进行。
普通 ChatGPT 聊天的 MCP Connector / Secure MCP Tunnel 不属于这次故障链路。

基线为 main `920870a`；`git pull --ff-only` 已核对最新，Windows 两条远端分支无额外公共功能差异。
本机官方应用为 `26.1023.51421`，内嵌 CLI 为 `0.165.0-alpha.1.2`。
本轮没有重启、热附加或替换正式 launcher，没有修改登录、账户池参与账户或设备配对。

## 当前链路的缺口

- `src/config.rs` 注册 `codex-plus-api` 与 `codex-plus-account-pool` 两个原生自定义 provider。
  顶层默认 provider 保持官方配置，通常为 `openai`。
- `assets/model-routing.js` 在桌面 renderer 中包装 `enqueueRequest`，修改 `thread/list` 参数，
  为 `model/list` 返回值和 Query 缓存追加 `cp-*` 模型，再将创建/发送请求路由到上述 provider。
- 手机不是该 renderer 的另一份页面。桌面 CDP 注入不能保证改变手机请求及其模型目录，
  所以本地模型选择器正常并不等于手机可发现这些模型。
- broker 的 `/v1/models` 返回 OpenAI 兼容 HTTP 目录，但手机 Codex 使用的原生 `model/list`
  没有自动接上该目录；仅向 broker 增加 HTTP endpoint 不能补齐这一层。

0.3.7 有一个可单独复现的协议漂移（0.3.8 已改为 `[]`）：`routeParams("thread/list")` 强制使用
`modelProviders: null`，旧设计把它视为全 provider。当前官方内嵌 CLI 实测不是这个语义。

## 已验证的原生行为

`scripts/verify-native-mobile-providers.mjs` 使用临时 `CODEX_HOME`、本地模型模板、假凭据与
loopback mock HTTP/SSE 服务，不读取真实登录凭据，不发送真实模型请求，也不启动桌面应用。
原生 app-server 实际创建并完成三个不同 provider 的假任务后：

| `thread/list.modelProviders` | 返回的 provider | 个数 |
| --- | --- | --- |
| 省略 | `openai` | 1 |
| `null` | `openai` | 1 |
| `[]` | `openai`、`codex-plus-api`、`codex-plus-account-pool` | 3 |
| `["codex-plus-api"]` | `codex-plus-api` | 1 |

因此旧桌面包装的 `null` 会让自定义 provider 任务被默认过滤。手机的实际 RPC 参数本轮没有抓取，
不能宣称已观测到手机一定发送 `null`；其“刷新后消失”症状与原生默认过滤及社区报告一致。

另做了两个可行性验证：

1. 通过原生 `model_catalog_json` 加载两个假的 `cp-*` 模型，原生 `model/list` 确实返回它们，
   无需 renderer 改写返回值。这验证了主机原生目录的接入点，尚未证明手机选择器会原样展示。
2. 使用顶层 `openai_base_url` 指向隔离 mock，保持任务 provider 为小写 `openai`。
   同一个任务先后用假外接 API route 和假聚合订阅 route 完成两轮，默认 `null` 列表仍能发现它。
   这是前期统一 provider 的协议原型；下文 0.3.8 已将该模式接入生产 broker。

当前 CLI 会拒绝 `[model_providers.openai]`，报 reserved built-in provider ID；不能用覆盖该表
冒充受支持的配置方案。保留小写 `openai` 的原型采用顶层 `openai_base_url`。

执行：

```bash
node scripts/verify-native-mobile-providers.mjs \
  --binary=/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex \
  --catalog=/Users/meta/.codex/models_cache.json
```

Windows 显式传入其官方内嵌 `codex.exe` 与本机目录模板路径；尚未在 Windows 运行此新增探针。
脚本在 finally 中终止自己的隔离 app-server、关闭 mock 并删除临时目录。
当前精确列表断言针对上述 CLI 版本；官方语义改变时应核查协议后更新，不能机械改断言。

## 社区实现与边界

- [openai/codex #24780](https://github.com/openai/codex/issues/24780)：自定义 Responses provider
  任务能在主机执行，手机刷新后不可见，官方 `openai` 任务正常；2026-10-29 查询仍 open。
  这是直接匹配症状的用户报告，不是官方确认所有版本都使用相同过滤代码。
- [openai/codex #36879](https://github.com/openai/codex/issues/36879)：自定义 provider 的模型凭据
  与 ChatGPT 控制平面凭据被混淆，导致 Remote 入口隐藏；本次用户能进入主机，优先级低于任务可见性。
- [cluic/codex-remote-proxy](https://github.com/cluic/codex-remote-proxy)：保持 ChatGPT 登录，
  在本机代理内部切换上游；统一模型流量入口，独立处理控制平面身份，是可复用的架构思路。
  核查源码 `c5110ccc29b440d11ce3936a74f5d7f775892e71` 时，其目标 ID 实际是大写 `OpenAI`，
  并非本机内置的小写 `openai`；它还会在特定配置迁移时改写 rollout/SQLite 的 provider 元数据。
  不能把 README 的“内置身份”表述直接当作当前 CLI 的事实，也不能整包执行其历史修复。
- [CC Switch 的 Codex 投影实现](https://github.com/farion1231/cc-switch/blob/4ed071500b07ba5801be84c96ddb4e03bdf48a2d/src-tauri/src/live/project/codex.rs)：
  把官方登录与第三方推理凭据分别保存，并按凭据形式管理 `requires_openai_auth`；源码同时说明
  provider ID 大小写敏感，`OpenAI` 是合法自定义 ID。可借鉴身份分离，单改该标志不能补齐模型目录或列表过滤。

官方 [Remote connections](https://learn.chatgpt.com/docs/remote-connections) 描述手机使用连接主机的
会话、文件、凭据、权限与工具；没有承诺桌面第三方 renderer 扩展会同步到手机。
当前官方开源 [thread_processor.rs](https://github.com/openai/codex/blob/875a1a78f06731a8ecd20dd45378f61bd9c7701d/codex-rs/app-server/src/request_processors/thread_processor.rs)
也区分空数组与未指定 provider：空数组不设 provider filter，未指定使用当前配置 provider。

## 0.3.8 实现

原生目录与推理共用现有 broker，新增 `/native/<随机能力值>/backend-api/codex` 本机入口。
启动时增量维护顶层 `openai_base_url`；保留小写 `openai` 身份、原有官方认证和两张旧 provider 表。
`.codex-plus/native-gateway.json` 仅保存原始 URL、可选目录路径与本机能力值，不保存 OAuth 或 API Key。
当前官方客户端会省略发往自定义 origin 的 OAuth；网关仅在转发到可信官方端点时只读补充实时登录，
不续期、不改写 auth.json，不把该凭据送到外接 API。已有自定义原始端点不能自动借用官方登录。

`/models` 返回原生模型信息，并在 3 秒内尝试更新官方模板，网络失败保留旧模板。
模板依次采用用户显式目录、上次成功官方目录、本机 models_cache；滤除旧 cp-* 项后追加当前可见模型。

**多版本客户端共用网关（0.3.16）**：官方服务端按 `client_version` 过滤列表，桌面端（0.169）之外，
tunnel-client 的 Codex 桥会从 PATH 拉起另一版本的 `codex app-server`（Mac 上为 Homebrew 0.162.1），
二者读同一 `config.toml`、交替刷新 `/models`。上游刷新失败时必须回退到**同一版本**上次成功的列表
（`.codex-plus/official-models/<client_version>.json`），只有该版本没有快照时才用共享的
`official-models.json`；否则桌面端会拿到旧版本的短列表，日志出现 `Unknown model … fallback model metadata`，
当轮按 272000×95% 窗口并内联全部工具（约 15 万 token），表现为每隔几十分钟反复压缩。失败写
`native.models.refresh_failed`（`served` 为 `version_snapshot` 或 `shared`，只在原因变化时记录）。
订阅“读取模型”使用见过的**最高** `client_version`，不再被最后一个调用方改写。
匹配真实 ID 的模型保留原始能力；外接 ID 带命名空间（如 `vendor/gpt-x`）时按最后一段匹配。
所有 cp-* 禁用 Responses Lite：它提供的 web.run 走 `alpha/search`，属于官方账户，本机路由不得借用。

0.3.9 修正两处能力合成错误（2026-11-02 真实会话证据：新任务首个请求 17 万 token，
官方模型同类请求约 3.5 万；部分新任务窗口被定成 31129，每次工具调用后都压缩，压缩后仍超窗而循环）：

- **订阅 route 保留官方模板的延迟工具加载**（`tool_mode`、`supports_search_tool`、
  `experimental_supported_tools`）。订阅与官方是同一原生后端；强制 `direct` 会把全部 MCP/插件工具
  内联进每次请求，首请求输入量约 5 倍（不能直接换算订阅额度扣减）并很快触发压缩，而压缩无法缩小工具定义。外接 route 仍为 `direct`，
  不支持代码模式和工具搜索的第三方上游不能接收这些工具形态。订阅模型找不到同名模板时
  仍按原生模型处理，沿用首个官方模板，不使用 32K 外接回退。
- **模板不随单次官方刷新收缩**。实测官方 `/models` 在两份列表间切换（一份缺少 gpt-6.x；0.3.16 查明主要来源是两个不同 `client_version` 的客户端交替刷新，见上文），
  旧实现只读最后一次结果，命中缺少的那份时订阅 gpt-6.1-sol 退回 32K。现在每次成功刷新的条目
  按 slug 归档到 `.codex-plus/native-model-templates.json`（最多 200 项），cp-* 依次在本次官方列表、
  显式目录、上次官方目录、归档和 models_cache 中查找能力；返回给调用方的官方列表仍是本次结果。
  `native.models.refreshed` 日志记录查询参数与 slug，用于继续定位切换来源，不含凭据。
  原生会话的窗口在任务创建时确定，已按 31129 创建的旧任务需新开或分支。

真正未知的外接模型仍是 32K / 文本 / 不声明推理档位；配合约 17 万的 direct 工具基线会反复压缩，
需要在外接 API 侧提供真实窗口或减少挂载工具后再使用。

除 `models` 与 `responses` 外，其余原生端点（如 web.run 的 `alpha/search`）原样带查询参数转发到官方
上游，保持网关出现前的官方账户归属；0.3.8 对这些路径返回 404，官方模型的网页搜索因此直接失败。
请求体模型为 cp-* 时明确拒绝，不让外接 API 或订阅借用官方账户。
原生客户端自行管理目录缓存；更改 API 后手机的出现时间取决于官方目录刷新。显式静态目录模式仅启动时更新。
WebSocket 握手返回官方支持的 426，让同一原生会话切换为 HTTP/SSE，避免跨上游复用有状态连接。
zstd 请求有解压上限（0.3.15 起与压缩前同为 128 MiB，`http::BODY_LIMIT`），超限返回 413 并说明原因，压缩格式不支持返回 415，zstd/JSON 损坏返回 400，不能合并成同一条“格式无效”；官方响应及凭据错误原样转发；cp-* 则使用原有精确 API/订阅路由，失效不回退。

普通裸模型归当前官方账户。0.3.13 起，原生 reviewer 仅在同一 thread/session 可确认有效 managed 父渠道时复用已启用订阅池；其他 reviewer 保留当前官方账户。旧 provider 的 reviewer 路由保持既有订阅池规则。
原生 v2 compaction_trigger 和 /responses/compact 通过按 thread-id/session-id 持久化的最后渠道保持归属（`native-thread-routes.json`，0.3.14 起每项带时间戳，90 天未用或超过 5000 项时按最旧裁剪；渠道不变的轮次不重写文件；旧版纯字符串格式照常读取；文件损坏时移到 `.corrupt-<时间>.json` 并按无记录处理，不再让所有原生请求返回 500）。官方流量（`/models`、官方推理与其余原生端点）使用账户池面板配置的代理，与额度查询和订阅池一致；`/models` 刷新日志只在查询参数或 slug 集合变化时记录，订阅“读取模型”使用官方客户端实际发送过的最高 `client_version`（0.3.16 前为最近一次，会被旧版本客户端改写）。
无法核对历史真实模型与渠道时明确失败，不能误用官方账户。

以下分工已落地：

1. **原生模型目录**：从现有官方目录模板与已启用、可见的 API/订阅模型生成受管原生目录，
   保持稳定 routeId、友好名称与真实能力字段。让手机和桌面查询原生 `model/list` 都有结果；
   不能把所有模型盲目复制为相同上下文、工具能力或推理档位。
2. **统一新任务的 provider**：保持小写 `openai`，由现有 broker 承接官方、外接 API 与
   聚合订阅的路由，避免手机默认枚举排除新任务。只将模型流量交给 broker；配对、插件及其他
   ChatGPT 控制平面继续使用原有官方登录。
3. **显式区分实际渠道**：继续用稳定的 `cp-*` routeId 区分同名模型，复用当前启用、可见性、
   已选账户、额度保留与失败边界。官方模型仍应走当前官方账户，不静默消费订阅池；内部 reviewer、
   压缩、Responses Lite/WebSocket 等路径需要单独适配。保持单 launcher、单 broker 和现有面板。
4. **旧任务独立处理**：新任务统一 provider 不会自动修复已存为 `codex-plus-*` 的旧任务。
   现有“API 接入 → 迁移旧任务”面板调用原生完整历史 fork，显式选择旧任务和目标模型后创建 `openai` 分支，
   核对 provider 后导航；原任务保留。不得直接批量 UPDATE 正在使用的 SQLite / rollout，也不得把模型目录修复说成历史迁移完成。
5. **桌面过滤修正**：当前 CLI 应使用 `[]` 表达全 provider，同时原样保留 sourceKinds、archived、
   project/cwd 等范围参数。此项修正桌面请求；手机的新任务由原生网关提供兼容。

此实现同步更新了 api-provider-routing.md / account-pool.md 的 provider 边界；旧 provider 仅保留给旧任务。
若手机只接受固定模型目录或仍单独过滤 routeId，应继续调查官方远程主机协议；本轮没有手机实机验收。

## 验收

- 两个同名模型分属不同外接 API、聚合订阅与官方账户，手机能够区分和选择，broker 命中正确渠道。
- 从手机创建、退出再进入、刷新后任务持续可见；电脑与手机交替续接仍保持 provider 与 route。
- 旧任务完整历史分支在手机可见且能续接；原任务、附件、工具记录与原始会话保持完整。
- 真实手机验证前先跑原生 mock 的官方/API/订阅、压缩、审批和失败路径；不隐式使用真实账户验证。
- Windows 与 Mac 分别验证，源码、构建、文件部署与运行实例更新分别记录。

2026-10-29 Mac 内嵌 CLI 原生 mock 已通过：动态 model/list、同任务三渠道、订阅压缩与续接、旧任务 fork 完整历史、默认列表可见、原任务保留。
脚本 `scripts/verify-native-mobile-gateway.mjs` 由 Rust `native_mobile_gateway_uses_three_channels_and_preserves_fork_history` fixture 调用。
探针的原生客户端使用无已选工作区的假 ChatGPT 身份，绕开独立的实时 HTTPS 工作区发现；broker 保留单独的假实时账户。
不代表真实配对或手机 UI 验收，未使用真实模型请求。

## 0.3.10 请求预算保护与社区实现复核

参考 CC Switch aa379e091b597dbcf19ba6834e417155638f05ef 的 codex_config.rs：匹配官方模型的原生 Responses 路径保留工具能力，转换型 Chat Completions 路径仍采用 direct。窗口显式覆盖必须同时更新 context_window、max_context_window 与 auto_compact_token_limit。这里复用现有 ProviderModel/SaveModel 与模型编辑器，不引入第二套目录配置。

- 外接模型支持 contextWindow；发现读取 context_window/context_length/contextWindow，重新发现保留已存窗口，界面允许填写真实 token 上限或清空。外接无匹配模板时保守使用 32768，不借用不相关旗舰的窗口。未知订阅模型仍沿用首个官方模板：它走同一原生后端，32K 猜测会让 code mode 首请求（实测 3～4 万）立即进入 0.3.9 修复过的压缩循环，并被下方预算保护整体拒绝；Codex 中途曾改为 32K，审查时撤回。修改窗口后的旧任务需重新选择模型或新建/分支，不能宣称旧任务自动恢复。
- 已知订阅与已匹配的 Responses 转发保留延迟工具能力；未知外接及 Chat 转换仍 direct，不能把不支持的协议能力强加给转换器。
- 单 broker 发送前使用 tiktoken-rs 0.12.1 的 o200k 本地估计固定 instructions、tools、system/developer 输入。预算直接取本次目录中该 route 条目的 context_window 与 auto_compact_token_limit（取其与 90% 的较小者），不另算一套窗口；目录不可用时不拦截，交由路由报错。达到阈值时返回本机 400，禁止此次上游发送，包括压缩和旧 provider 入口；重复请求仍本机拒绝。只检查无法靠压缩消除的固定部分，不裁剪用户历史、工具、图片或附件。不记录提示词/凭据，不发送额度探针。
- o200k 对第三方 tokenizer 仅是估计，不是精确计费或总请求预算；图片和可压缩历史不在此检查范围。正常任务仍由官方客户端负责历史压缩。本机保护不能知道旧会话锁定的小窗口，也不能保证阻止所有类型的消耗。
- 模板归档的读取-合并-写入加文件锁，防止两个客户端版本并发刷新丢掉彼此的条目。已知模板的原生压缩点保持原值；仅窗口变化/未知回退时重算 90%。

对照来源：
- https://github.com/farion1231/cc-switch/blob/aa379e091b597dbcf19ba6834e417155638f05ef/src-tauri/src/codex_config.rs （官方能力镜像、协议分类、窗口与压缩阈值同步）
- https://github.com/cluic/codex-remote-proxy/tree/c5110ccc29b440d11ce3936a74f5d7f775892e71 （保留登录身份的本机路由、目录转发、交付不确定时不重放；不是手机界面验收证据）
- https://docs.rs/tiktoken-rs/0.12.1/tiktoken_rs/fn.o200k_base_singleton.html （复用成熟 tokenizer，进程内单例）

验收必须包含：巨型固定工具请求上游计数为零；已知 Responses 的原生 exec 工具、Chat direct；窗口发现/编辑/保存/清空；三渠道同任务、默认列表可见、历史 fork、订阅压缩续接和审批批准/拒绝。手机界面仍需真实设备验收。

## 0.3.11 不替未确定的模型做假设（取代上文的回退规则）

用户要求：codex-plus 不知道的上下文窗口和工具策略，必须由用户配置，不能自行指定。上文 0.3.8～0.3.10 中“外接未知模型 32768”“未知订阅沿用首个官方模板”“匹配官方名的 Responses 转发沿用官方延迟工具”的规则全部作废。

确定来源只有三类，其余一律由用户声明：

| 能力 | 确定来源 | 否则 |
| --- | --- | --- |
| 订阅模型的窗口与工具 | 官方模板（账户自己的 `/models` 或本机见过的官方目录） | 不进入目录；要求在订阅 API 中重新“读取模型” |
| 外接模型窗口 | 匹配官方模板（含 `vendor/model` 末段），或上游目录返回的窗口，或用户填写 | 必须填写 |
| 外接工具策略 | Chat Completions 只能内联（协议事实，固定 direct） | Responses 必须由用户选“延迟加载”或“全部内联”；模型名匹配官方也不代表中转站支持代码模式/工具搜索 |

- `native_gateway::missing_configuration` 是唯一判定点：目录合成、API 保存校验、订阅保存校验、编辑器 `matched` 标记共用它与 `find_template`。
- 未配置完整的 route 不出现在原生目录；旧任务仍引用它时 broker 在本机返回 400（“尚未配置…请求未发送”），任何入口都不发上游。
- 保存时逐个列出缺少的项（如“odd（上下文窗口）”）；取消勾选的模型不要求配置。
- 订阅“读取模型”把账户返回的官方条目写入模板归档，因此正常读取过的订阅模型都是已知的。
- 无匹配模板的 route 只借用模板的字段结构；输入模态降为文本、不声明推理档位（只收窄、不夸大），窗口与工具全部来自用户。用户选“延迟加载”时 `experimental_supported_tools` 为空，不替中转站声明官方实验工具。
- 预算保护直接读取目录条目的窗口和压缩点，不再有 32768 兜底。

升级影响：此前依赖 32K 猜测的外接模型和未声明工具策略的外接 Responses 模型会从模型列表消失，需在 API 接入中补填后保存。

## 0.3.20 上游目录压缩与兜底元数据拦截

用户要求：客户端没有拿到某个路由的工具策略和窗口时，禁止发送，不能先烧掉一次 15～20 万 token 的请求再让人发现。

### 任务按兜底元数据创建

官方客户端在任务创建时从 app-server 内存目录取模型条目，查不到就用 `model_info_from_slug`（`codex-rs/models-manager/src/model_info.rs`）：窗口 272000（×95% = 258400），`tool_mode` 为空（未开 CodeMode 功能时即 Direct），`supports_search_tool=false`，于是所有 MCP/插件工具都内联进每次请求。整个任务都按这份元数据运行，修好目录也不会改变；只能新建或分支。

已观察到的入口（2026-11-22 OMEN）：在订阅 API 中刚加入 `gpt-6.1-sol` 后 20 秒就用它新建任务，renderer 注入的选择器已显示该路由，但 app-server 目录还没刷新到。此外 Codex 在目录 identity 与当前身份不符、或 `/models` 返回 401/403 清空目录时，也会退回不含 `cp-*` 的内置目录。

### 拦截

`request_preflight` 在找到本次目录中的条目后调用 `check_client_metadata`：条目为 `code_mode_only`，请求带非空 `tools` 却没有名为 `exec` 的工具（代码模式唯一的顶层工具，`codex_code_mode::PUBLIC_TOOL_NAME`），就在本机返回 400，提示新建任务或分支，所有入口（原生网关、`/subscription/v1`、旧 provider）都不发上游。

- 依据的是请求实际形态而不是窗口：网关看不到客户端认定的窗口，但能看到工具，兜底的成本也正来自工具。
- 不带工具的请求（压缩、标题等）直接放行；条目为 direct 的路由本就内联工具，不检查。
- 若用户全局开启了 CodeModeOnly 功能，兜底任务也会带 `exec`，此时只剩窗口偏小，不拦截。

### 上游目录刷新

`fetch_official` 曾有两处缺陷，使 OMEN 从 2026-11-20 起没有一次刷新成功、每次 `/models` 都等满超时再回退：

1. 先转发客户端自己的 `Accept-Encoding`（`gzip, deflate, br, zstd`），再用 `RequestBuilder::header` 追加 `identity`。reqwest 的 `header` 是追加，官方于是返回 br，而本项目的 reqwest 未开解压功能，结果报 `invalid JSON`。
2. 只要 identity 时官方目录约 850 KB，经桌面代理实测 5～8 秒，超过 3 秒期限，报 `body failed` 或 `request failed`。

现在用 `insert` 替换为 `br, gzip`（官方忽略 zstd；实测 br 约 51 KB、1.2～2.2 秒，gzip 约 180 KB、2.4～2.7 秒），由 `decode_models_body` 用 `brotli-decompressor` / `flate2` 解码，解码后大小同样受 `BODY_LIMIT` 限制，期限 4 秒。不打开 reqwest 的全局自动解压：其他官方路径原样透传响应体和 `Content-Encoding`。存档与提供给客户端的目录仍是明文 JSON。

排查：`.codex-plus/official-models.json` 的修改时间就是最后一次成功刷新；失败事件 `native.models.refresh_failed` 只在原因变化时记录，不能靠日志条数判断。

## 0.3.24 能力证据不足时拒绝（取代 0.3.20 的放行例外）

旧检查只发现“目录要求 code_mode_only，但实际带工具且没有 exec”，不能证明带 exec 的
客户端已加载能力；目录读取失败直接 Ok，以及无工具请求直接放行，都没有落实用户原要求。
普通官方模型此前还直接透传，完全绕过该检查。

现在普通官方推理与受管路由都在转发前检查：

1. 目录必须可读且包含该模型/受管路由所需能力，失败即本机 400，不尝试上游。
2. 从原生 header / client_metadata 取本任务和本轮身份，只在 broker 自己的 CODEX_HOME
   中按 UUID 找 rollout，不接受客户端传入任意文件路径。核对该轮 task_started 的有效窗口
   和 turn_context 的 model / comp_hash；有能力版本时必须匹配。不能借另一任务、另一轮
   或另一个模型的记录。目录存在不等于客户端已加载。
3. 有效窗口必须匹配目录的基础窗口或最大窗口乘有效比例；比例缺省 95%。原生回退
   258400 且没有可确认能力版本时拒绝，即使带 exec 或根本没有 tools。
4. code_mode_only 与非 exec 内联工具的矛盾仍是独立拒绝条件。不能将合法 direct
   上游内联工具视为回退，也不能只因存在 exec 就认定识别正常。

官方 0.171.0-alpha.13.2 隔离实测：发出第一次模型 HTTP 请求前已有 task_started 与
turn_context。历史 fork 的首轮自动压缩可能发生在 turn_context 落盘之前；明确为
compaction、已有本轮 task_started、窗口匹配目录且不是默认 258400 时，结合已核对工具
策略可确认没有使用标准回退。窗口恰好 258400 却没有能力版本证据时仍拒绝。正常手动压缩
和已记录能力的续接按各自当前轮次验证，不允许标题/压缩借“没有工具”的理由绕过。

证据按 CODEX_HOME + thread + turn 缓存，只存窗口、模型和能力版本，仍在每个请求中与
当前目录比较。首次读取按 1 MiB 分块向前扫描有界尾部（最多 BODY_LIMIT + 1 MiB），跳过
图像/工具大行，只解析相关记录，避免大图片令合法会话永久丢失窗口证据。路径和证据缓存
各最多 5000 项；不改写用户 rollout、模型缓存或正在运行的 app-server。

原生私有 codex-auto-review 使用官方固定模型/策略及临时 runtime，不是用户配置的生成
路由，不套用父生成模型的窗口证明；它的渠道/账户归属仍由已有 reviewer 规则验证。
普通未持久化生成任务或另一个独立 CODEX_HOME 无法复用本 broker 的本地证据，必须拒绝，
不能用无法核对的临时会话绕过。原生探针用显式隔离目录的 sessions 链接共享假会话证据，
不放宽生产查找范围。

### 258k 与本机 Astra

2026-12-01 本机官方成功刷新目录中 gpt-6-astra / gpt-6.2-astra 的 context_window 均为
272000、max_context_window 为 872000、tool_mode 为 code_mode_only、comp_hash 为 3000。
相应会话有效窗口为 258400，存在顶层 exec，未查到 Astra 的 Unknown model 日志。
这不是“258k 就识别失败”的证据。原生 mock 同时覆盖正常 272k 可发送和相同窗口但缺少
能力版本的 exec 请求被拒绝；后两类故障的上游请求计数为零。

按用户要求，精确 258400 的上下文圆环仍直接变红，但文字明确是窗口提醒，不能将已确认
官方能力的 Astra 一刀切封禁。实现与会话隔离见 context-usage.md。

### 0.3.25 订阅切换

Mac 0.177.1 在保存订阅后 14 秒切换已有任务，上一轮有 comp_hash，本轮缺失且没有 exec。
首次加载 /models 时就为当前官方列表中公开的 code_mode_only 模型附带隐藏的 cp-pool 别名。
仅用于客户端能力查询，已配置路由优先，不进入服务端路由表，归档时排除。
仅在其他账户可见或客户端尚未收到的模型仍需刷新。缺少 exec 不能推断历史窗口或消耗。

### 0.3.26 原生目录与本轮证据

Mac 0.177.1 支持旧任务切换已预载但隐藏的路由。旧版关于创建时永久固定能力、必须新建或分支的判断不再适用。原生选择器的可用性检查与命名见 [API 路由](api-provider-routing.md)。订阅必须精确匹配官方 slug，具备正数窗口、有效窗口比例、已知工具策略。有效窗口为 258400 时还要有非空能力版本。缺少这些信息时不能依据模型名字推测、借用相似模板或取消拦截。

普通请求只能使用本轮 turn_id 对应的 task_started 和 turn_context。自动压缩继承历史时，如果只有 task_started 且有效窗口为 258400，无法排除回退，仍然拒绝；非默认窗口仍需与目录及工具策略一致。

0.177.1 的独立手动压缩可能没有 turn_context。若窗口为 258400，只有明确的 manual/standalone_turn、当前带 custom exec、紧邻的上一条记录为成功完成，且同进程已验证同一线程该轮的同一模型、窗口和当前目录能力版本时可继续。中间有设置变更、进程重启丢失验证结果或任一条件缺失均拒绝。连续性判断不写回证据缓存，不用于下一轮。

### 0.3.32 258400 窗口的 PreTurn 自动压缩与同模型分支连续性

0.177.3 / 0.177.4 在上轮结束逼近自动压缩线或新开同模型 side conversation / fork 时，会在写入本轮 `turn_context` 之前发起 `run_pre_sampling_compact`（`compaction.trigger="auto"`、`phase="pre_turn"`）。对于基础窗口本就是 272000（有效 258400）的 `gpt-6.3-astra` / `cp-pool-gpt-6.3-astra`，0.3.26 仅放行 `manual/standalone_turn`、不允许跨越 `thread_settings_applied` 或失败轮次，且强依赖进程内存缓存，导致会话陷入「发消息 → PreTurn 压缩被拒 → 写带 error 的 task_complete → 重试或分叉继续被拒」的死锁。

`client_metadata::verify` 补充以下受限连续性校验（不放宽普通轮次、不放宽跨模型分支）：

1. 仅对 `actual_window == 258400` 且携带 `custom exec` 工具的 `manual/standalone_turn` 与 `auto/pre_turn`（排除 `reason` 为 `model_downshift` / `comp_hash_changed`）生效。
2. 从当前轮 `task_started` 沿磁盘 rollout 反向扫描至最近一次成功的 `task_complete`（`error: null`）：允许跨越 `thread_settings.model`（及 `collaboration_mode.settings.model`）与本次请求完全一致的 `thread_settings_applied` 以及未发生模型/窗口漂移或未写无效 `turn_context` 的失败轮次；任何缺省/异模型设置记录、异窗口或无 `comp_hash` 的中间 `turn_context` 立即中断并拒绝。
3. 直接读取该最近成功轮次自身的 `task_started` 与 `turn_context` 并对照**当前目录**核对模型、258400 窗口与 `comp_hash`，不再因进程重启丢失内存缓存而永久死锁；连续性结果仍不写回本轮 `EVIDENCE` 缓存，压缩完成后的真实采样轮次仍必须校验本轮自己落盘的 `turn_context`。
4. 若本会话尚未有成功轮次且链路未中断，读取第 1 行 `session_meta.forked_from_id`（限 UUID、最多 2 跳），用同样规则在同 `CODEX_HOME/sessions` 下核对**同模型、同 258400 窗口**的父会话最近成功轮次；跨模型/跨窗口分支（如 1050k 切到 272k）继续拒绝。

### 0.3.33 原生身份与压缩连续性

请求头 `thread-id`、头部与正文中的 `x-codex-turn-metadata` 和正文 `client_metadata.thread_id/turn_id` 可按字段互补。重复字段冲突在本地拒绝。普通生成缺少有效任务或轮次 UUID 时不得写入渠道记录，不把 session-id 当作轮次证据。继续核对该任务本轮的持久化能力记录，独立 reviewer 沿用原规则。

258400 窗口下从同模型成功轮次恢复压缩时，中间失败轮次若已记录能力版本也须与当前目录一致。尾部扫描没有覆盖完整子会话或未找到当前轮起点时，不得据此断言子会话没有成功轮次并借用父会话。

### 分页会话重试时的压缩连续性

原生客户端重试可能创建新分段，且在写入本轮 `turn_context` 前先请求压缩。对同一会话的分页记录，按 `history_base.thread_id` 精确定位前段，验证会话 ID、字节截止位置和排他序号，只扫描被继承的前缀。每条链最多回溯 32 段，共用扫描预算。缺失分段、边界不符、循环引用或成功轮次证据不全均拒绝。不能把一个文件的窗口和另一个文件的能力记录拼成同一轮。

仅当最近的设置明确选中请求模型，且目录中的官方模型与其对应订阅别名在窗口、能力版本、工具策略和压缩上限等字段一致时，允许在同一会话中核对别名切换前的成功轮次。普通生成、跨模型分支和实际请求路由均沿用原有校验。

桌面端 V2 自动压缩可能没有工具列表。仅对 `compaction` 请求的 `auto / pre_turn / context_limit` 组合，且输入最后一项为 `compaction_trigger`、工具列表为空或省略、目录策略为 `code_mode_only` 时，允许核对本轮显式模型设置和同一会话的完整历史能力记录。仍要求窗口及版本匹配，不能借用父会话或缓存为本轮生成证据。非空工具列表仍需包含 `custom exec`。

### 0.3.43 分页会话续写

Mac 桌面内嵌 0.179.0-alpha.5.1 的分页会话中止后续写时，原文件仍在，新轮次可写到 `rollout-…-<thread>_<uuid>.jsonl`。后一个 UUID 只是文件后缀。不能按任务永久缓存单一路径，也不能只选最新文件。

- 从 sessions 下新到旧查找原文件和分段，分段还需首行 session_meta.id 匹配任务。按 turn_id 确认本轮，窗口和能力不得跨文件拼接。各候选共享尾部扫描字节上限，仍只缓存已验证的本轮记录。
- 压缩连续性从本轮所在文件核对。history_base 指向本线程表示之前还有历史，不得因本段没有成功轮次而借用父线程。普通分支的 history_base 指向 forked_from_id 时保留既有核对条件。
- 复用到其他项目时要重新审查 docs/design/，核实客户端版本、会话身份和历史引用语义。
