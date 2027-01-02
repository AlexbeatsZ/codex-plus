# Goal

`codex-plus` 是面向 Windows 与 macOS 官方 OpenAI Codex/ChatGPT 桌面应用的跨平台启动器；OMEN 与 ROG 分别维护独立发布分支，每台仍只有一个启动入口。显式启动时，它必须确保仓库内 tool-only MCP 的 Secure MCP Tunnel managed runtime 可用、受控关闭旧 Codex/launcher、启动本机多 API broker、增量核对 provider 配置、带 CDP 参数重新启动官方应用，并把账户与 API 界面注入左下角个人资料菜单。Windows 与 Mac 的 local-tools 可同时在线；既支持为每台机器分配独立的 Tunnel ID（Windows `codex-chat-local-tools-win` 与 macOS `codex-chat-local-tools-mac`）在 ChatGPT 侧同时作为两个独立 Connector 挂载，也支持在共享/跨机器场景下通过 `windows_*` / `mac_*` 工具语义路由与 SSH `host-rpc` 协同，不增加 UI 选择器。

产品包含账户列表、异步额度、`auth.json` 导入、网页登录、账户切换/删除，多个 OpenAI 兼容 API、模型发现/别名/可见性和智能 provider 路由，以及 `local-tools/` MCP sidecar。不得增加独立管理页面、第二个产品可执行文件或其他 `codex-ppp` 功能。

# Current State

- 0.3.70 Shale 订阅请求等待响应头、正文前导及后续分片时不设空闲时限。保留真实错误、EOF 与客户端取消。其他入口策略不变。见 docs/design/account-pool.md。

- 0.3.69 在 Codex 与 Shale 共用的订阅池中被动检查 GPT-6.3 Astra 的 top_p，异常账号退出额度池。输出前自动换号，输出后不重放，Codex 在对应轮次末尾标记。包含 Shale 匿名路由诊断。见 docs/design/account-pool.md。下次显式启动加载。

- 0.3.68 为 Shale 学习接口（`/shale/v1/models` 与 `/shale/v1/responses`）新增 `developerInput`、`orderedInput` 与 `turnState` 能力：支持有序 `items`（含 `role: "developer"` 静态系统提示词与跨轮交错工具调用/结果/图片）、允许极短或空 `instructions` 以避免 GPT-6.2+ 顶层 `instructions` 排在 `input` 之后导致缓存失效，并透传内部 `turnId` 复用上游 `x-codex-turn-state` 粘性路由头（不外发自定义头，兼容旧版 `input`/`toolItems` 请求）。下次显式启动加载。

- 0.3.67 模型指纹测试允许 1–2 条有效样本输出 `PARTIAL` 排序与原始分；新增鉴权桥接接口 `/shale/v1/accounts`（供 Shale 账户管理页管理账户池、顺位、小组、模型、保留额度、临时加入、重置卡、Astra 快测、别名/删除与导入，显式屏蔽重启 Codex 的切号和网页登录）。见 `docs/design/account-pool.md`。下次显式启动加载。

- 0.3.66 为 Shale 桥接（`/shale/v1/model-test`）新增 Astra 快测能力（`astraCheck` 与覆盖全部已保存账户的 `astraAccounts`），复用 `/accounts/astra-check` 并对返回状态与错误做白名单清洗。下次显式启动加载。

- 0.3.65 回退 0.3.64 的桌面端 Chat 模式桥（`Chat/GPT-6.2 Instant`），Shale 与 CDP 注入恢复至 0.3.63 状态。下次显式启动加载。

- 0.3.63 Astra 快测覆盖全部已保存账户，不受 `gpt-6.3-astra` 勾选、账户池参与状态或额度保留阈值影响。普通指纹测试仍按所选模型校验分配。下次显式启动加载。

## 版本与部署

- 2026-12-23 OMEN 渠道源码 0.3.62-omen，正式入口版本以本机 .codex-plus/release.json 为准。

- 用户要求自 2026-12-18 起每次 codex-plus 更新均全平台发布。Mac base、Windows ROG、Windows OMEN 使用相同基础版本，各自构建、发布 GitHub Release 并核对固定入口和 release.json。保留运行中的会话，分别报告发布、部署和进程加载状态。受阻的渠道须明确列出。见 docs/design/host-releases.md。

- 0.3.62 指纹测试和 Astra 快测取消额度预查与保留阈值限制，正常对话不变。见 docs/design/account-pool.md。下次显式启动加载。

- 0.3.61 快测只显示 top_p、音频结果与 HTTP 状态，区分流内拒绝。下次显式启动加载。

- 0.3.60 账户管理支持单账户及批量 Astra 快测、右侧移动菜单，指纹测试显示额度查询失败原因。见 docs/design/account-pool.md。下次显式启动加载。

- 0.3.59 账户管理共用「模型」选择器，单选、多选和「仅限所选」按模型限制调度，优先级和绑定仅在符合分配的账户间生效。见 docs/design/account-pool.md。下次显式启动加载。

- 0.3.58 撤销 0.3.57 的音频专用换号逻辑。音频输入被拒时按普通上游错误返回。见 docs/design/account-pool.md。下次显式启动加载。

- 0.3.56 Shale 额度、测试和历史统一读当前账户别名，无别名时沿用编号。原始账户记录和身份不返回。

- 0.3.55 为 Shale 提供匿名模型指纹测试、后台进度和历史重算，共用同一 BridgeService。见 docs/design/account-pool.md。

- 0.3.54 模型测试采用独立 CLI 采样和内置 Dubias 检测器，逐条检查账户额度，支持后台多轮测试和离线重算。需配套桌面 CLI 和 Node.js。见 docs/design/api-provider-routing.md。保留会话至下次显式启动。

- 0.3.53 订阅模型统一从账户管理的 `displayName` 取得别名，默认如 `GPT-6.3 Astra`，留空恢复默认，模型测试的来源显示「别名 (真名)」。包含模型测试、回答账户提示与临时时间段。见 docs/design/api-provider-routing.md、account-pool.md。需显式启动新版。

- 0.3.52 统一「账户管理」、左下角「用量浮层」与「API 接入」界面交互与深/浅色视觉（`assets/renderer.js` v28、`assets/api-providers.js` v31）：第一层双紧凑额度块内置进度条与单行重置时间、展开去除重复进度条并直出保留额度；补齐未参与/越界黄色虚影，关闭临时开关自动归位；布尔项统一为 Switch、行内二次确认替代 `window.confirm`；加宽用量浮层防截断；API 接入订阅配置直接收口跳转「账户管理」。三端需显式启动新版。

- 0.3.51 账户管理 UI 改为拖动式调度，临时账户在详情中编辑并按原位置恢复，5h/周额度与重置时间常态显示。合并 `75b0595`、`b4e6185`，保留 0.3.50 的活跃对话均衡调度。三端需显式启动新版。

- 0.3.50 自动小组先选活跃对话少的账户，同负载再看周评分。近 10 分钟绑定和在途请求去重计数，保留会话亲和与手动顺位。详见 docs/design/account-pool.md。需显式启动新版。

- 0.3.49 合并 PR #2/#3/#4（修复桌面端 0.179.0 RPC Proxy 致模型菜单缺失、输入框 `a6kU.o` 限制列表致切回聚合模型发送键变灰及 API 概览优先顺序），删除“共享状态未知”等共享字样；重构单页「账户管理」排版（收起态单行 + 铅笔重命名 + 紧凑 5h/周条 + `⋯` 菜单，展开左右两栏详情，底部固定导入/登录）；后端与界面升级为「顺序表（`poolSlots`）+ 多自动小组 + 统一条件流转（含 5h 剩余阈值与自定义回退目标）」。见 `docs/design/account-pool.md`、`docs/design/account-switch-lifecycle.md`、`docs/design/quota-routing.md`。未重启的进程需显式启动新版。

