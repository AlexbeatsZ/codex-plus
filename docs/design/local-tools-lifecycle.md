# Local tools 与 Tunnel 生命周期

## 产品边界

`codex-plus` 在每台桌面主机上仍只有一个启动器入口：Windows 使用 `codex-plus.exe`，macOS 使用同一 Rust launcher 的 Darwin 构建并由 LaunchAgent 以 `--login-startup` 启动。仓库内的 `local-tools/` 是随启动器部署的 tool-only MCP 组件，不提供独立管理界面，也不要求用户在 UI 中选择机器。

OpenAI `tunnel-client` 作为本机 sidecar，把 OpenAI 托管 Tunnel 的请求转交给 `local-tools` 的 stdio MCP。它需要常驻才能接收工具调用；MCP 本身不持有 Tunnel runtime key。

## 多机器路由

- Windows PC `Meta-OMEN` 默认地址为 `meta@192.168.31.214`（备用 `meta@100.113.70.121`）；Mac 默认地址为 `meta@192.168.31.174`（备用 `meta@100.64.2.94`）。两端已配置双向免密 SSH。
- Windows 与 Mac 默认各自连接独立 Tunnel：Windows alias 为 `codex-chat-local-tools-win`，macOS alias 为 `codex-chat-local-tools-mac`。ChatGPT 将它们注册为两个可独立启用的连接器，从控制面避免同一 Tunnel 的随机分流。
- `windows_*` / `mac_*` 语义路由和双向 SSH 仍作为协议层保证：无论用户只启用其中一个连接器，还是以后显式改回共享 Tunnel，请求都能到达指定主机，不能把“当前 runtime 所在机器”等同于“用户想操作的机器”。
- MCP 0.3.0 为主要 workspace/file/Git/command 操作同时注册 `windows_*` 与 `mac_*` 工具。模型根据用户语义直接选择目标机器，不增加机器选择 UI。
- 若工具目标就是当前 runtime 所在主机，直接复用 `LocalOperations`；若目标是另一台主机，则通过 OpenSSH `BatchMode=yes` 把 JSON 请求从 stdin 转发到对端 `dist/host-rpc.js`。对端仍复用相同的 `WorkspaceRegistry` 与 `LocalOperations`，所以路径边界、patch 检查、命令超时和输出限制不因 SSH 转发而改变。
- `machine_info` 仅用于目标不清楚时查看两台主机及当前 runtime。旧的无前缀工具继续保留兼容性，但它们只作用于实际接到请求的 runtime；只要机器身份会影响结果，就必须使用 `windows_*` / `mac_*`。
- 默认 SSH 地址与工作区根可分别用 `CODEX_PLUS_WINDOWS_SSH_TARGET`、`CODEX_PLUS_WINDOWS_WORKSPACE_ROOT`、`CODEX_PLUS_MAC_SSH_TARGET`、`CODEX_PLUS_MAC_WORKSPACE_ROOT` 覆盖，不需要重新编译。
- local-tools 0.3.1 起 Mac 默认根为 `/Users/meta/Developer/codex-plus`。迁移必须先停止对应 MCP runtime，再更新入口/profile 与跨机路由，重建后用真实 `mac_workspace_info` / `mac_run_command` 验证物理目录；当前 Codex/launcher 的正常退出与重启另行协调。
- local-tools 0.3.2 起 OMEN 默认根为 `C:/Users/Meta/source/repos/codex-plus`，对应 history MCP 为 `source/repos/agent-bridge`。ROG 保持其当前物理根，须等 ROG 自己完成迁移后单独切换；不能因一台 Windows 迁移而批量改两台。

- local-tools 0.3.3 起 ROG 默认根也为 `C:/Users/Meta/source/repos/codex-plus`。ROG 迁移在用户授权关闭后实施；物理迁移、登录启动入口与实际 runtime 必须一起切换，旧根不保留兼容链接。

这一层使两个独立连接器都成为对称 gateway：显式目标工具始终路由到正确主机；即使某台机器暂时离线，另一台在线主机仍可通过 SSH 代为执行。

## 桌面交互桥

桌面控制不新增 `desktop_*` MCP tool。ChatGPT 继续通过 `windows_run_command` / `mac_run_command` 调用 `local-tools/scripts/desktop-helper.mjs`；薄客户端再访问目标机登录会话里 `codex-plus` 自己监听的 loopback desktop helper。Windows 后端使用登录会话里的 Win32/SendInput/UIA，因此不会在 OpenSSH Session 0 中直接执行 GUI 输入；macOS 后端通过 `codex-task` 启动 OpenAI `codex exec --json --ephemeral`，把 GUI 观察与操作交给官方 `cua_repl` Computer Use。ChatGPT App 的 frozen tool schema 因此无需因桌面 primitive 变化而重新发布，也不需要维护可见的 Codex Desktop bridge thread。

