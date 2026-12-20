# 账户切换与注入生命周期

## 产品边界

`codex-plus.exe` 是唯一产品入口。所有操作都发生在 Codex 注入窗口内；内部 `--apply-pending-action`、`--attach-existing` 与 `--login-startup` 仍由同一个二进制提供，不构成第二产品或管理界面。

## 登录自启

- Windows 当前用户登录启动项使用 `codex-plus.exe --login-startup`，不能使用无参数入口。
- 每个入口（账户 helper 除外）都在后台幂等确保 `local-tools` managed runtime 可用，不等待其完成；该 sidecar 启动不应打开 Codex 窗口，失败或卡住只记录日志且不阻断、不延迟后续账户/注入生命周期。进程退出前 tokio 会等待该任务结束，因此提前退出的入口也会完成启动。
- 登录模式先获取 launcher 锁并静默等待，不启动 broker、不修改配置，也不主动打开 Codex；若已有 launcher 持锁则直接退出。desktop helper 在取得锁之后启动。
- 用户之后从官方入口打开 Codex 时，登录模式**继续持有同一把锁**（0.3.14 起不再释放后重拿，避免期间被其他 launcher 抢占），启动 broker、核对配置，然后与常驻重新接管共用同一个 `take_over`：新进程已有 CDP 端口则直接附加，否则只停止并带 CDP 参数重启官方 Codex。它不会再调用会结束其他 codex-plus 进程的完整停止流程，因此不会误杀正在执行的账户切换 helper。
- 接管的 Codex 会以 Windows `BelowNormal` priority class 启动，避免官方 Electron 主进程出现持续 CPU 忙循环时以普通或更高线程优先级阻塞桌面输入；该设置仅作用于本次 Codex 进程树，不修改系统全局调度配置。
- 首次接管后，登录模式与普通启动共用常驻监测循环；Codex 关闭时保留同一 launcher 锁和 broker，静默等待用户再次打开，不主动弹窗。根进程发现必须排除带 `--type=` 的 Electron 子进程和 `codex app-server`，避免残留 crashpad/renderer 触发无意义重启。
- 用户直接双击无参数 EXE 时，仍立即执行普通启动；它会停止等待中的登录实例，因此不会被后台 monitor 阻塞。
- macOS LaunchAgent 必须设置 `AbandonProcessGroup=true`。账户 helper 是 launcher 的子进程，但切换事务会主动停止父 launcher；若由 `launchd` 默认管理整个进程组，父进程退出时 helper 也会被清理，事务会停在 `runtime.stop.started`，留下 `pending-action.json` 且无法重新拉起 launcher。
- macOS LaunchAgent 必须使用 `ProcessType=Interactive`：登录模式虽然多数时间只是后台等待，但它会直接派生官方 Codex GUI 进程。`Background` 资源策略会继承到子进程，令官方应用以后台优先级运行；不能只把启动器按后台任务分类。修改已安装 plist 后须等下次登录或重新加载该 job 才会影响 `launchd` 已持有的配置。

## 普通启动

1. 结束当前 EXE 的旧实例、已知旧 launcher 名称 `codex-plus-plus`，以及属于 OpenAI Codex/ChatGPT 安装的 `ChatGPT.exe`/`Codex.exe`；排除当前 PID 并核对目标路径。
2. 确认目标进程退出后获取仓库 `.codex-plus/launcher.lock` 独占锁。
3. 启动本机 API broker，并增量核对 Codex provider 配置；详见 `api-provider-routing.md`。
4. 解析 Microsoft Store OpenAI 包或受支持的独立安装路径；优先以 `--remote-debugging-port=9229` 启动。若旧进程退出后 9229 仍无法在本机绑定（包括 Windows 遗留的失效监听端点），自动选择一个空闲本机端口，并让启动、注入 watchdog 与退出监测全程使用同一端口。
5. 选择主 `app://-/index.html` target，安装 CDP binding、账户/API UI、模型目录和路由脚本。
6. 普通启动、网页登录、登录自启接管及仅附加模式共用常驻监测循环；target 重建或连接丢失时重新发现并注入。常驻退出监测持有本次启动或观察到的 Codex 根进程，根进程存活时不得周期性枚举全机进程；只有根进程退出后才用 CDP 主页面确认是否仍有接管后的 Codex 实例。观察已有进程时同时核对 PID 和创建时间，避免 PID 复用误判。等待新进程时复用轻量 monitor，只刷新名称、可执行路径和一次性命令行，每两秒查询一次。

