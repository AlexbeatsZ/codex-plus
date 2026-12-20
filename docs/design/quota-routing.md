# 登录额度与 API 发送入口隔离

## 需求与原生限制

登录的 ChatGPT 账户耗尽时，用户已配置的外接 API 和已启用订阅池仍应能够接收消息。
官方模型继续使用当前登录账户并遵守官方额度；未选账户、停用渠道和隐藏模型不获得额外授权。

Codex 26.1103 的前端在请求发往 broker 前，使用原生账户额度状态与 Reserve 状态阻止发送。
这不是上游 API 的额度错误。仅修改 broker、HTML button.disabled 或伪造 /wham/usage 都不能正确解决。
Mac 26.1103.60933 与 Windows 26.1103.4239.0 使用相同 scoped-state 合同，但 UI 的发送禁用参数不同。

参考：
- OpenAI Codex [#48369](https://github.com/openai/codex/issues/48369)：外接 provider 在官方账户耗尽后仍被全局发送限制拦截。
- CC Switch [聚合模式说明](https://github.com/farion1231/cc-switch/blob/main/docs/user-manual/en/4-proxy/4.6-aggregation.md)：同类客户端限制及暂时移开登录的方案；本项目保留登录和统一任务身份，不采用移开凭据的方式。

## 实现边界

`assets/quota-routing.js`（v5）从页面已加载的 Rspack 入口取得原生 `__webpack_require__`，按源码特征动态发现 quota/Reserve/ComposerScope/conversation/location/pending/config 模块与导出（不再硬编码易变的 4 位 Rspack 模块 ID）。探测时严格先核对 `require.c` / `require.m` 已加载工厂函数，禁止对尚未加载的异步模块 ID（如 `Eklu`）调用 `require(id)`，并在探测工厂异常时清理新写入的 `require.c[id].error`，避免污染 Rspack 模块缓存导致后续 `AppRoutes` 懒加载触发「ChatGPT 遇到了问题」错误边界；源码扫描优先尝试已在 `require.c` 初始化的模块。对明确的原生模块合同、ComposerScope 与 descriptor 能力共同校验；不能匹配时保持原生行为。它不修改安装包或原始 usage 数据。

0.3.28 起同时适配新版官方桌面端的自研 **Signal Graph**（`root.graph.signal$` / `root.graph.derived$` 与 family 的内部符号 `maitai.resolveFamilyMemberInternal`）和旧版 **Jotai**（`root.store` + `atom`），并兼容新版将 webview 拆至 `webview.asar` 的打包布局。在每次原生 resolve 中，只有调用链包含 ComposerScope 时，才返回该 composer 独立的响应式投影；个人资料、用量显示与其他调用链继续读取原始信号/atom。投影仍订阅原始额度状态，并由原生图/store 追踪模型状态。同时提供只读 `isLoginQuotaBlocked()` 供 `assets/auto-continue.js` 查询真实登录额度阻断状态。

桌面端 0.179 的输入框读取按主机缓存的发送限制（`a6kU.o`）。该值在输入框作用域外计算，因此只处理单独的额度信号无法恢复发送。v5 通过 `Eklu.m` 跟踪正在写入的模型，写入完成后读取当前会话的 `Biv6.dX`。仅当本地输入框选中了目录中有效的托管模型时，才从该输入框的限制列表中移除登录账号的 `usage-limit` 和 `reserve-limit`。其他限制、其他会话、全局状态与远程主机均保留原值。切回官方模型或移除渠道后，输入框重新使用原生判断。

模型来源按原生语义读取：
1. 当前会话/默认配置的待应用模型选择；
2. 当前新草稿的私有原生 modelSettings；
3. 当前会话的 collaborationMode.settings.model；
4. 该 host/cwd 的原生 config 模型。

草稿 family 不公开，通过相同 draft key 的已绑定 signal 和完整状态形状定位，读取真实 atom 建立订阅。
不能以其他会话、全局 localStorage 选择或过去一次模型点击作为依据。明确选择官方模型时不再回退。
只有当前 bridge 目录存在的 routeId 才获得投影；loadCatalog 刷新原生 revision atom，移除/停用/隐藏后立即撤销。
未知模型、无法读取的选择、非本机执行和普通 ChatGPT composer 保留原生限制。

投影仅解除当前 API/订阅池 composer 的登录额度与 Reserve 误限制。不触碰策略限制、审批、附件准备、
环境忙碌、并发队列、原生请求内容、账户登录或 token。实际余额、账户池保留阈值与上游错误仍由既有路由处理。

## 原生 reviewer

统一 openai 网关在原生 x-codex-parent-thread-id（旧版回退 thread-id/session-id）已记录有效且仍可见的 cp-* 父渠道时，精确的
`codex-auto-review` 使用既有已启用订阅池，与旧 API provider 的 reviewer 规则一致。
请求保留 reviewer 模型、指令、input、结构化 schema 和批准/拒绝结果；不得送给外接生成 API。
原生 guardian 使用独立子线程，显式父头优先且不可被其他 session 覆盖；旧版仅恢复已记录的 thread/session 关联。
普通官方父渠道、缺少可确认关联的 reviewer 保留当前官方账户归属；不猜测父任务。
池停用或无参与账户仍明确报错，不自动启用或降低审批要求。reviewer 不覆盖会话上次生成渠道。

## spawn_agent 子代理（0.3.22）

父模型调用 `spawn_agent` 时常显式传官方 slug（实测 `gpt-6.2-sol`），因为它只看得到官方名；
子线程的请求因此是裸官方模型，旧逻辑把它们全部记到登录账户，即使父任务在订阅池。

判据只认原生 `x-openai-subagent: collab_spawn` 加 `x-codex-parent-thread-id`（缺头时取 body
`client_metadata` 的同名字段）。父线程已记录 cp-* 渠道时子代理跟随父渠道：
1. 父为订阅池且池目录有子代理所选模型的 `cp-pool-<base64>` → 用池内同一模型；
2. 否则用父任务的渠道与模型。
子线程记录继承后的渠道，孙代理与子线程压缩沿用；父记录过期时用子线程自己的已记录渠道。
父为官方模型、父未知，以及 review/compact/memory_consolidation 等其他 subagent 类型保持原归属。

## 验证

- `npm test`：真实 Jotai store 上验证两会话隔离、模型切换订阅、独立草稿、待应用选择、目录撤销、
  Reserve family、未知/远程上下文及恢复原生 descriptor。
- `npm run native:quota -- <app.asar>`：直接从已安装客户端提取实际 quota/Reserve/scoped-state 模块，
  在隔离 Node 进程中使用合成身份和额度。验证真实 scope、signal-family 与 atom 依赖，不启动桌面进程，
  不读取凭据，不发送网络请求。Mac 可省略路径。
- `cargo test`：包含 native 网关、订阅 reviewer 和凭据归属回归。
- 测试与正式文件部署不能代替真实客户端发送验收；部署记录区分版本文件和已加载进程。