helper 的生命周期、截图缓存、Windows DPI 物理坐标、macOS Retina/TCC 和 UI Automation/Accessibility 约束详见 `docs/design/desktop-helper.md`。

MCP 同时提供只读 Codex 上下文桥接：Node MCP 进程启动时读取本机全局与已配置工作区根的 `AGENTS` 指令链，并直接放入 MCP `initialize` 指令；嵌套目录或进程启动后变化的指令仍由工具按需刷新。初始化另外携带有界的 skill 元数据目录；完整 `SKILL.md` 与其资源分阶段按需加载。详细发现顺序、触发与路径边界见 `local-tools/docs/design/codex-context-sync.md`。

## 启动时序

- 除 `--apply-pending-action` 账户事务 helper 外，每个 `codex-plus.exe` 入口都先幂等确保 managed runtime 已启动。
- `--login-startup` 在进入“等待用户打开 Codex”的循环前启动 runtime，因此登录后 MCP 可用，但官方 Codex 窗口仍不会被主动打开。
- 普通点击、网页登录和 attach 模式也执行同一幂等检查；已有健康 runtime 时不得创建重复进程。
- runtime 管理器只认它登记的那一个 runtime。登记失效（tmux 会话消失、崩溃）而旧 `tunnel-client run` 仍存活时，`connect` 会再起一个：两者轮询同一 Tunnel、写同一个 health URL 文件（任一退出都会删除该文件，另一个随即显示为 starting），并各自带着一个 Codex app-server 桥。因此 0.3.16 起在 `connect` 前先查 `runtimes status <alias>`，只要不是 `ready`，就停止本组件 `tunnel-client` 可执行文件下 `run --profile <alias>` 的进程及其子进程（Unix 先 SIGTERM，5 秒后强制），停止的 PID 记入 `local_tools.runtime.ready` 的 `strayStopped`；`ready` 时不动，交给 `connect` 复用。
- tunnel-client 内置的 Codex 桥（`pkg/codexappserver`，只供其管理页的 assistant 使用，本项目不用）在 `run` 启动时立即从 PATH 拉起 `codex app-server`，即 Scoop/Homebrew 的 CLI。它与桌面端共用 `~/.codex`，每隔几分钟以自己的 `client_version` 覆写 `models_cache.json`；桌面 app-server 对版本不符的缓存整份丢弃，于是把 6.x 与 `cp-pool-*` 当未知模型，按 258400 窗口、工具全部内联组装请求（首轮约 18 万 token，压缩无效）。原生网关的按版本快照只修正网关回给各版本的列表，挡不住客户端这份共享缓存被覆写。
- 0.3.17 起从源头关闭它：`runtimes connect` 的进程环境带 `TUNNEL_CLIENT_CODEX_APP_SERVER_CMD=codex-plus-disabled-codex-bridge`（并清除 `_ARGS`）。2026-11-19 三端 `processes.yaml` 均为 `mode: process`，`run` 直接继承 connect 的环境（早先记录的 tmux 模式已不适用）；实测该命令无法解析时桥保持不可用、不重试、不再产生 codex 子进程。已 ready 的 runtime 若其进程树中仍有 `codex app-server`，先 `runtimes stop <alias>` 再结束整棵子树（Windows 下 Scoop shim 还会再拉起真正的 codex.exe 作为孙进程），然后由 `connect` 重建；日志 `local_tools.runtime.ready` 记 `codexBridgeStopped`。
- MCP 启动在后台进行，失败只写入仓库 `.codex-plus/codex-plus.log`，不阻止也不延迟账户、broker 或 Codex 注入功能。
- `run_command` 超时必须终止整个子进程树并在短暂宽限期后强制关闭继承管道；不能只杀 shell 父进程后继续等待 `close`，否则 Tunnel health/ready 仍为 200 时 stdio 也可能永久阻塞。

### Windows 控制台窗口

所有后台链路必须在创建进程时禁止控制台窗口，包括 launcher → Tunnel manager → Tunnel runtime → MCP PowerShell → Node，以及工具执行的子进程。只给 launcher 的直接子进程设置 `CREATE_NO_WINDOW` 不会覆盖后续进程创建。`-WindowStyle Hidden` 也不能保证窗口创建前没有闪烁。

OpenAI `tunnel-client` 0.0.13（源码 `4b5267f823be0b046bb883aacb51603cfde3a0ea`）的 Windows `configureDetachedProcess` 是空函数，stdio MCP 启动也没有设置 Windows 创建标志。项目使用同一官方版本的最小补丁构建 `0.0.13-no-console.1`：仅为这两条启动路径设置 `CREATE_NO_WINDOW` 与 `HideWindow`，非 Windows 行为保持原样。补丁保存在 `local-tools/patches/tunnel-client-windows-no-console.patch`；`local-tools/scripts/build-windows-tunnel-client.py --output <临时目录> --with-tests` 从固定官方源码构建运行文件与 Windows 原生回归测试。Windows 安装脚本下载项目 Release 中的这份组件，并通过组件清单识别，避免重新装回会创建控制台的官方原始包。