### 关闭、重启与重新接管

- 旧实现仅登录自启模式有外层循环，普通启动和网页登录随第一轮 Codex 退出而结束；仅附加模式则永远轮询旧端口。三者现统一进入常驻 supervisor。
- Codex 退出后保留同一个 launcher、desktop helper、API broker、provider 配置和独占锁；broker 端口不会因界面重启而变化，也不重复启动 Tunnel。CDP 没有主页面或仅有无关 HTTP 响应不算实例存活；连续五次缺失后进入 `launcher.codex.rearmed`，不重新打开已关闭的 Codex。
- 根进程仍存活但 CDP 主页面连续 120 秒不可达时（每 10 秒探测一次），本轮监测以 `launcher.codex.cdp_lost` 结束；重新接管发现同一进程后安静等待（`launcher.codex.cdp_waiting` 只记一次），直到 CDP 恢复或进程退出，**不会为此重启用户的 Codex**。这取代了旧版“进程活着就永远只查进程”的行为。
- CDP target 发现失败时，前 30 次每秒重试，之后每 5 秒；`injection.target.waiting` 只在消息变化或每约 120 次尝试记录一次（10-12 至 10-15 曾在旧版连续写入 19 万条）。
- 用户重新打开或官方自重启后，读取新根进程真实的 `--remote-debugging-port`（支持等号及独立参数、动态端口）。已有端口直接重新注入，不终止新进程；同端口重启由原 watchdog 直接重连。
- 新进程没有 CDP 参数时无法直接注入，须按既定启动方式仅受控重启官方 Codex，重新解析安装位置并补齐 CDP 参数；不能调用会同时结束其他 launcher 的完整停止流程，也不能销毁当前 broker。失败写 `launcher.codex.recovery_failed` 后继续等待，不把暂时接管失败变成常驻进程退出。
- `--attach-existing` 同样持有 launcher 独占锁，避免两个注入 owner 和两个 broker 同时存在；它仅用于没有其他 launcher 持锁的现有 CDP 实例。账户切换 helper 仍按原设计停止整个旧 launcher，不能被常驻等待逻辑拦截。
- 回归只使用隔离 state/CODEX_HOME、mock CDP 和 broker，覆盖多轮关闭/重开、broker 稳定、动态端口、PID 复用、无进程句柄时端点消失；不会重启生产 Codex 或发送真实对话。

注入 observer 只响应新增或变化的原生菜单节点；聊天流、终端输出和其他无关 DOM 变化不得触发全页面菜单扫描。CDP 健康心跳只在 observer/style 缺失时重新安装注入，不应把健康检查本身变成固定频率的 DOM 扫描。

macOS 睡眠唤醒后，launcher 已建立的 CDP WebSocket 会长期保持 `ESTABLISHED`，但渲染器不再处理其中的消息：launcher 侧发送队列持续增长，ChatGPT 侧接收队列堆积（现场实测约 583 KB）。如果心跳只是 `Runtime.evaluate` 单向写入，watchdog 永远收不到断开事件，旧 socket 会一直存在，账户弹窗就会永久停在“正在读取本地账户…”，只能靠重启应用恢复。因此：

- 心跳必须是可确认的命令，发送时记录命令 id，收到同 id 的回包才算本轮健康。比较时必须先确认有心跳在途：CDP 事件没有 id，`None == None` 会把任意事件当成回包（0.3.13 及以前因此把就绪状态误记为 `injection.models.pending` 614 次）。
- 45 秒内没有回包即判定连接假存活，结束本次会话；由 watchdog 丢弃旧 socket、重新发现 target 并重新注入脚本。重新注入是幂等的：`bridge.js`、`core.js`、`renderer.js`、`api-providers.js`、`model-routing.js` 都有版本守卫（`core.js` 提供共享 observer，账户与 API 菜单脚本以固定 key 订阅，重复注入只替换回调），不会重建已挂载的 UI。
- 心跳间隔仍为 15 秒，只做极轻量 evaluate，不引入固定频率的 DOM 扫描。
- socket 写入也要有 10 秒上限：对端完全停止读取时写缓冲会写满，`send` 会永久等待，届时连失活检测都不再运行。