- 0.3.48 将「账户管理」弹窗整合为单页统一视图（取消双标签页）：同一页面直接完成账户别名重命名、切换/删除、额度与重置卡管理、聚合 Codex 开关、优先池（含 Shift 置顶/置底）/自动分配池/未参与分组、临时加入、保留额度与模型配置并自动保存（`/accounts/list` 一并返回聚合快照，异步额度局部更新不打断输入与滚动）。见 `docs/design/account-switch-lifecycle.md`。未重启的进程需显式启动新版。

- 0.3.47 修复 `assets/quota-routing.js`（v4）探测尚未加载的异步 Rspack 模块 ID（如 `Eklu`）导致 `require.c` 永久缓存 `TypeError` 并触发 `AppRoutes` 错误边界（「ChatGPT 遇到了问题」）的崩溃问题。见 `docs/design/quota-routing.md`。未重启的进程需显式启动新版。

- 0.3.46 「账户管理」弹窗新增「账户列表 / 聚合 Codex」标签，可直接管理多账户聚合路由（优先池、自动分配、临时加入、保留额度、模型与自动保存，切页/关闭自动 flush），同时 `auth.json` 导入支持多文件批量选择、预校验与部分失败保留重试。见 `docs/design/account-switch-lifecycle.md`。未重启的进程需显式启动新版。

- 0.3.45 新增账户别名（`.codex-plus/account-aliases.json`，切换账户弹窗 SVG 铅笔原地重命名，显示 `别名 (真名)` 并同步至订阅池）及左下角原生「用量」圆环浮层全部账号额度分段视图（`当前` / `全部 · N`，记忆标签、悬停看真名与 UTC+8 重置时间）。见 `docs/design/account-switch-lifecycle.md`。未重启的进程需显式启动新版。

- 0.3.44 订阅自动激活共用原开关，含已勾选的空闲登录账户。5h/周独立判断，两次查询确认重置时间随时钟推迟才发送，一条可启动两种计时。见 docs/design/account-pool.md。Mac 单次实测已确认，常驻需显式启动新版。

- 0.3.43 原生能力校验按轮次查找分页续写记录。分段后缀不是任务 ID，中止后原文件可能仍存在。见 docs/design/mobile-remote-providers.md。已运行的网关需下次显式启动新版才生效。

- 0.3.42 模型路由 v31 对全原生目录单独报告 managerReady，修复每 15 秒重新遍历 React 树导致的卡顿。Mac 当前窗口仅热修就绪判断，重载可能恢复旧逻辑，完整实现需启动新 launcher。见 docs/design/api-provider-routing.md。

- 0.3.41 额外优先池按住 Shift 点击 ↑ 置顶、↓ 置底，普通点击移动一位。见 docs/design/account-pool.md。未重启的进程需显式启动新版。

- 0.3.40 Mac base 修复新版模型选择器内的会话累计与 258k 圆环。当前 Mac 页面已单独热更新，旧 launcher 重注入可能覆盖，显式启动新版后持久生效。见 docs/design/context-usage.md。复用代码前须重新审查目标项目的组件结构和会话边界。

- 0.3.39 Mac base 补齐订阅流终态空行，异常断流可查 subscription.stream.interrupted。仅下次显式启动加载，当前会话不重启。见 docs/design/account-pool.md。

- 0.3.38 Mac base 订阅池新增子代理首次选号参考父绑定、同批首请求最多等待 12 秒和同账户同轮次路由状态复用。保留原始工具与缓存键。显式启动后用 subscription.cache.prefix 和 subscription.cache.child_usage 观察真实命中和等待开销。复用代码前须重新审查 docs/design/ 的适用条件。

- 0.3.37 Mac base 的 Shale 模型目录声明 functionTools，允许 Shale 在工具轮传入函数声明及成对调用记录。工具执行与权限归 Shale。模型目录的 quotas 只列已保存账号的匿名本地快照，时间采用 Unix 毫秒。回归用 cargo test --locked shale_。Mac 固定入口已原位更新并验签，未重启现有进程。下次显式启动 codex-plus 才加载新版。复用其他项目代码前须重新审查 docs/design/ 的适用条件。

- 0.3.36 Mac base 支持 Shale 学习请求中的图片。模型目录返回 imageInput，学习接口只允许用户消息附带 PNG、JPEG 或 WebP 数据，按请求限制 20 MiB。与 Shale 0.2.29 签名实包、模拟上游联调通过。旧进程需用户显式启动新版后才会切换。
- 0.3.35 Mac base 逐账户显示共享额度提示。常规用量接口可能省略该字段，仅当前账户可用桌面端已加载、同席位的用量提示补充。显示信息不参与调度。复用其他项目代码时须重新审查 `docs/design/` 的适用条件。

- 0.3.34 Mac base 新增 Shale 文本学习接口，复用订阅池、会话绑定与外部模型。新进程启动后才生成专属 shale-endpoint.json。见 docs/design/account-pool.md 和 cargo test --locked shale_stateless。生产订阅回答未实测。

- 0.3.33 自动继续 v4 拆分 Chat 与 Codex。Chat 只在可见聊天检测到生成、限额阻断及解除后尝试原生提交。Codex 分页检查末轮并在发送前复核。网关合并互补标识，拒绝冲突、缺失和压缩能力版本漂移。复用外部代码前重新审查 `docs/design/` 的适用条件。Windows 构建与安装分开，保留正在运行的入口。

- 0.3.32 修复 258400 窗口模型（如 `gpt-6.3-astra` / 订阅池 `cp-pool-gpt-6.3-astra`）触发 `PreTurn` 自动压缩（`auto/pre_turn`）与同模型 side conversation / fork 首轮压缩时因本轮尚未落盘 `turn_context` 而死锁报错的问题（`src/native_gateway/client_metadata.rs`；支持从磁盘 rollout 追溯最近成功轮次与同模型 `forked_from_id` 父会话并按当前目录重验 `comp_hash`，普通轮次与跨模型分支仍严格拦截；详见 `docs/design/mobile-remote-providers.md` 0.3.32 节）。
- 0.3.31 将「临时加入」与「额外优先池」彻底拆分为两个正交维度：优先池退出条件独立存于 `accountPriorityExit`（达标仅恢复自动分配池），「临时加入」回归 `accountTemporary`（支持 5h/周本次使用百分比、分钟数与下次 5h/周刷新预设，达标彻底移出额度池），支持**优先临时加入**与**不优先临时加入**两种组合（`assets/api-providers.js` v22、`src/subscription/`）。
- 0.3.30 修复 0.177.3 Signal Graph 作用域节点无 `.get()` 导致 `requestClient("local")` 未绑定、订阅池 `503`（`subscription_reserve_busy` / `subscription_quota_unknown`）未被自动继续识别与登记，以及保留阈值设为 `0%` 时仍在最后 5% 误触发单并发限制（`assets/model-routing.js` v30、`assets/auto-continue.js` v3、`src/broker.rs`、`src/subscription/`）。
- 0.3.29 修复实机 `0.177.3` Composer 模型选择器 11 层嵌套导致「自动继续」按钮未挂载及无 `ConversationManager` 时无法续跑的问题（`assets/auto-continue.js` v2 跨出 `absolute`/`@container` 层挂载并兼容 `requestClient` `thread/read` + `turn/start`）。
- 0.3.28 修复新版 Signal Graph / `webview.asar` 下登录额度与 API/订阅池发送隔离（`assets/quota-routing.js` v3 动态发现模块，双引擎兼容）；新增按具体卡片绑定的自动使用重置卡调度（`src/automation.rs` + `assets/renderer.js` v18，5h/周耗尽分开勾选、到期前 5 分钟保底强制用、用一次自动取消、幂等去重）；新增模型选择器旁单任务「自动继续」开关（`assets/auto-continue.js`，额度恢复或自动用卡后自动发送续跑文案）。
- 0.3.27 修复保留窗口遗漏、缓存过期与同批事件覆盖，接近阈值时限制同机并发。外接 API 按提供方 ID 更新，跨进程串行写入。网页版托管 MCP 默认使用目标用户主目录，安装目录仅定位组件。运行 `--ensure-local-tools` 单独连接 MCP，不重启桌面。独立 stdio 保留显式根。复用其他项目代码时，先重新审查 `docs/design/` 的适用条件和边界。

