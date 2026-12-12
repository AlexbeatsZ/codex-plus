# Mac、OMEN、ROG：Local Tools MCP 配置

这份指南配置的是 `codex-plus/local-tools`。如果只在本机的 MCP 客户端用，直接走 stdio；如果需要 ChatGPT 网页或云端任务访问电脑上的工作区，给每台电脑单独配置 Secure MCP Tunnel。

```text
ChatGPT → 选中的连接器 / Tunnel → 该机的 tunnel-client → 本机 local-tools（stdio）
                                                         └─ 指定了另一台电脑时：SSH → 目标机
```

Tunnel 是从电脑向外建连的，不需要在路由器开放入站端口，也不需要 Tailscale Serve。SSH 只用于从收到请求的电脑转到另一台；两台直接连各自的 Tunnel 时，不必依赖 SSH。

## 1. 先确定每台机器的身份

下表的 alias 与 App 名称是可自行取名的示例，不是仓库内置的 Tunnel ID。

| 主机 | 平台和发布渠道 | 本机身份 | 独立 Tunnel alias 示例 | App 名称示例 |
| --- | --- | --- | --- | --- |
| Mac | macOS，`main` 的 base 版 | `mac` | `local-tools-mac` | Codex Local Tools - Mac |
| OMEN | Windows，`codex/omen` | `omen` | `local-tools-omen` | Codex Local Tools - OMEN |
| ROG | Windows，`codex/rog` | `rog` | `local-tools-rog` | Codex Local Tools - ROG |

**Tunnel ID、alias、App 名称、主机身份是四回事。** Tunnel ID 来自 OpenAI Platform；alias 是客户端本地的 runtime 名称；App 名称是 ChatGPT 中用来选连接的标签；主机身份决定 `mac_*`、`omen_*`、`rog_*` 是否在本机执行。不能只靠改显示名称来指定目标机器。

## 2. 只在需要连接的电脑上准备组件

先准备 Node.js 20+、Git、对应渠道的 Codex Plus 启动器和源码；建议安装 ripgrep。以下在**各自的仓库根目录**执行。已有正常运行的组件不用重装。

**Mac（终端）：**

```bash
npm --prefix local-tools ci
npm run local-tools:build
bash local-tools/scripts/install-tunnel-client.sh
```

**OMEN / ROG（Windows PowerShell，分别执行，不要在 WSL 里装 Windows 这一套）：**

```powershell
npm --prefix local-tools ci
npm run local-tools:build
.\local-tools\scripts\install-tunnel-client.ps1
```

构建产生 `local-tools/dist/cli.js` 和 `dist/host-rpc.js`。安装脚本把客户端放进组件的 `.tools/tunnel-client/`，Windows 脚本使用本项目的无控制台构建。组件安装或文档更新不会让已启动的进程自动切换到新版。

## 3. 每台单独建 Tunnel，再由启动器启动