Windows 回归测试在真实子进程中调用 `GetConsoleWindow()`，要求为零；两层启动分别验证。部署后还要经过真实 Tunnel 工具调用，并确认桌面没有新增的 ConsoleWindowClass/CASCADIA_HOSTING_WINDOW_CLASS 窗口。不得通过关闭所有 PowerShell/Node 进程清理窗口，其他组件可能使用同一运行时。

2026-12-06 OMEN 故障记录：2026-12-05 21:20:19 America/Los_Angeles，MCP PowerShell 以 `0xffffffff` 退出，Tunnel 随后因 stdio 子进程退出而停止。用户指出可能关闭过显式命令行窗口；退出日志与该场景相容，但没有证据唯一确定最初触发者。launcher 当前只在启动时 ensure runtime，尚无持续重连；控制台修复不等于补上持续恢复。

## 组件发现

启动器按以下顺序寻找 `local-tools`：

1. `CODEX_PLUS_LOCAL_TOOLS_ROOT` 指定的目录；
2. 发布 EXE 所在目录向上两级后的 `local-tools/`（仓库内 `target/release/codex-plus.exe`）；
3. 编译时仓库根目录下的 `local-tools/`，用于隔离 target 目录和开发构建。

一个可启动组件必须同时具有：

- `dist/cli.js`；
- `dist/host-rpc.js`；
- Windows：`scripts/start-tunnel-mcp.ps1` 与 `.tools/tunnel-client/tunnel-client.exe`；
- macOS：`scripts/start-tunnel-mcp.sh` 与 `.tools/tunnel-client/tunnel-client`；
- 双机转发脚本 `scripts/host-rpc.ps1` / `scripts/host-rpc.sh`；
- 未提交的 `.env.local`，其中含非空 `OPENAI_API_KEY`。

## 密钥边界

- `codex-plus` 只读取 `.env.local` 以便给 `tunnel-client runtimes connect` 的进程级 `CONTROL_PLANE_API_KEY` 赋值。
- 直连 `api.openai.com:443` 不可用时，`.env.local` 可设置 `TUNNEL_HTTP_PROXY`；启动器和 tunnel wrapper 仅将其映射为 tunnel-client 进程级 `HTTPS_PROXY`，不修改用户或系统环境变量。
- 启动器不记录密钥，不把密钥写入命令行，也不修改用户/系统环境变量。
- Tunnel profile 只保存 `env:CONTROL_PLANE_API_KEY` 引用。
- `scripts/start-tunnel-mcp.ps1` 在启动 Node MCP 前清除 `CONTROL_PLANE_API_KEY`、`OPENAI_API_KEY` 与 tunnel 专用 `HTTPS_PROXY`，防止 MCP 子进程继承凭据或改变用户命令的网络行为。

## 工作区边界

合并部署默认把 `codex-plus` 仓库根目录作为 MCP 的唯一 workspace root；这使本地工具能同时维护启动器和内嵌 `local-tools`，同时不会自动扩大到整个 `Workspaces` 或用户目录。

跨机器工具也只把对端 `codex-plus` 根注册为 workspace。`run_command` 与本地版本一样，shell 虽从 workspace 内启动但仍拥有目标用户权限；需要修改 workspace 外的系统配置时必须继续遵守目标机 `AGENTS.md` 权限规则。Windows 命令由 PowerShell 执行，Mac 命令由 Bash 执行。

## 发布与回退

`local-tools/.tools/`、`local-tools/.tunnel-client/`、`local-tools/.env.local`、`local-tools/node_modules/` 和构建输出均保持未提交。发布或换机时先执行组件安装/构建，再启动 `codex-plus.exe`。

迁移现有 runtime 时，先停止旧 alias，再从新目录执行一次幂等启动。旧 MCP 仓库在新 runtime 完成 health、ready 和真实工具调用验收前保留，作为回退入口。

Windows `canonicalize()` 可能返回 extended-length 路径；写入 profile 的命令必须去除 `\\?\` 前缀并统一为正斜杠。Tunnel wrapper 也必须把当前目录切到组件根目录，使相对 `.tunnel-client` 在启动、doctor 和 status 中指向同一位置。

`tunnel-client` 在 Windows 上不会自动采用 Internet Settings 中的本地代理。若日志中的 control-plane 请求直接连接解析地址并超时，而浏览器或 `curl` 可访问 OpenAI，应优先配置 `TUNNEL_HTTP_PROXY`，无需依赖 Proxifier 的进程规则。
