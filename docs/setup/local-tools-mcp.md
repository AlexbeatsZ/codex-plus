# Local Tools MCP

这份指南配置的是 `codex-plus/local-tools`。如果只在本机的 MCP 客户端用，直接走 stdio；如果需要 ChatGPT 网页或云端任务访问电脑上的工作区，给每台电脑单独配置 Secure MCP Tunnel。

```text
ChatGPT → 选中的连接器 / Tunnel → 该机的 tunnel-client → 本机 local-tools（stdio）
                                                         └─ 指定了另一台电脑时：SSH → 目标机
```

Tunnel 是从电脑向外建连的，不需要在路由器开放入站端口，也不需要 Tailscale Serve。SSH 只用于从收到请求的电脑转到另一台；两台直接连各自的 Tunnel 时，不必依赖 SSH。

## 1. 安装组件

准备 Node.js 20+、Git 和项目源码；建议安装 ripgrep。以下命令基于仓库的 `main`，在仓库根目录执行。通过 ChatGPT 接入时才需要 Codex Plus 启动器；只在本机使用 stdio 时，构建后按[独立运行示例](../../local-tools/README.md#build-and-run)连接，跳过 Tunnel 客户端安装和第 2 步。

**macOS：**

```bash
npm --prefix local-tools ci
npm run local-tools:build
bash local-tools/scripts/install-tunnel-client.sh
```

**Windows PowerShell（不是 WSL）：**

```powershell
npm --prefix local-tools ci
npm run local-tools:build
.\local-tools\scripts\install-tunnel-client.ps1
```

构建产生 `local-tools/dist/cli.js` 和 `dist/host-rpc.js`。安装脚本把客户端放进组件的 `.tools/tunnel-client/`，Windows 脚本使用本项目的无控制台构建。组件安装或文档更新不会让已启动的进程自动切换到新版。

## 2. 连接 ChatGPT：配置 Secure MCP Tunnel

1. 在 [OpenAI Platform 的 Tunnels](https://platform.openai.com/settings/organization/tunnels) 为要接入的电脑创建 Tunnel 并记录 ID。接入多台时，每台创建一个，不要共用 ID。管理者需要创建权限；运行凭据只授予该 runtime 所需的权限，见[官方指南](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)。
2. 在**那台电脑**的 `local-tools/.env.local` 保存配置；该文件不进 Git。不要复制其他机器的文件，不要截图或粘贴密钥。建议将下面三行按机器填写，不依赖仓库内置默认 ID；示例值不能直接用。

   ```dotenv
   TUNNEL_ID=<这台机器的 Tunnel ID>
   TUNNEL_ALIAS=<自选的本机 alias，例如 local-tools-desktop>
   OPENAI_API_KEY=<这台机器的 Tunnel 运行密钥>
   CODEX_PLUS_MCP_APPROVAL_MODE=standard
   ```

   Tunnel ID 由平台分配；alias 是本地 runtime 的名称，可以自行取名。ChatGPT 里的 App 显示名称也可以独立设置。
3. 用该机正常的 Codex Plus 启动入口启动；登录自启模式 `--login-startup` 也会检查 MCP runtime，但不会主动打开 Codex 窗口。健康的 runtime 会被复用，不要另开第二个前台 Tunnel。Windows 用桌面登录会话启动；不要把远程 SSH 会话临时启动的进程当成长期服务。
4. 在 ChatGPT 中通过支持的[自定义 App 连接入口](https://developers.openai.com/plugins/deploy/connect-chatgpt)按 **Tunnel** 注册 App，并选择对应的 Tunnel；多机连接可以按设备分别命名。先审查工具权限，只启用确实需要的连接。App 列表有旧的工具描述时，刷新连接的工具定义后再验收。

托管 MCP 默认把登录用户主目录作为工作区。文件工具可读写该范围，命令以登录用户权限运行。项目操作先核对工作区，再给命令和 Git 工具设置相对路径 `cwd`。如需缩小文件范围，可以使用独立 stdio 的 `--root`。运行密钥用于 Tunnel，启动脚本会从 MCP 子进程的环境里清掉密钥。不要公开 `.env.local`、`.tunnel-client/`、账户快照、私网地址、SSH 私钥或运行日志。

## 3. 验证本机连接

先在 ChatGPT 只启用要验收的 App，调用 `workspace_info` 核对工作区，再读一份无敏感内容的项目文件。如果是本机 stdio 客户端，也可以执行同样的工具检查。对照实际的工作区路径，不要只看 App 名称或 Tunnel 显示在线。

### 可选：兼容的跨机 SSH 路由

只需直接连接各自工作区时，给每台电脑独立配 App 和 Tunnel 即可，不需要这一步。当前代码还兼容由一台机器通过 SSH 把工具请求转给另一台的预置路由；这部分不是任意设备的自动发现。

- `mac`、`omen`、`rog` 是代码里的固定路由槽，不要求你的电脑真的叫这些名字。Windows 未指定时默认用 `omen`。如需把另一台 Windows 主机分到 `rog` 槽，在该机的 `.env.local` 设 `CODEX_PLUS_MACHINE_ID=rog`；本机 stdio 直启则由客户端传入进程环境。
- 跨机前先在自己的 runtime 中通过进程环境设置 `CODEX_PLUS_{MAC,OMEN,ROG}_SSH_TARGET`、相应的 `_SSH_FALLBACK_TARGET` 、`_INSTALL_ROOT`（源码目录）和 `_WORKSPACE_ROOT`（工作目录）；不要使用仓库中维护者的默认地址。目标机要有已构建的 `dist/host-rpc.js`，SSH 必须能无交互认证。不要共享 `machine_info` 输出，其中含本地路径与 SSH 目标。
- 验收时只启用一台的 App，先调用 `machine_info` 核对当前 runtime 身份，再调用目标槽的 `mac_workspace_info`、`omen_workspace_info` 或 `rog_workspace_info` 核对远端工作区。无前缀工具只作用于收到请求的本机，不会自动选目标。

## 4. 排查连接问题

| 现象 | 先核对 |
| --- | --- |
| 本机 stdio 不启动 | Node 版本、构建产物、入口和工作区路径；本机模式参考[独立运行](../../local-tools/README.md#build-and-run)。 |
| App 连接失败或找不到工具 | 启动器日志里的 `local_tools.runtime.*`、实际 runtime 状态、该机 Tunnel ID、权限，以及 App 绑定是否匹配。 |
| 跨机工具选错 Windows 主机 | 核查 `CODEX_PLUS_MACHINE_ID`、工具前缀及 runtime 使用的组件目录。 |
| 本机工具正常，只有另一台失败 | 用对应机器的工具前缀；确认目标在线，从当前 gateway 核对到目标的 SSH 密钥认证、路径和 `dist/host-rpc.js`。 |
| 之前能用，现在 Windows App 离线 | 检查是否还在桌面登录会话，查看 runtime 退出日志。现有启动器在启动时确保 runtime，不保证退出后一直自动重连。 |
| 浏览器能访问 OpenAI，但 runtime 连不上控制面 | 确认是否需要在该机 `.env.local` 设置 `TUNNEL_HTTP_PROXY`。它只供 Tunnel 用，不改系统代理。 |

更多实现细节见[启动和生命周期](../design/local-tools-lifecycle.md)，维护者的渠道边界见[主机发布分支](../design/host-releases.md)。
