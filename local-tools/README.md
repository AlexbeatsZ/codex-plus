# Codex Chat Local Tools

A tool-only MCP component embedded in the `codex-plus` repository that gives Codex ChatGPT mode access to explicitly selected local coding workspaces and the local Codex guidance used to work in them.

It intentionally does **not** contain the browser automation, ChatGPT response proxy, answer scraping, model injection, or UI modifications from [`miuuyy/codex-chatgpt-web`](https://github.com/miuuyy/codex-chatgpt-web).

## Included tools

- Discover configured workspaces.
- List files and search text with ripgrep.
- Read bounded text ranges and supported images.
- Validate and apply unified Git patches.
- Run PowerShell on Windows or Bash on Linux/macOS.
- Inspect Git status and diffs.
- Inject the effective global and configured workspace-root `AGENTS.md` instruction chain into MCP initialization, then reload nested/current chains on demand.
- Discover Codex skills by metadata, load one matching `SKILL.md`, then fetch only the referenced resources needed for the task.

Path-based tools enforce configured workspace roots. `run_command` starts inside a workspace but is **not** an OS sandbox: it has the permissions and network access of the account running this server. Foreground commands default to 30 seconds and are capped at 45 seconds; a timeout terminates the spawned process tree and force-closes inherited pipes so one descendant cannot block the shared Tunnel stdio channel. Split or background longer work and inspect it in later calls.

For a private runtime whose operator has pre-authorized all local actions, set `CODEX_PLUS_MCP_APPROVAL_MODE=unrestricted` in the ignored `.env.local`. This suppresses ChatGPT/Codex action-time prompts for `apply_patch` and `run_command` (including `windows_*` / `mac_*` variants) without changing their actual authority. The default is `standard`, which publishes the normal destructive/open-world annotations.

## Mac / OMEN / ROG routing

See the [three-host setup guide](../docs/setup/local-tools-mcp.md) for per-machine Tunnel registration, identity and SSH routing. Use `mac_*`, `omen_*` or `rog_*` to name an explicit target. Unprefixed tools run on the host that received the request; `machine_info` can identify it. Do not publish its output: it includes local paths and SSH targets.

## Codex context synchronization

The context bridge injects the global and configured workspace-root `AGENTS` chain into the MCP `initialize` response. The payload follows Codex precedence, is deduplicated across workspaces, and is bounded by `project_doc_max_bytes` (32 KiB by default), so the connected AI sees those instructions before choosing or calling a tool.

Skills continue to use progressive disclosure instead of placing every skill body in the MCP prompt:

1. MCP metadata exposes a compact, bounded catalog of skill names and descriptions for implicit matching.
2. `list_codex_skills` refreshes and filters the full metadata-only catalog when needed.
3. `load_codex_skill` loads exactly one current `SKILL.md` and returns a resource inventory.
4. `read_codex_skill_resource` reads only a referenced file or supported image needed by that skill.

`codex_instructions` loads the current global and project `AGENTS` chain for a target directory, including override precedence and Codex's configured project-document size limit. Use it for nested instructions or changes made after the long-running MCP process started; source bodies are read on every call. The startup AGENTS payload and compact trigger catalog are rebuilt when the MCP process starts.

Discovery includes `~/.codex/skills`, `~/.agents/skills`, applicable repository `.agents/skills`, enabled/installed Codex plugin caches, and extra roots supplied by `--skill-root` or `CODEX_CHAT_SKILL_ROOTS`. This mirrors local Codex-visible guidance only; OpenAI's platform system/developer prompts are private runtime inputs and cannot be read by this server.

## Requirements

- Node.js 20 or newer.
- `git`; ripgrep is preferred when available, with a bounded Node.js fallback for file listing/text search when `rg` is absent or not executable.
- PowerShell on Windows, Bash on Linux/macOS.
- Passwordless OpenSSH between the Windows and Mac hosts for cross-machine routing.

## Build and run

```powershell
cd C:\path\to\codex-plus\local-tools
npm ci
npm run build
.\scripts\start.ps1 -Root C:\path\to\YourProject
```

The server listens at `http://127.0.0.1:3344/mcp`; `http://127.0.0.1:3344/healthz` is a small local health check. Add more roots by passing an array:

```powershell
.\scripts\start.ps1 -Root C:\Project\One,C:\Project\Two
```

For a client that launches a stdio MCP process directly:

```powershell
node .\dist\cli.js --stdio --root C:\path\to\YourProject
```

Optional context controls:

```powershell
node .\dist\cli.js --stdio --root C:\Project\One --codex-home C:\Users\Meta\.codex --skill-root C:\Project\SharedSkills
node .\dist\cli.js --stdio --root C:\Project\One --no-codex-context
```

## Codex plugin descriptor

The repository includes `.codex-plugin/plugin.json` and `.mcp.json`. The descriptor expects the loopback HTTP server to be running on port 3344. No widget or copied static skill bundle is included: MCP injects the bounded AGENTS chain at startup and reads nested instructions and skill bodies from their current local sources when requested.

## Connect from ChatGPT mode

ChatGPT cannot directly dial a private loopback endpoint. Use the [setup guide](../docs/setup/local-tools-mcp.md#3-每台单独建-tunnel再由启动器启动) to configure a distinct Secure MCP Tunnel per machine, then register and verify each ChatGPT connection. The normal setup uses the Codex Plus launcher to manage the runtime. The local HTTP and stdio examples above do not need a Tunnel.

Official references:

- [Build an MCP server](https://developers.openai.com/plugins/build/mcp-server)
- [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)
- [Connect from ChatGPT](https://developers.openai.com/plugins/deploy/connect-chatgpt)
- [Build skills](https://developers.openai.com/codex/skills)
- [Custom instructions with AGENTS.md](https://developers.openai.com/codex/guides/agents-md)

## Checks

```powershell
npm run check
```

The test suite creates disposable workspaces only under `C:\Users\Meta\AppData\Local\Temp\.agents\` on Windows or `/tmp/.agents/` elsewhere.