维护时若需在不重启 Codex 的情况下重新附加 launcher，`--attach-existing` 仍连接默认 9229；当当前实例已由普通启动回退到动态端口时，使用内部参数 `--attach-existing-port=<实际端口>`。该入口只恢复 broker、配置核对和注入 watchdog，不执行普通启动的 stop/launch 生命周期。

## 对话历史与投影

CDP 初次安装模型路由会立即调用页面 bridge。必须在接收 session 消息的循环开始后异步执行该脚本；同步 setup command 等待回包时会忽略 `Runtime.bindingCalled`，造成首次 catalog 请求丢失和 30 秒超时。`injection.renderer.ready` 仅表示账户/API 界面已安装；只有心跳得到模型路由的真实 `health.ready`（包含 `model/list` 往返）才写 `injection.ready`。健康时不重新遍历 React/DOM，未就绪时有界重试。

UI 显示的历史不直接读 rollout，而是读 `$CODEX_HOME/thread_history_1.sqlite` 的物化投影（`thread_turns` / `thread_items` / `thread_history_projection_state`）。投影按 `rollout_ordinal` 增量推进；一旦某个 rollout 里出现 ordinal 回退（同一文件被第二个 writer 以重新开始的序号追加），投影会停在断点，**断点之后的 turn 不会再投影**。此时 UI 表现为“对话历史消失 / 只剩最早一段”，而原始 rollout 仍然完整（所以模型仍记得内容）。`codex migrate-rollouts` 对已经是 paginated 的 thread 直接跳过，官方没有提供重建投影的入口。

2026-09-12 复核结论（thread `01a08474-445e-7370-a1a1-a9af071f0325`）：

- 该 rollout 第 35 行出现 `ordinal 33 -> 30` 回退（2026-09-09 23:16:53 CST），投影停在 `next_rollout_ordinal=34`，`thread_turns` 只剩第一条 turn（`inProgress`），app-server `thread/read` 因此只返回 1 个 turn。
- 扫描当时全部 16 份 rollout：只有该文件存在 ordinal 回退；另外 3 个 thread 同样带着未结束的 `inProgress` turn，但投影照常推进到最后。即**未结束的 turn 本身不会破坏投影，ordinal 回退才会**。
- 该 thread 的未结束 turn 产生于 2026-09-09 15:03，当时 launcher 日志没有任何事件；账户切换发生在 2026-09-10 01:13:03，同一秒 rollout 里写入了正常的 `turn_aborted`（`runtime.stop.started` 与 `turn_aborted` 同秒）。因此**没有证据支持“切换的硬停止会留下孤儿 turn 并吃掉历史”**这一早先结论。
- 该 thread 由 VS Code 扩展创建（`source=vscode`），回退发生在桌面端向同一 rollout 追加内容时，更像是跨客户端写入时新 writer 的 ordinal 起点取自投影（该处投影最大 item ordinal 为 28，新写入从 30 开始），而 rollout 尾部 ordinal 已经到 33。这是 OpenAI 侧 writer/reader 的一致性问题，codex-plus 不控制该序号，也没有受支持的修复入口。

因此本轮**没有**在停止流程里加入假设性的“先中断活跃 turn”改造；那种改造无法验证、也不针对已确认的机制。若后续要恢复已损坏的 thread，需要先找到让投影重建受支持的途径（例如 unarchive + fork 是否继承完整 rollout），再决定是否提供维护入口。

## 账户数据

- 实时凭据：`CODEX_HOME\auth.json`，未设置 `CODEX_HOME` 时为 `%USERPROFILE%\.codex\auth.json`。
- 账户快照：`.codex-plus/accounts/<record_id>.json`。`record_id` 是不可逆本地散列，优先由 Business 工作区 `account_id` 与席位级 `chatgpt_account_user_id` 共同派生；旧 token 缺少该 claim 时依次回退 `chatgpt_user_id`、`user_id`、`sub`，再回退旧的工作区散列。这样同一 Business 工作区的不同席位不会互相覆盖。
- 旧 `<sha256(account_id)>.json` 快照在首次列出账户时原子迁移到席位级文件名。迁移只改变 vault 文件名，不修改凭据内容。
- 渲染器只获得 `recordId`、`accountId`、name、email、plan、active 等摘要。令牌与席位 claim 只由 Rust 读取。
- 当前有效 ChatGPT auth 在列出账户前保存到 vault，因此当前账户永远可见且可在之后恢复。