- 0.3.26 保留隐藏预载，仅在原生 model/list 确认路由后显示并允许选择，发送前再次核对本轮能力。官方 GPT-6.3 Astra、订阅池 Codex/GPT-6.3 Astra、外接 来源/模型。未确认继续本地拒绝，不自动重发。

- 公共源码 `main` 为 0.3.69（内嵌 local-tools 0.3.4）；OMEN/ROG 渠道见下方部署记录；OMEN/ROG 渠道为 `codex/omen` / `codex/rog`，发布身份 `<版本>-omen` / `<版本>-rog`，边界见 `docs/design/host-releases.md`。Mac 使用公共 base 版。各端固定入口的实际来源以各自 `.codex-plus/release.json` 为准；文件部署不等于运行实例已加载，须用户显式启动新版 codex-plus。
- 0.3.24（2026-12-01，Mac base 已文件发布）：目录失败改为拒绝；普通官方、订阅和外接模型转发前核对本轮 rollout 的实际窗口、模型与 `comp_hash`，补上带 `exec` / 无工具的回退漏网。258400 时上下文圆环本身变红，不增加图标；这只是窗口提醒，不能单凭数值断定回退。本机官方 Astra 目录当前为 272000（有效 258400）、`code_mode_only`、`comp_hash=3000`，已确认的同窗模型仍正常发送。详见 `docs/design/mobile-remote-providers.md` 0.3.24 节；Mac 正式入口已固定证书签名并原子替换，Release `v0.3.24` 已上传（实现源码 ef31eb0）；launcher 80325 / ChatGPT 80330 / Tunnel 99599 未重启，需下次显式启动加载。Windows 本次未更新。
- 2026-11-23 Mac 源码已迁到 `/Users/meta/Developer/codex-plus`；local-tools 0.3.2 的跨机 Mac 默认根已同步更新，Mac runtime 已在新物理目录重建并通过真实工具调用。仅重载 MCP，不中断当前 Codex/launcher；旧项目兼容链接已按用户授权退役；当前官方 GUI 的活动路径缓存需正常退出后另行收尾。OMEN 已迁 `C:/Users/Meta/source/repos/codex-plus`，跨机 OMEN 默认根同步切换；ROG 默认路由已随授权迁移切到 source/repos/codex-plus；设备实际切换与重启验收由 ROG 目录迁移任务记录。
- 0.3.23（2026-11-26）：订阅账户改为额外优先池 + 自动分配池。`accountOrder` 仍仅保存用户明确授权参与的账户；`accountPriority` 手动排序，自动池按周剩余百分比 / 距重置天数排序，5h 仅作可用性检查。默认会话绑定优先，`forcePriority` 才覆盖已有绑定；绑定记录在 `subscription-affinity.json`（30 天 / 4096 项）。优先目标完成恢复自动分配，5h 耗尽仅暂停；兼容旧临时条件。现有弹窗 API v19 显示新会话目标、双池、周评分和折叠退出/保留设置。详见 `docs/design/account-pool.md`。已三端文件部署并上传 `v0.3.23` / `v0.3.23-rog` / `v0.3.23-omen`，进程未重启；Windows 来源分别为 ROG d95ae18 / OMEN 39864b8，Mac 为 4dde8fc。发布验收记录见当月日志。
- 0.3.22（2026-11-26，Mac base）：`spawn_agent` 子代理（`x-openai-subagent: collab_spawn`）跟随父任务的 cp-* 渠道；订阅池父任务优先用池内同一模型，否则用父渠道。此前父模型显式传官方 slug，子代理全部落到登录账户。已部署 Mac 固定入口并上传 Release `v0.3.22`（固定证书签名）。Windows 渠道同日在 ROG 构建并文件部署：ROG 0.3.22-rog（`abd800b`，`v0.3.22-rog`）、OMEN 0.3.22-omen（`8d39e96`，`v0.3.22-omen`）。三端进程均未重启。详见 `docs/design/quota-routing.md`“spawn_agent 子代理”。
- 0.3.21（2026-11-25，Mac base）：账户弹窗不切换账户即可查看每个账户的 credits 余额与额度重置卡，并可两步确认直接使用（官方 `wham/rate-limit-reset-credits` 与 `/consume`，用该账户自己的 vault 凭据）；订阅 API 与外部 API 配置改为自动保存，去掉保存按钮。详见 `docs/design/account-switch-lifecycle.md`、`docs/design/account-pool.md`“自动保存”。已部署 Mac 固定入口并上传 Release `v0.3.21`（`022bca5`，固定证书签名）。Windows 渠道同日在 ROG 构建并文件部署：ROG 0.3.21-rog（`03499f0`，`v0.3.21-rog`，16,221,184 字节）、OMEN 0.3.21-omen（`668ba7c`，`v0.3.21-omen`，16,222,208 字节）。三端进程均未重启；OMEN 旧运行映像在 `C:\Users\Meta\AppData\Local\Temp\.agents\codex-plus-0321\previous\`。
- 0.3.20（2026-11-22）：原生网关在本机拒绝“客户端按未知模型兜底”的请求。判据是目录条目为 `code_mode_only`，请求却带工具而没有 `exec`；这类请求的窗口固定为 258k、工具全部内联，每次 15～20 万 token。上游 `/models` 刷新改为 `Accept-Encoding: br, gzip` 并自行解码，修复 OMEN 自 11-20 起没有一次成功的问题（原因是 invalid JSON 和 8 秒的明文目录超时）。详见 `docs/design/mobile-remote-providers.md` 的 0.3.20 节。
- 0.3.20 已三端文件部署并上传 Release（2026-11-22）：Mac 0.3.20（`421ea33`，`v0.3.20`，固定证书签名）；ROG 0.3.20-rog（`6cbe931`，`v0.3.20-rog`，16,096,256 字节）与 OMEN 0.3.20-omen（`9a30b97`，`v0.3.20-omen`，16,097,792 字节）均在 ROG 构建。三端进程均未重启；两台 Windows 的旧运行映像在各机 `C:\Users\Meta\AppData\Local\Temp\.agents\codex-plus-0320\running-previous-codex-plus.exe`。
- 0.3.19（2026-11-19）：订阅 API「临时加入」新增按时间维度控制退出——支持自定义有效时间 `durationMinutes`（1–43200 分钟，到期即 `now >= started_at + duration_minutes * 60`）及两个互斥预设按钮「直到下一次 5h 额度刷新为止」（`untilReset: "short"`）与「直到下一次周额度刷新为止」（`untilReset: "long"`）；支持仅设时间、仅设 5h/周用量百分比或组合使用（任一条件先到即移出）；仅设 `durationMinutes` 且无保留/百分比/刷新预设时请求前只校验本地时钟，不阻塞 `/usage`。前端 [api-providers.js](assets/api-providers.js) 升至 v17。
- 0.3.19 已三端文件部署并上传 Release（2026-11-19）：Mac 0.3.19（`bf740dd`，`v0.3.19`，`6925265` 字节 tar.gz）；ROG 0.3.19-rog（`c9b87b5`，`v0.3.19-rog`，`16040960` 字节，SHA256 `96828404CD38E80528CB706D549ECA2606004CDECD79D1FA87E86B04816DF8DB`）、OMEN 0.3.19-omen（`f2a4af7`，`v0.3.19-omen`，`16040448` 字节，SHA256 `76D13A3A0FF03B0DF152DD6FEB80CB32FFBFA4750F60784D1DA44B50F9C61020`）均在 ROG 构建，三端包均已上传 GitHub Releases。三端运行中进程均未重启（Mac `codex-plus` 561 / `tunnel-client` 45315 / `ChatGPT` 80166；ROG `codex-plus` 14356 / `tunnel-client` 33032；OMEN `codex-plus` 43884 / `tunnel-client` 10472；OMEN 旧运行映像移至 `C:\Users\Meta\AppData\Local\Temp\.agents\codex-plus-0319-omen\running-previous-codex-plus.exe`，ROG 未被占用的旧映像已直接删除），OMEN 仓库原有 15 项源码修改原样保留；文件替换需用户下次显式启动新版 `codex-plus` 后生效。
- 0.3.18（2026-11-19）：订阅 API 新增“临时加入”功能（设定 5h / 周本次允许使用的百分比，持久化 `.codex-plus/subscription-temporary.json`，支持跨重置累计；在检查/响应头/SSE/刷新时检测到累计消耗达标后自动移出 `accountOrder` 与 `accountTemporary`，当前流继续完成且不重放，后台 5h 自动激活跳过临时账户）；“API 接入”首页与订阅配置页直接展示账户 5h/周用量额度并支持刷/重试；移除前端 HTTP 代理输入框与冗长说明文字（后端保留 `proxyUrl` 兼容）；`assets/core.js` 按电脑时区偏移静默换算所有前端时间到 `UTC+8` 显示。
- 0.3.18 已三端文件部署并上传 Release（2026-11-19）：Mac 0.3.18（`006d33b`，`v0.3.18`）；ROG 0.3.18-rog（`68ed17d`，`v0.3.18-rog`，`15996416` 字节，SHA256 `FD7E06F5D672F34E78BF0E6C57EA35D3F97885A06514D91597D9D7EE7B9AF9C1`）、OMEN 0.3.18-omen（`e516c59`，`v0.3.18-omen`，`15996416` 字节，SHA256 `06864CC0EF064589DF09D99E58161BED12BE60629331CBD1AB0F54D86CF9E0E0`）均在 ROG 构建，三端包均已上传 GitHub Releases。三端运行中进程均未重启（Mac `codex-plus` 561 / `tunnel-client` 45315 / `ChatGPT` 80166；ROG `codex-plus` 14356 / `tunnel-client` 33032；OMEN `codex-plus` 7112 / `tunnel-client` 10472；Windows 旧运行映像分别移至 `C:\Users\Meta\AppData\Local\Temp\.agents\codex-plus-0318\running-previous-codex-plus.exe` 与 `C:\Users\Meta\AppData\Local\Temp\.agents\codex-plus-0318-omen\running-previous-codex-plus.exe`），OMEN 仓库原有 15 项源码修改原样保留；文件替换需用户下次显式启动新版 `codex-plus` 后生效。
- 0.3.17 已三端文件部署并上传 Release（2026-11-19）：Mac 0.3.17（91de64b，经一次性 gui/501 LaunchAgent 签名，身份不变）；ROG 0.3.17-rog（5e5e0c9）、OMEN 0.3.17-omen（4499257）均在 ROG 构建。三端 launcher 未重启（ROG 14356、OMEN 20380 仍为旧映像，旧映像在各机 `C:\Users\Meta\AppData\Local\Temp\.agents\codex-plus-0317*\running-previous-codex-plus.exe`）；但三端 tunnel runtime 已按新逻辑手动重建（无 Codex 桥；ROG 须在 Session 1 用一次性 Interactive 计划任务 connect，经 SSH 拉起的 runtime 会随会话结束），OMEN `models_cache.json` 随即恢复为桌面 0.169.1 写入、`cp-pool` 6.2 为 500000 窗口与 `code_mode_only`。
- 0.3.17（2026-11-19）从源头关闭 tunnel-client 内置 Codex 桥：`runtimes connect` 环境带 `TUNNEL_CLIENT_CODEX_APP_SERVER_CMD=codex-plus-disabled-codex-bridge`，已 ready 但仍挂着 `codex app-server` 的 runtime 会被停止重建。根因：桥拉起的 PATH 旧版 CLI（OMEN Scoop 0.149.0、ROG Scoop 0.144.5、Mac Homebrew 0.162.1）以自身版本覆写共享 `~/.codex/models_cache.json`，桌面 app-server 判定版本不符丢弃缓存，6.x 与 `cp-pool-*` 走未知模型回退（258400 窗口、工具全部内联，首轮约 18 万 token）。0.3.16 的网关版本快照不能覆盖这一路径。
- 0.3.16 已三端文件部署并上传 Release（2026-11-18）：Mac 0.3.16（ca5d22d，签名身份不变）；ROG 0.3.16-rog（57455f7）、OMEN 0.3.16-omen（9e53c17）均在 ROG 构建，OMEN 只替换 EXE（local-tools 自 0.3.14 无改动）。三端运行中的 launcher 未重启，需用户显式启动新版生效；Windows 旧映像在各机 `C:\Users\Meta\AppData\Local\Temp\.agents\codex-plus-0316\running-previous-codex-plus.exe`。三端都存在多版本客户端：Mac Homebrew 0.162.1、ROG Scoop 0.144.5 与 0.167.0、OMEN 0.149.0，与桌面 0.169.0 交替刷新。
- 0.3.16（2026-11-18）修复“反复压缩上下文”：原生网关上游 `/models` 刷新失败时按 `client_version` 回退到同版本上次成功的列表（`.codex-plus/official-models/<版本>.json`），不再把 tunnel-client 拉起的旧版 codex 的短列表发给桌面端；订阅发现用见过的最高版本；local-tools 启动前清理未被 runtime 管理器登记的残留 `tunnel-client run`。
- 0.3.15（2026-11-17，仅 Mac）把本机请求体上限（压缩前后）由 32 MiB 提到 128 MiB，原生网关的解码错误按“过大/压缩格式/zstd/JSON”分别返回 413/415/400 并写 `native.request.decode_failed` 日志，不再一律显示“原生模型请求格式无效”。
- 0.3.14（2026-11-14）是架构整理与缺陷修复版：新增 `layout`（仓库路径与 `.env.local`）、`net`（代理策略与 client 缓存）、`store`（JSON 状态文件）、`http`（响应与回环 Host 校验）模块和 `assets/core.js`（页面脚本公共层，单一菜单 observer）。修复 CDP 心跳误判、CDP 失联不结束、桌面 helper 被误杀、流式请求吞掉上游错误、原生路由文件损坏导致全部 500、官方流量忽略账户池代理等。broker 与桌面 helper 改用随机令牌并校验 Host。详细见 `docs/log/2026-11.md`。
- 0.3.14 已完成三端文件部署及 GitHub Release 上传（2026-11-14）：Mac 为 0.3.14（源码 c556598），ROG 为 0.3.14-rog（61699a0），OMEN 为 0.3.14-omen（efed103）。OMEN 同步了 `local-tools/src/desktop-mcp.ts`、`local-tools/scripts/desktop-helper.mjs` 及对应 dist 产物，兼容旧固定标记和新版端点令牌。OMEN 原有 13 处修改保留，新增的两个客户端源码差异对应本次文件部署。各端固定入口来源以 `.codex-plus/release.json` 为准，当前会话保留。
- 0.3.13 及以前的逐版本历史见 `docs/log/`，以及 git 历史中 0.3.14 之前的 AGENTS.md。

- 2026-12-12 Windows Tunnel 固定构建 0.0.13 的 `no-console.2` 组件，保留两层隐藏控制台并固定原生 process 模式。两台 Windows 的 tmux.exe 指向 psmux，旧版探测成功但创建会话失败。构建入口 `local-tools/scripts/build-windows-tunnel-client.py`，详见 `docs/design/local-tools-lifecycle.md`。启动器仅在启动时检查连接，持续重连尚未实现。

## 环境

- Windows 11 + Microsoft Store `OpenAI.Codex`（进程名 `ChatGPT.exe`，须经 `IApplicationActivationManager` 以 AUMID 激活）；macOS 26 Apple Silicon，官方应用 `/Applications/ChatGPT.app`。
- 持久状态全部在仓库根 `.codex-plus/`（Git 忽略）：`accounts/`、`providers.json`、`subscription.json`、`native-gateway.json`、`native-thread-routes.json`、`broker-token`、`desktop-endpoint.json`、`codex-plus.log`（8 MB 轮转到 `.log.1`）等。
- Windows 自启：`HKCU\...\Run\CodexPlus` = `target\release\codex-plus.exe --login-startup`；macOS 自启：LaunchAgent `com.codex-plus.launcher`（`ProcessType=Interactive`、`AbandonProcessGroup=true`），二进制须用 `macos/sign.sh` 的稳定证书身份签名。
- 双机独立 Tunnel：Windows alias `codex-chat-local-tools-win` / `tunnel_6a971ae4c9c0819192f1a813a4120a88`，macOS alias `codex-chat-local-tools-mac` / `tunnel_6a9e8895ebd48191bfdfcae0aed40153`，均关联默认工作区与 `Xia`；ID 以 Platform 页显示值为准。Tunnel key 与可选 `TUNNEL_HTTP_PROXY` 只在忽略的 `local-tools/.env.local`。
- 原生网关已接管 `~/.codex/config.toml` 的 `openai_base_url`（指向本机 broker 的能力值 URL）；launcher 不在运行时，终端 CLI、IDE 扩展等读同一配置的官方客户端无法连接，恢复入口目前只有手动删除该行（见 Active Work）。

## 已实现

- 单启动器生命周期（stop → lock → broker → config → launch → inject，常驻重新接管）、CDP bridge 与注入、账户 vault（席位级 recordId）、逐账户额度、未登录入口、网页登录。
- 多 API CRUD、模型发现、单 broker、Responses/Chat Completions 转换、原生 openai 网关与手机 Remote 兼容目录、订阅账户池（顺序、保留阈值、临时加入达量自动退出、凭据续期、自动激活）、原生 reviewer 归属、登录额度与 API 发送隔离、上下文 Token 浮窗、PDF 预览 CMap、desktop helper 与 local-tools MCP、前端额度展示与 UTC+8 时间换算。

# Active Work

- 0.3.28 待用户显式启动新版 Mac 验收：登录耗尽时外接 API/订阅池可发送、重置卡按卡独立勾选 5h/周耗尽自动使用（含到期前 5 分钟保底提示）、模型选择器旁单任务「自动继续」开关与恢复续跑。Windows 真实限额中断与恢复待验收。
- 0.3.26 Mac 待用户显式启动新版验收选择器名称、同步提示和原任务恢复。当前桌面会话未重启，未产生真实推理。

- 0.3.24 待验收：用户显式启动后，258400 的圆环直接变红，悬停提示不把正常 Astra 误判成回退；窗口/能力版本不匹配、目录或本轮证据不可得时请求在本机拒绝。无持久 rollout 的临时生成请求和独立 CODEX_HOME 不能复用生产 broker；独立 native reviewer 仍保持自身固定策略。

- 0.3.23 待验收：显式启动新版后检查双池分组、周评分、新会话预计账户，已有会话绑定、强制优先、5h 暂停与优先目标完成恢复自动。升级前旧会话没有账户绑定记录，首次经过新版成功发送后才建立；不从历史猜测账户。真实上游缓存收益需自然观察。

- 0.3.22 待验收：显式启动新版后，在订阅池任务中让模型 spawn 子代理，`.codex-plus/native-thread-routes.json` 里子线程应记为 `cp-pool-*`，登录账户额度不再随子代理下降。
- 0.3.21 待验收：显式启动新版后，账户弹窗每行显示余额与“重置卡 N 张”，非当前账户也能展开并使用重置卡（不触发切换）；API 接入里改动订阅账户/模型后标题下显示“已自动保存”，关闭弹窗不丢改动。三端均需用户显式启动新版后生效。
- 0.3.20 待验收：显式启动新版后，`.codex-plus/official-models.json` 的修改时间应随刷新更新，日志不再出现成串 `native.models.refresh_failed`；在兜底任务（如 2026-11-22 的 Shale 任务）中发送，应看到“请求未发送…请新建任务”的提示，且没有上游消耗。
- 0.3.19 待验收：用户显式启动新版后验证临时加入（5h/周额度百分比、自定义分钟数、直到下一次 5h/周额度刷新预设）自动退出、API 接入页额度展示及精简界面与 UTC+8 时间显示。

- 0.3.14 发布后各端需显式启动新版 codex-plus；从旧版升级时运行中的 Codex 会在重启后读到新的 broker 令牌。待自然观察：日志不再出现 `injection.models.pending` 误翻转与成串 `injection.target.waiting`。
- 0.3.13 实机验收待用户显式启动新版：登录额度耗尽时选择有额度的外接 API 或订阅池模型，发送一条真实消息，切回官方模型确认限制恢复。
- 订阅 API 勾选框显示修复、普通 PDF/LaTeX 预览、未登录页按钮的目视验收仍待用户在新版界面确认。
- 待决策：原生网关缺少“停用/还原 `openai_base_url`”入口（launcher 不运行时其他官方客户端不可用）。
- OMEN 源码工作树仍在 3725a65，包含原有 13 处修改和本次同步的两个桌面客户端文件。后续整合完整源码时须一起处理这 15 处差异，当前发布 EXE 的来源为 efed103。
- `subscription::quota` 有偶发失败的测试（2026-11-22 omen 又出现 `temporary_account_tracks_baseline_and_retires_when_usage_limit_reached`，6 次复现 1 次）：2026-11-19 在 ROG 整套 `cargo test` 中两次各挂一个不同用例（`quota_events_stop_future_requests_without_replaying_delivered_output`、`reset_requeries_and_saved_threshold_changes_take_effect_without_cooldown`），单独连跑 5 次与随后整套重跑均通过，疑为并发共享状态或计时；待查。2026-11-26 Mac 又见 `discovery_renews_once_after_401_and_preserves_model_settings` 偶发失败一次。
- 0.3.17 待验收：各端 launcher 启动新版后 `local_tools.runtime.ready` 首次应记 `codexBridgeStopped: true`，之后 tunnel-client 名下不再有 `codex app-server`，`~/.codex/models_cache.json` 的 `client_version` 只出现桌面端版本，app-server 日志不再有 `Unknown model … fallback model metadata`。
- 本次 OMEN/ROG 的旧映像均位于各机 `C:\Users\Meta\AppData\Local\Temp\.agents\codex-plus-0314\running-previous-codex-plus.exe`，由当前 launcher 持有，待进程自然退出后清理。ROG 更早的占用映像仍见 `...\.agents\codex-plus-upgrade-20261001\`。

# Build / Run / Test

- 修改原生目录/能力拦截后，在常规测试之外设置 `CODEX_PLUS_NATIVE_BIN=<官方内嵌 codex 路径>` 运行 `cargo test --locked`，以启用真实原生客户端的 mock 回归（正常 272k、未知模型、无版本 exec、三渠道、分支、压缩和审批）。全程假凭据、本机 mock，不发真实推理。

- 订阅路由真实验收：`node scripts/verify-account-pool.mjs --binary=target/account-pool-build/debug/codex-plus --auth-dir=.codex-plus/accounts --model=<可用模型> --proxy=<HTTP代理> --app-server=<官方codex可执行文件>`；脚本只运行隔离 broker/app-server，临时凭据在 finally 清理，切勿改成生产 CODEX_HOME。无重启候选构建显式使用 `--target-dir target/account-pool-build`，签名也明确该候选路径，不调用替换正式入口的 release 脚本。

- 隔离 broker：debug 构建的 `codex-plus --broker-only [--test-config]`（必须设置隔离的 `CODEX_PLUS_STATE_DIR` 与 `CODEX_HOME`）在 stdout 打印 `{"brokerPort","brokerToken"}`；`verify-native-auto-review.mjs` / `verify-native-pool-compaction.mjs` 需通过环境变量 `CODEX_PLUS_BROKER_TOKEN` 传入该令牌。
- 修改 `assets/` 页面脚本时，测试须先 `eval` `assets/core.js`；CDP 注入顺序为 bridge → core → 其余脚本。

- PDF 预览修改额外执行 `node --test tests/pdf-preview.test.mjs`，并按 `docs/design/pdf-preview-cmaps.md` 用官方应用自己的 PDF.js 做实际渲染验证；TeX 编译成功不能替代预览验收。
```powershell
npm install
npm run local-tools:install
npm run local-tools:build
cargo fmt --all -- --check
cargo test
npm test
npm run check
npm run local-tools:test
cargo build --release
```

正常启动：`target\release\codex-plus.exe`。

macOS 构建、签名与部署（**必须先签名**，否则已授予的 TCC 权限会随 cdhash 变化失效）：

```bash
bash macos/release.sh                # 构建 + 签名一步到位；macOS 上用它代替 cargo build --release
npm run macos:test                   # 原生签名、幂等与发布失败恢复集成测试
bash macos/sign.sh                   # 只签名；幂等，已用目标身份签过就跳过
bash macos/install.sh                # 部署 LaunchAgent（内部也会调用 sign.sh）
open "macos/Codex Plus.app"          # 显式启动；启动前会自动补一次签名
launchctl kickstart "gui/$UID/com.codex-plus.launcher"   # 经 launchd 启动/重启
```

判断签名身份**只能看 `codesign -d -r-`**：adhoc 签名下 `codesign --verify --strict` 同样报
valid，分不出身份对不对。未签名启动时日志会记一条 `launcher.signature.unstable`。

Windows 登录自启：`target\release\codex-plus.exe --login-startup`。该模式等待用户打开官方 Codex，不主动拉起应用。

开发时仅附加现有 9229 CDP、不重启 Codex：`target\release\codex-plus.exe --attach-existing`。若普通启动已回退到动态端口，使用 `target\release\codex-plus.exe --attach-existing-port=<实际端口>`。
普通启动优先使用 9229；若该地址不可绑定，会在日志 `launcher.debug_port.selected` 中记录实际回退端口。`--attach-existing` 仍只表示附加开发者显式启动的 9229 实例。

# Durable Lessons

- 258400 不总是未知模型：2026-12-01 本机官方 Astra 的基础窗口本来就是 272000，且实际会话带 `comp_hash=3000`、使用顶层 `exec`。判定应比较本轮实际窗口/能力版本与目录；不能按数值一刀切。原生 0.171.0-alpha.13.2 在请求前已落盘 task_started/turn_context；首轮历史压缩可能只有 task_started，258k 且缺少版本时必须拒绝，不能借别轮证据。

- 原生目录给 cp-* 合成的模型条目决定官方客户端如何组装请求：`tool_mode=direct` / `supports_search_tool=false` 会把全部 MCP/插件工具内联进每次请求（本机约 14 万 token），窗口小于该基线时压缩永远无效、每次工具调用都压缩。排查“新任务也压缩”先看 rollout 的 `token_count.model_context_window` 与首个请求 `input_tokens`，再对照 `~/.codex/models_cache.json` 中该 slug 的条目，不要先怀疑会话串话。官方 `/models` 会在不同列表间切换，能力模板不能只依赖最后一次刷新。
- Mac 内嵌 0.177.1 支持原任务按轮切换模型。前端缓存可能包含自己补出的条目，不能作为客户端已加载能力的证据。须通过原始请求读取各 client 的 model/list，且该查询不会强制刷新上游目录。向上游转发时，reqwest `RequestBuilder::header` 是追加不是替换，覆盖客户端头必须先改 `HeaderMap`（`insert`）；本项目 reqwest 未开解压功能，任何需要解析的上游响应都要显式声明并自行解码编码。
- Windows 发布构建必须在固定项目源码根目录执行，可另设 Cargo target-dir；不要把临时 worktree 构建的二进制部署后再删除 worktree。`desktop_codex_task` 等运行路径仍使用编译期 `CARGO_MANIFEST_DIR`，仅账户状态发现能从正式 target 路径反推仓库根；它不能保证所有模块都不依赖编译目录。
- macOS 不能直接在登录任务的固定入口上编译后再补签：这会给登录/手动启动留下 adhoc 身份窗口，签名失败时还会丢失旧入口。先在隔离 target 构建，再签名并同文件系统原子替换；Cargo 的实际 artifact 路径必须作为签名输入，避免 `--target` 构建后误签旧产物。详见 `docs/design/macos-release.md`。
- CDP 心跳必须要求回包：macOS 睡眠唤醒后旧 WebSocket 可以长期保持 `ESTABLISHED` 却不再处理消息（发送队列与对端接收队列持续增长）。单向写入式 `Runtime.evaluate` 心跳永远拿不到失效信号，watchdog 也就永不重连，UI 会永久卡在加载态。心跳要记录命令 id 并等待同 id 回包，超时即丢弃连接重新发现 target；socket 写入同样要有上限，否则对端停止读取写满缓冲后连失活检测都运行不到。页面侧请求还需要自己的兜底超时，并在脚本重新注入时让上一轮挂起的请求立即失败。
- **`codesign --verify --strict` 通过 ≠ 签名身份正确。** 每次 `cargo build --release` 重新链接都会把已有签名换成链接器的 adhoc 签名，此时 `--verify` 依然报 valid（adhoc 签名自洽），但 designated requirement 已经退回 `cdhash H"..."`，TCC 授权随即失效。判断"是否还是目标身份"**只能看 `codesign -d -r-`** 的 `designated` 行，或比 `codesign -dvv` 的 `Authority`。构建后不签名 = 白干，且症状会延迟到下一次权限请求才暴露。
- **签名的失效是"静默且延迟"的，必须主动把它暴露出来。** 破坏签名的动作（一次重新链接）与症状出现（下一次 TCC 权限请求）之间隔着很久，靠人记住"构建后要签名"不可靠。三层兜底缺一不可：构建入口把构建与签名绑在一起（`macos/release.sh`，取代裸 `cargo build --release`）；每条启动路径在拉起二进制前补签（`Codex Plus.app` 的脚本，幂等）；运行时对自身 requirement 做自检并写 `launcher.signature.unstable` 告警。凡是"某一步必须记得做、否则很久以后才出问题"的流程，都该照这个思路处理，而不是只写在文档里。
- 监听端口的释放滞后于进程退出：`stop_existing_runtime` 等到 PID 消失后立刻 bind 首选端口仍可能拿到 `AddrInUse`，单次 bind 就回退会让"首选端口"这个约定静默失效（`--attach-existing`、文档、脚本都按 9229 写死）。这类首选端口的选择必须**只对 `AddrInUse` 做有界重试**，其他错误立即回退，并把实际尝试次数写进日志，否则问题在下游才以"端口莫名其妙变了"的形式出现。
- **adhoc 签名的程序，其 TCC 授权绑在 cdhash 上，重新编译即失效。** 未签名 / adhoc / linker-signed 的 Mach-O，designated requirement 就是 `cdhash H"<整文件哈希>"`；`cargo build --release` 一跑哈希就变，tccd 认为换了程序，于是重新索要权限。此时"已在系统设置里允许过"完全无效——那条记录绑的是旧二进制，开关确实是开的，但管的不是现在跑的这个。自签证书 + 固定 identifier 后 requirement 变成 `identifier "..." and certificate leaf = H"<证书 SHA-1>"`，与文件内容无关，重新编译不再影响授权。因此任何需要 TCC 权限（屏幕录制、辅助功能、输入监控、蓝牙）的自构建程序，都必须在**每次构建之后**签名，只在部署脚本里签一次不够。判别方法：看 tccd 日志有没有 `Failed to match existing code requirement` 并列出两个 cdhash。另注意 launcher 直接 `spawn` 官方应用时，官方应用触发的权限请求会被归责到 launcher，弹窗显示的是 launcher 的名字，不要被名字误导。详见 `~/.agents/knowledge/macos-tcc-permissions.md`。
- `launchctl bootout`（以及作业自然退出）会按 `AbandonProcessGroup` 清理同一进程组的剩余进程，缺省为 false。实测对照：缺省时子进程随作业被杀，设为 `true` 时存活。因此 macOS launcher 的 plist 必须显式 `AbandonProcessGroup=true`，否则“helper 杀掉父 launcher 后继续完成切换事务”的设计必然失败；同理，任何依赖 `launchctl` 重启 launcher 的部署都会连带重启它拉起的官方应用，需要改用 `--attach-existing` 热更新。核对部署是否生效要看**已安装**的 plist，而不是仓库里的安装脚本。

- OpenAI Secure MCP Tunnel 为 1-to-1 Connector 模型：ChatGPT Web/Desktop 将每个 Tunnel ID 视为一个独立的 Connector。如果多台机器接入同一个 Tunnel ID，OpenAI 控制平面会进行负载均衡/随机分流。要让 ChatGPT 同时清晰显示并调用 Windows 与 Mac 的工具，必须在 OpenAI Platform 为两台机器创建独立的 Tunnel ID，并在 ChatGPT 中分别添加连接器。
- Tunnel ID 必须以 Platform Tunnels 页实际显示值为准，不能从截图或转述手工重打后直接写入默认值。2026-09-07 的 macOS ID 曾把 `...e8895...` 误记成 `...e6895...`，表现为 runtime 本地 health/ready 正常但 control plane 持续 `401 tunnel_use_forbidden`。
- Windows OpenSSH 服务运行在 Session 0：通过 SSH 或服务账户启动 Windows GUI 应用或 `codex-plus` 接管进程时，进程会落在非交互的 Session 0 中无界面运行；而登录用户的桌面属于 Session 1。当用户在桌面上再次启动应用时，Session 1 普通权限无法终止 Session 0 的高权限/隔离进程，导致报 `0x80070005 拒绝访问` 或 `无法停止旧 Codex/codex-plus 实例`。严禁通过后台 SSH 启动长期托管的 GUI 接管进程，调试 Windows 桌面应用必须确保在 Session 1 下运行。
- OpenAI Tunnel 的工作区（Workspace）权限边界：在 OpenAI Platform 创建 Tunnel 时，必须确保该 Tunnel 勾选的工作区涵盖了生成 `OPENAI_API_KEY`（或 `CONTROL_PLANE_API_KEY`）的所在工作区。如果 Tunnel 仅分配给子工作区（如 Business 工作区 `Xia`），而 API Key 是在默认/个人工作区派生的，`tunnel-client` 在 control-plane 长轮询时会报 `401 tunnel_use_forbidden: Access denied: caller does not have permission to use this tunnel`。多环境使用的 Tunnel 应在后台编辑页面同时勾选关联默认工作区与目标工作区。
- A shared Tunnel can dispatch requests to either online runtime, so the runtime that receives an MCP call must never be treated as the user's intended host. Host-sensitive tools need an explicit semantic target and must route to that host locally or over SSH; keeping only generic local tools makes simultaneous Windows/Mac runtimes nondeterministic.

- Codex 顶部“编辑”菜单与个人资料菜单都可能包含文字为“设置”的 `role=menuitem`；账户/API 注入不能仅匹配该文字，必须要求同一直接父容器还包含原生“退出登录”。
- Codex `26.803.5235.0` 的个人资料菜单项外层是 `flex flex-col`；图标和标签直接作为外层子节点会换行。自定义内容必须放进一个 `w-full` 的横向内层，且实际菜单项高度应约为 30px。
- Codex `26.803.5235.0` 的原生菜单图标视觉尺寸是 16px；`UsersRound` 在 20px 时比相邻图标明显抢眼。账户/API 弹窗应复用低对比灰阶分组、组内分隔线和 30px 控件，强调色跟随当前 Codex 蓝色，不使用旧版绿色后台卡片风格。
- 2026-08-08 的 usage 响应中 `credits.balance` 是字符串；把它固定反序列化为浮点数会导致整个额度响应失败。
- Microsoft Store 包名是 `OpenAI.Codex`，但可执行文件和任务管理器进程仍为 `ChatGPT.exe`；进程判断必须同时核对名称和 OpenAI 安装路径。
- Codex 自定义 provider 只接受 Responses wire API；Chat Completions 必须由本机 broker 转换。多个上游不能通过改顶层 `model_provider` 共存，必须用 routeId 在单一 `codex-plus-api` provider 内分发。
- 模型目录显示 alias，但实际 `model` 必须保留稳定 routeId；描述中再显示 API 名称与真实 model ID，避免不同 API 的同名模型冲突。
- Codex `26.803.5235.0` 的 `window.electronBridge` 不可扩展，且模型目录与任务请求绕开 window dispatch，直接走 React host runtime 中的 `AppServerRequestClient`。必须包装该 client，并刷新 `models/list` Query 缓存；bridge/window dispatch/Response patch 只能作为兼容补充，不能作为完成依据。
- `AppServerRequestClient.prewarmThreadStart` 不调用 `sendRequest`，而是直接进入 `enqueueRequest`。provider 路由必须包装 `enqueueRequest`，并在安装及模型选择改变时清除旧预热任务；否则 routeId 会和默认 `openai` provider 组合，直到 ChatGPT 账户校验时报“不支持该模型”。
- Codex `26.810.4967.0` 会把 `~/.codex/sessions` 与状态库同步到本地任务目录；临时侧会话的 `ephemeral` 身份只保存在运行时集合，状态库没有对应列，重启后可能重新表现为普通用户条目。清理时必须按明确来源/会话身份筛选并同时处理 rollout、`state_5.sqlite`、`session_index.jsonl` 与 `local_thread_catalog`，不能按翻译项目目录删除正常任务；`thread/list.modelProviders` 的 null/[] 必须按当前原生版本验证，0.165 已确认 [] 才表示全 provider。
- Codex `26.803.10989.0` 已移除 `thread/shutdown`，且 `thread/unsubscribe` 后用不同 `modelProvider` 调用 `thread/resume` 仍返回原 provider；provider 在任务创建时固定。保留历史并跨 provider 的受支持入口是 `thread/fork`：必须先征得用户确认，同时提交目标 model/provider，读取并验证新任务后才发送和导航；失败时原任务不变并阻止发送。
- Codex `26.810.4967.0` 的原生 `fork-conversation-from-latest` 最终调用普通 `thread/fork` 时不传 `excludeTurns`；`excludeTurns: true` 只用于 side conversation。跨 provider 完整历史分支的直接 fallback 同样必须省略该字段。
- 删除账户必须在 vault 锁内重新读取实时 account ID；当前账户只禁用 UI 不够。网页登录必须先把当前实时凭据保存到 vault，再移走 `auth.json`，并在新 launcher 中捕获新登录凭据；启动失败时恢复旧文件。
- ChatGPT Business 的 `tokens.account_id` / `chatgpt_account_id` 是工作区级标识，不是席位身份；同一工作区的两个用户会共享它。vault 唯一键、当前账户判断、切换与删除必须使用工作区 ID 加 `chatgpt_account_user_id` 派生的席位级 `recordId`，额度请求头才继续使用原工作区 ID。
- 当前 app bundle 主世界存在会遮蔽裸 `String`/`Function` 的同名绑定；注入脚本需要显式使用 `window` 原生构造器或从函数字面量捕获 `toString`，否则实机动态模块扫描会失败而测试环境仍通过。
- Windows 上旧 Codex PID 已退出并不保证其 CDP 监听端口立即可重新绑定；2026-08-09 实测 9229 可残留为 Owner PID 已不存在、HTTP 拒绝/超时但 bind 返回 `WSAEADDRINUSE (10048)` 的失效 listener。启动就绪判断必须以本机 bind/CDP target 为准，不能只等待 PID；遇到占用应回退端口，不能继续把“spawn 成功”当作可注入。
- WSL mirrored networking 的 FSE/PortTracker 会跟踪 Linux 连接使用的 Windows 动态客户端端口；2026-08-14 实测 Ubuntu 1080 代理遗留的 `CLOSE-WAIT` 对端 57321 会让 Windows host 对无普通监听进程的 `127.0.0.1:57321` 绑定返回 `WSAEACCES (10013)`。本机服务首选端口应避开默认动态范围，且仍需在任何 bind 错误时直接绑定并持有端口 0 listener，再把实际端口传给消费者。
- Windows `HKCU Run` 无法区分登录触发与用户双击；登录启动命令必须显式带 `--login-startup`。等待模式不提前启动 broker 或修改配置，检测到官方 Codex 后再复用 `stop → lock → broker → config → launch → inject`，避免登录时弹出应用，同时保留官方快捷方式与无参数 EXE 的接管能力。
- `Path::canonicalize()` 在 Windows 可返回 `\\?\C:\...`；写入 `tunnel-client` 的 stdio 命令前必须去掉 extended-length 前缀并改成正斜杠，否则会形成无效的 `//?/C:/...` PowerShell 路径。
- 仓库内嵌的 `local-tools/scripts/tunnel-client.ps1` 必须先切换到组件根目录再执行客户端；managed runtime 元数据保存相对 `profile-dir`，若沿用调用者工作目录，运行实例虽健康但 `status` 会误报 profile missing。
- release 主程序使用 Windows GUI 子系统并不意味着其后代控制台进程也会自动隐藏；无父控制台时，未设置创建标志的 `powershell.exe` 仍会自行创建可见窗口。所有内部 `Command` 都应走统一后台构造器，并在 Windows 设置 `CREATE_NO_WINDOW`。
- Windows Internet Settings 中启用本地代理不代表 Go `tunnel-client` 会自动使用它；若 control-plane 日志显示直连解析地址超时而浏览器可访问 OpenAI，应通过忽略的 `.env.local` 设置 `TUNNEL_HTTP_PROXY`。启动器和维护 wrapper 都只在子进程范围映射为 `HTTPS_PROXY`，MCP 启动脚本必须在运行 Node 前清除该变量，避免 `run_command` 意外继承。
- Tunnel 的 `/healthz`、`/readyz` 和 `doctor` 不能证明 stdio MCP 正在及时响应；当前客户端会明确跳过 stdio MCP probe。共享 stdio 连接会让长时间同步工具形成队头阻塞，因此 `run_command` 的公开超时必须显著短于托管请求截止时间；本项目使用默认 30 秒、最大 45 秒，并以“超时后同连接下一请求成功”作为恢复性验收。
- Windows 上 `ChildProcess.kill()` 只结束直接 shell，继承 stdout/stderr 的后代仍可让 Node 的 `close` 永不及时到达。MCP 命令超时必须用目标 PID 终止进程树，并设置独立的强制结算宽限期；否则 health/ready 仍为 200，`initialize` 与所有后续工具却会持续返回 `client_internal` 502。
- 本机 Codex Skills 不能作为整包提示词常驻 Chat 上下文；应只在 MCP 元数据中给出有界的 `name`/`description` 触发目录，命中后读取一个 `SKILL.md`，再按引用读取资源。`allow_implicit_invocation: false` 的 skill 必须保留显式可用性但不能进入自动触发目录。
- `System::new_all()` 会采集所有进程的 CPU、内存、磁盘和路径，不能放在常驻秒级轮询中；由 launcher 自己启动的 Codex 应保留根 `Child` 句柄并用 `try_wait()`，登录前不得不发现外部 Codex 时则复用单个 `System`，用 `ProcessRefreshKind::nothing().with_exe(OnlyIfNotSet)` 只刷新身份字段。全页面 MutationObserver 同样必须先按新增/变化的菜单节点过滤，避免聊天流和终端输出把一次菜单查找放大成持续扫描。
- Codex `26.810.6296.0` 可在没有 plus 进程、没有 CDP 参数且 GPU/DPC 均空闲时，由 Electron 根 `ChatGPT.exe` 自身持续消耗约 1.3 个核心；其中热线程可为 `AboveNormal`，足以造成系统级鼠标顿挫。plus 无法修复闭源忙循环，但可用 `BELOW_NORMAL_PRIORITY_CLASS` 隔离其桌面调度影响。官方更新可能先启动无 CDP 的新根进程再结束旧受管实例，因此登录 launcher 必须在生命周期结束后重新待命，并用命令行排除 renderer/GPU/crashpad/app-server 后再次接管。
- Windows Microsoft Store (MSIX / AppX) 安装的桌面应用在 `C:\Program Files\WindowsApps\` 下具有 NTFS 条件访问控制列表（Conditional ACE：`WIN://SYSAPPID Contains "<PackageFamilyName>"`）。普通非打包 Win32 进程直接调用 `CreateProcessW` / `Command::spawn()` 会因调用令牌缺少该包 Claim 而被操作系统内核安全模型直接拦截，返回 `拒绝访问。(os error 5)`（`0x80070005`）。必须通过 Windows Shell COM 接口 `IApplicationActivationManager::ActivateApplication` 传入 Application User Model ID (`AUMID: <PackageFamilyName>!App`) 和启动参数（如 `--remote-debugging-port`）由 DCOM 系统服务代理创建具备合法包身份的进程；再通过返回的 PID 用 `OpenProcess` 获取句柄后下调为 `BELOW_NORMAL_PRIORITY_CLASS` 并监听退出。