1. 在 [OpenAI Platform 的 Tunnels](https://platform.openai.com/settings/organization/tunnels) 给每台机器建一个 Tunnel，记录各自的 ID。管理者需要创建权限；运行凭据只授予该 runtime 所需的权限，见[官方指南](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)。
2. 在**那台电脑**的 `local-tools/.env.local` 保存配置；该文件不进 Git。不要复制其他机器的文件，不要截图或粘贴密钥。建议将下面三行按机器填写，不依赖仓库内置默认 ID；示例值不能直接用。

   ```dotenv
   TUNNEL_ID=<这台机器的 Tunnel ID>
   TUNNEL_ALIAS=<表中的一个唯一 alias>
   OPENAI_API_KEY=<这台机器的 Tunnel 运行密钥>
   CODEX_PLUS_MCP_APPROVAL_MODE=standard
   ```

   Windows 再加 `CODEX_PLUS_MACHINE_ID=omen` 或 `CODEX_PLUS_MACHINE_ID=rog`。尤其不要漏掉 ROG：当前代码在未指定时把 Windows 识别成 `omen`。Mac 默认识别为 `mac`，无需加这行。若直接启动 stdio 而不经过 Windows 的 Tunnel wrapper，主机身份应由 MCP 客户端的进程环境传入。
3. 用该机正常的 Codex Plus 启动入口启动；登录自启模式 `--login-startup` 也会检查 MCP runtime，但不会主动打开 Codex 窗口。健康的 runtime 会被复用，不要另开第二个前台 Tunnel。Windows 用桌面登录会话启动；不要把远程 SSH 会话临时启动的进程当成长期服务。
4. 在 ChatGPT 中通过支持的[自定义 App 连接入口](https://developers.openai.com/plugins/deploy/connect-chatgpt)按 **Tunnel** 分别注册三个 App，并选择对应的 Tunnel。先审查工具权限，只启用确实需要的连接。App 列表有旧的工具描述时，刷新连接的工具定义后再验收。

MCP 启动时默认使用当前 Codex Plus 仓库作为工作区。不要为了方便把整个用户目录当作工作区；命令工具仍以登录用户权限运行，不是操作系统沙箱。运行密钥用于 Tunnel，启动脚本会从 MCP 子进程的环境里清掉密钥。不要公开 `.env.local`、`.tunnel-client/`、账户快照、私网地址、SSH 私钥或运行日志。

## 4. 先测每台直连，再测可选的 SSH 转发

在 ChatGPT 每次只启用一个 App，先调用 `machine_info` 看 `localMachine`，再对照调用对应的 `mac_workspace_info`、`omen_workspace_info` 或 `rog_workspace_info`。核对实际目录，读取一份可公开的项目文件作为端到端测试。进入目标项目工作前按需读其 `AGENTS.md`；初始化时的规则不能代替另一台主机或嵌套目录的规则。

跨机器路由是可选项。例如只启用 Mac 的 App，再调用 `rog_workspace_info`：Mac 收到请求，经 SSH 把它交给 ROG 上编译好的 `host-rpc`，而不是在 Mac 假装读 ROG 的目录。无线、局域网或 Tailscale SSH 路径可用、目标机在线且 SSH 能无交互认证才会成功。没有前缀的通用工具只操作收到调用的那台机器；明确点名哪台时不要用通用工具。自有部署如果要改 SSH 目标，用**进程环境**中的 `CODEX_PLUS_{MAC,OMEN,ROG}_SSH_TARGET`、`_SSH_FALLBACK_TARGET` 与 `_WORKSPACE_ROOT` 对应覆盖；这些路由字段不是普通 `.env.local` 启动配置。默认路由包含维护者的机器信息，**不应把当前默认配置直接交给他人部署**。

## 5. 出错时从哪一层查

| 现象 | 先核对 |
| --- | --- |
| 本机 stdio 不启动 | Node 版本、构建产物、入口和工作区路径；本机模式参考[独立运行](../../local-tools/README.md#build-and-run)。 |
| App 连接失败或找不到工具 | 启动器日志里的 `local_tools.runtime.*`、实际 runtime 状态、该机 Tunnel ID、权限，以及 App 绑定是否匹配。 |
| OMEN 正常但 ROG 被识别为 OMEN | 在 ROG 的 `.env.local` 检查 `CODEX_PLUS_MACHINE_ID=rog`；核实生效的是正确组件目录。 |
| 本机工具正常，只有另一台失败 | 用对应机器的工具前缀；确认目标在线，从当前 gateway 核对到目标的 SSH 密钥认证、路径和 `dist/host-rpc.js`。 |
| 之前能用，现在 Windows App 离线 | 检查是否还在桌面登录会话，查看 runtime 退出日志。现有启动器在启动时确保 runtime，不保证退出后一直自动重连。 |
| 浏览器能访问 OpenAI，但 runtime 连不上控制面 | 确认是否需要在该机 `.env.local` 设置 `TUNNEL_HTTP_PROXY`。它只供 Tunnel 用，不改系统代理。 |

更多实现细节见[启动和生命周期](../design/local-tools-lifecycle.md)，渠道边界见[主机发布分支](../design/host-releases.md)。