## 切换事务

1. bridge 以 `recordId` 验证目标席位存在，且 `cli_auth_credentials_store` 未设置或为 `file`。
2. 将仅含不可逆 `recordId` 的动作原子写入 `pending-action.json`，启动同一 EXE 的内部 helper。
3. helper 给渲染器短暂响应时间，然后停止父 launcher 与 Codex。
4. 再次验证目标，保存当前实时账户，备份实时 `auth.json`，原子写入目标快照。
5. 清理 pending action 并重新启动普通 `codex-plus.exe`。写入失败时先恢复备份，再启动原账户。

账户切换 helper、重启后的 launcher、Codex 进程以及安装位置查询所用的 PowerShell 都必须通过统一的后台子进程入口启动；Windows 下设置 `CREATE_NO_WINDOW`，避免无父控制台时 PowerShell 在切换过程中短暂创建命令行窗口。

## 删除与网页登录

- 删除只作用于 `.codex-plus/accounts` 中的已保存快照，不调用 ChatGPT 服务，也不删除远端账户。
- 当前正在使用的席位不能直接删除，因为实时 `auth.json` 仍会继续代表该席位；用户必须先切换到其他账户。Rust 层必须以席位级 `recordId` 再次检查，不能只依赖渲染器禁用按钮，也不能只比较 Business 工作区 ID。
- “网页登录新账户”同样使用不含 token 的 pending action 和同一 EXE helper。helper 先验证 file credential store、停止旧运行时，再在 vault 锁内保存当前实时账户并移走 `auth.json`；随后以内部 `--web-login` 模式重新启动官方 Codex，使其显示原生登录页面。
- 网页登录 launcher 轮询新生成的 ChatGPT `auth.json`，解析成功后立即保存到 vault 并结束捕获任务。用户取消登录或关闭 Codex 不会丢失旧账户，其快照已经在移走实时凭据前保存。
- 若移走实时凭据或启动网页登录 launcher 失败，必须恢复操作前的 `auth.json`，并尝试按原账户恢复普通 launcher。

## UI 与额度