- 同一 `~/.codex` 下常有多个不同版本的官方客户端：桌面端内置 codex 与 PATH 里的 codex（tunnel-client 的 Codex 桥会自动拉起它，Mac 上是 Homebrew 版，Windows 上是 Scoop 版）。官方 `/models` 按 `client_version` 过滤，`models_cache.json` 版本不符会被整份丢弃（app-server 日志 `models cache: cache version mismatch`）；任何“按最后一次结果”保存的目录状态都会被另一版本覆盖。只修网关一侧不够，必须让不需要的旧客户端根本不运行；0.3.17 以环境变量关闭桥，排查时先确认 tunnel-client 名下没有 `codex app-server` 子进程。症状是 rollout 中同一模型的 `model_context_window` 在 475000 与 258400（272000×95% 的未知模型回退值）之间跳，首个请求输入多出约 15 万 token；确认看 `~/.codex/logs_2.sqlite` 的 `Unknown model … fallback model metadata`，按 `process_uuid` 对照各进程的 `client_version`，再看 broker 日志里 `native.models.refreshed` 与 `refresh_failed` 的版本交替。
- 原生 Codex 每轮都会重发历史中全部内联 base64 图片：大量“查看图像”的任务（2026-11-16 实例为 76 张、约 34 MiB）会让请求体持续增长并撞上 broker 上限，此后“继续”和手动压缩也都失败，因为压缩请求同样携带完整历史。排查网关 4xx 先看 rollout 末尾 `task_complete.error.type`（`codex_plus_native_gateway` 表示本机拒绝），再估算压缩点之后的历史大小。

# Docs Index

- `docs/design/quota-routing.md`：登录额度/Reserve 与 API 发送隔离、原生模块验收及 reviewer 父渠道边界。

- `docs/design/mobile-remote-providers.md`：手机 Remote 的原生模型目录、统一 provider 网关、旧任务迁入与验收。

- `docs/design/context-usage.md`：原生上下文浮窗的输入、输出与缓存统计。
- `CONTEXT.md`：账户、订阅 API、模型路由与凭据状态术语。
- `docs/design/account-pool.md`：固定订阅 API、顺序、失败跳过、凭据续期及验收。
- `docs/design/account-switch-lifecycle.md`：手动切换、未登录入口、生命周期。
- `docs/design/api-provider-routing.md`：外部 API、统一目录与原生 provider 路由。
- `docs/design/host-releases.md`、`docs/design/macos-release.md`：渠道、签名与发布。
- `docs/design/local-tools-lifecycle.md`、`docs/design/desktop-helper.md`、`docs/design/pdf-preview-cmaps.md`：MCP、桌面与 PDF。