- 账户 renderer v14 在同一原生个人资料菜单的“剩余用量 / Usage remaining”完整区块之后插入“API 剩余额度”。匹配实际标题行再提升到直接子区块，因此原生区域预先展开、带剩余百分比或包含升级/了解更多链接时仍能正确定位；不更改原生区块。只在含“设置”和“退出登录”的个人资料容器中注入，不依赖打包后的 class 或 React 名称。
- API 入口采用与原生一致的菜单内折叠展开，复用原生标题行外观，右箭头展开后向下；内容是紧凑的两列窗口/百分比，不再打开 v13 的菜单旁浮层或全屏遮罩。同套餐仅显示窗口行，多个套餐才分组；尾部提供刷新和“查看账户”，后者进入原有账户管理弹窗。继承菜单的字体、颜色和滚动容器。
- 仅按订阅配置的 accountOrder 查询参与账户，停用/空池/删除条目明确提示，不改变参与配置。按套餐、窗口种类及时长分别计算平均剩余，底部注明平均余量与更新覆盖；失败/未知/旧缓存不计入本轮平均。若显示汇总重置时间，必须标为“最早”，指下一账户窗口的重置，不能暗示整个池同时恢复。逐账户明细仍由原账户弹窗提供。
- 展开时加载，收起、菜单卸载或转入账户管理即使旧请求失效并停止尚未发出的队列；同一菜单只注入一次，Enter/Space 可切换。沿用已有缓存、三并发和有界网络处理，不增加轮询。v13 的独立浮层与简单单按钮预览不能作为原生折叠菜单的验收依据。
- 账户入口固定放在个人资料菜单“API 接入”和“退出登录”之间，图标为 `UsersRound`。注入前必须确认同一菜单容器内同时存在原生“设置”和“退出登录”；不能仅凭“设置”文字匹配，以免污染应用顶部“编辑”等菜单。
- 未登录时 Codex 只显示原生登录页，没有个人资料菜单。渲染器在原生 ChatGPT 登录按钮（兼容按钮完整文本“使用 ChatGPT 登录 / Sign in with ChatGPT”，也兼容附近 h1/h2 登录标题为“登录 ChatGPT / Sign in to ChatGPT”而按钮只写“继续登录 / Continue”的新版布局；普通聊天中的 Continue 不匹配）所在按钮组末尾插入一个“切换账户 / 导入 auth.json”按钮；若同组有原生 API key 按钮，沿用其次要按钮样式。该按钮打开同一账户弹窗，副标题提示当前未登录，并隐藏“网页登录新账户”（原生登录页已在背后）。切换与导入走与已登录时相同的 bridge 路由，Rust 侧本就允许实时 `auth.json` 不存在。
- 未登录入口的 observer 只检查新增子树（或变化节点所在按钮）中是否出现上述登录按钮，命中后才做一次全页面按钮扫描；聊天流等无关 DOM 变化不会触发。
- 菜单图标使用 16×16px，与 Codex 原生菜单图标保持相同视觉尺寸；仍须保留强制横向、nowrap 的内层，避免继承菜单项的 `flex-col` 后换行。
- 弹窗默认显示账户列表，标题栏不提供页面切换；列表最下方同时提供“导入 auth.json”和“网页登录新账户”。前者进入导入界面并通过“返回”回到账户列表，后者经确认后执行上述受控重启。
- 每行提供切换与删除操作；当前行的两项操作分别显示“当前账户”和禁用的“删除”，删除非当前账户前必须二次确认。
- 弹窗继承 Codex 的 UI 字体，采用低对比灰阶面板、12px 圆角、紧凑的 30px 控件和单一分组容器；账户之间用细分隔线而非独立高对比卡片。主题强调色使用 Codex 蓝色，当前账户只保留轻量蓝色标记，并同时适配深浅主题。
- 账户页先请求本地列表并立即渲染；随后为每个账户分别调用 usage 路由，哪个先完成就先更新哪个账户。
- 账户 renderer v12 同时查询最多三个账户，每行可独立刷新/重试；关闭重开或删除后的旧响应不得覆盖新状态。同一页面内保留上次成功的结果，刷新中或失败时明确显示上次更新时间；没有数值的窗口显示未知，不能按剩余 100% 展示。
- 用量查询复用订阅 API 的显式代理、环境代理和系统静态代理策略，即使订阅池停用也可只读查询，不启用账户池或改变参与账户。接口仍为官方 `/backend-api/wham/usage`；不因网络故障猜测其他接口。
- 查询复用 vault 的席位身份、实时凭据优先级和串行续期事务。非当前账户在 token 过期或第一次 401 时至多续期一次；当前官方会话的 token 只读取，由官方客户端更新，launcher 不续期或改写该会话。撤销凭据提示重新导入或登录。
- 单次 HTTP 请求限时 8 秒，连接/超时/响应中断以及 HTTP 408/5xx 最多退避重试一次；包括凭据续期的整体查询限时 25 秒，小于 bridge 30 秒兜底。403、429 等保留真实状态，不以续期或连续重试掩盖。错误信息区分网络/代理、登录失效及官方接口拒绝，不向页面暴露 token 或原始上游错误体。
- 页面侧 bridge（`assets/bridge.js`）对每次请求都有兜底超时，默认 30 秒，并可在调用时用 `timeoutMs` 覆盖；launcher 重新连接、脚本重新注入时，上一轮连接里挂起的请求必须立刻以“桥已重新连接”失败。launcher 侧的心跳失活检测最长约 45 秒，UI 不能依赖它来解锁，任何情况下账户弹窗都要在有限时间内给出错误并允许重试。
- usage 超时或单账户失败仅改变该行状态。
- 0.3.35 起账户列表与订阅卡片共用 `core.usageScopeLabel`。只接受 `show_unified_usage_in_settings` 的布尔值，true 显示「ChatGPT 与 Codex 共享额度」，false 显示「未显示 ChatGPT 共享额度」。它描述官方设置页如何展示用量，不据此断言存在两份额度，也不提供写入开关。
- 普通用量响应可能缺少该字段。仅当前账户允许补读宿主已加载的 `rate-limit-status`，要求席位的 accountId 和邮箱同时匹配，成功、未失效且在 30 分钟内的结果恰有一条。宿主不兼容、过期、冲突或没有证据时显示「共享状态未知」。只返回展示标签，不跨账号保存，不另发网络请求，不读取对话内容。复用到其他项目时重新审查其宿主和席位身份约束。
- 0.3.21（renderer v17）起每行在额度下显示 credits 余额与“重置卡 N 张”，数据来自同一 usage 响应的 `credits` 与 `rate_limit_reset_credits`，不另发请求。点开重置卡后才调用 `/accounts/reset-credits`（官方 `/backend-api/wham/rate-limit-reset-credits`，GET），列出 `status=available` 的卡及到期时间；“使用”须再点一次“确认使用”才调用 `/accounts/reset-credits/consume`（官方 `.../consume`，POST `{credit_id, redeem_request_id}`）。两者都用该账户自己的 vault 凭据（与 usage 同一续期规则），**不切换账户、不写实时 `auth.json`**。
- 使用重置卡不可撤回。`redeem_request_id` 是页面为“这张卡的这次尝试”生成的 UUID，传输失败或后端报错后重试必须沿用，服务端据此去重；后端 consume 不做传输层自动重试（只在 401 续期后重发一次，这时服务端尚未处理）。返回 `code=reset`，或之前有过不确定失败后返回 `already_redeemed`，都视为成功；`no_credit`、`nothing_to_reset` 等按原因提示。官方应用的同一逻辑见其 `rateLimitResetCredit` 模块，`applicable_available_count` 为当前能用的张数（额度未接近上限时通常为 0，此时服务端会回 `nothing_to_reset`）。
- 0.3.28（renderer v18 + `src/automation.rs`）支持**按具体卡片（`(recordId, creditId)`）绑定一次性自动使用规则**，持久化在 `.codex-plus/reset-credit-rules.json`：
  - 每张可用卡独立提供“5h 耗尽自动用”与“周额度耗尽自动用”两个分开的复选框（严格按各自窗口 `used_percent` 判断，不混淆 5h 与周窗口）。
  - 任一条件启用且该卡有 `expires_at` 时，后端常驻调度器保证在**卡片到期前 5 分钟（`expires_at - 300s`）无论额度百分比如何强制尝试使用**；遇到 `nothing_to_reset` 时在最后 5 分钟内节流重试。
  - 规则创建时生成并持久化固定 `redeem_request_id`，网络失败置 `uncertain=true` 并沿用同一 ID 重试，绝不重复扣卡；一旦成功消耗（或手动消耗该卡、或卡已过期/不可用），规则自动删除取消；成功后立刻清理 `SubscriptionApi` 额度冷却并刷新额度、递增 `resetCreditVersion` 以唤醒等待中的自动继续任务。
- 0.3.28（`assets/auto-continue.js` + `/automation/*`）在 Composer 模型选择器旁注入单任务「自动继续」开关（持久化在 `.codex-plus/auto-continue.json`，新草稿开启会在首轮 `turn/started` 时自动转移到新 `threadId`）。当该任务因额度不足（`usageLimitExceeded`、网关 429 或订阅池可重试 503 `subscription_reserve_busy` / `subscription_quota_unknown`，排除 `image_gen` 与主动停用 `pool_disabled`）中断且处于空闲无待审批状态时，等待官方账户或订阅池额度恢复（含重置卡触发恢复及临界繁忙释放），恢复后自动发送固定续跑提示并按独立失败计数防止连续报错死循环。0.3.30 修复 `0.177.3` Signal Graph 作用域节点缺少 `.get()` 导致 `local` `requestClient` 未绑定问题。
- 文件选择接受任意文本扩展名，只填入 textarea；“导入”负责最终解析和保存。失败保留原文，成功清空并返回账户页。
- 0.3.45（renderer v20 + api-providers v26）新增本机账户别名（`/accounts/rename`），按席位 `recordId` 持久化在 `.codex-plus/account-aliases.json`，不改动 `auth.json`，删除账户时同步清理别名。账户列表在名称旁提供 SVG 铅笔原地重命名（Enter 保存、Esc 仅退出编辑不关闭弹窗、留空恢复真名），展示格式为 `别名 (真名)`，第二行保留邮箱与套餐；订阅 API 与账号路由管理同步显示别名。
- 0.3.45 同时在左下角原生「用量」圆环浮层（`aria-label="用量" / "Usage"` 对应的 Radix `[role="menu"]`）顶部注入原生分段切换「当前 / 全部 · N」（通过 `localStorage` 记住上次标签，默认「全部」），使用 CSS 切换原生节点可见性而不移出 React 子节点；「全部」视图以紧凑三列（账户 / 5 小时 / 每周）与 2.5px 进度条展示全部本地账户额度，复用内存缓存与 3 并发刷新，悬停单行在底部固定高度详情条显示完整 `别名 (真名)` 与 UTC+8 重置时间，底部保留「管理账户」与委托原生点击的「管理用量」。
- 0.3.46（renderer v21 + api-providers v27）为导入页 `<input type="file" multiple>` 增加多文件批量选取：单文件仍填入文本框等待确认导入，多文件则展示可逐项移除/清空的待导入队列并预先校验 JSON，确认后顺序调用 `/accounts/import`，部分失败时仅保留失败条目及原因。
- 0.3.48（renderer v22 + api-providers v28 + `/accounts/list` 附带 `subscription` 聚合池快照）将「账户管理」收口为**单一页面**（取消 0.3.46 的双标签切页）。
- 0.3.49（renderer v23 + api-providers v29 + `poolSlots` / `fallback`）重构单页「账户管理」排版并清理全部“共享额度/共享状态未知”展示字样：收起态每账户仅占单行（名称 + SVG 铅笔原地重命名 + 5h/周紧凑进度条 + 主操作「切换/使用中」+ `⋯` 菜单），点击行展开左右两栏详情（左栏「额度与重置卡」，右栏「聚合池分配」含 `[不参与 | 自动 | 优先]` 分段、所属小组选择、统一「临时加入 / 达标后回退」开关与 5h/周/时间条件及自定义回退目标、折叠保留额度）；调度区支持新建/铅笔重命名/解散多个自动小组、拖拽与按钮（含 Shift 置顶/置底）调整顺序表，底部固定「导入 auth.json」与「网页登录新账户」。同时合并社区 PR #2/#3/#4（修复 0.179.0 RPC stub 代理导致模型菜单缺失、0.179.0 输入框按主机限制列表导致发送键变灰、API 概览优先徽标顺序）。

2026-10-23 隔离原生登录页审查：正式 0.3.3 与运行中 renderer v9 均已含未登录入口，但新页面 h1 为“登录 ChatGPT”、按钮为“继续登录”，旧规则匹配不到。v11 已在同一隔离官方页面显示唯一入口，并监听 React 原地更新的文字与 aria-label；无关聊天文字变化不触发菜单扫描。新源码未注入当前生产实例。订阅账户轮换见 [account-pool.md](account-pool.md)，不通过手动切换事务完成。

### 0.3.33 自动继续的会话边界

- Chat 的模型选择器位于 `form[data-chatgpt-composer]` 下，开关放在 `[data-composer-model-picker]` 的外侧同一行。Chat ID 用 `chat:` 前缀独立保存，不发给本机 app-server。只处理可见聊天中观察到的生成、限额阻断与解除。切换会话或模型、工作区策略阻断、草稿和附件都会取消。提交前通过原生 Composer 再核对 ID、可见性、模型、输入内容与时间，超时不自动提交。未观察到阻断信号的错误、关闭页面或后台聊天不保证续跑。
- Codex 无通知时优先用 `thread/read` 的轻量模式和 `thread/turns/list` 倒序一轮。仅旧接口不支持分页时回退历史读取。最新轮必须仍失败，发前重新检查空闲、失败轮 ID、渠道与用户开关。读取失败不得视为空闲。同一页面对相同失败轮去重。重置卡事件只缩短等待，官方额度仍需确认可用。
- 复用其他项目代码前，应重新审查本目录的设计假设，尤其是客户端版本、会话归属、界面结构和发送权限。
