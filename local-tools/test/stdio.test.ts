import assert from "node:assert/strict";
import { realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { makeAgentTemp } from "./support.js";

test("compiled CLI performs an MCP handshake over stdio", async () => {
  const temporary = await makeAgentTemp("codex-chat-stdio");
  await writeFile(path.join(temporary.directory, "stdio.txt"), "stdio works\n", "utf8");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.resolve("dist/cli.js"), "--stdio", "--root", temporary.directory],
    cwd: process.cwd(),
    stderr: "pipe",
  });
  const client = new Client({ name: "codex-chat-stdio-test", version: "1.0.0" });

  try {
    await client.connect(transport);
    const result = await client.callTool({ name: "workspace_info", arguments: {} });
    const workspaces = (result.structuredContent as { workspaces: Array<{ id: string; root: string }> }).workspaces;
    assert.equal(workspaces.length, 1);
    assert.equal(path.normalize(await realpath(workspaces[0].root)), path.normalize(await realpath(temporary.directory)));

    const timeoutStartedAt = Date.now();
    const timedOut = await client.callTool({
      name: "run_command",
      arguments: {
        workspace: workspaces[0].id,
        cwd: ".",
        command: process.platform === "win32"
          ? "Start-Process powershell.exe -NoNewWindow -ArgumentList '-NoProfile','-Command','Start-Sleep -Seconds 8'; Start-Sleep -Seconds 8"
          : "(sleep 8) & sleep 8",
        timeoutSeconds: 1,
      },
    });
    assert.equal((timedOut.structuredContent as { timedOut: boolean }).timedOut, true);
    assert.ok(Date.now() - timeoutStartedAt < 3_000, "stdio command timeout was held open by a descendant");
    const retry = await client.callTool({ name: "workspace_info", arguments: {} });
    assert.notEqual(retry.isError, true, JSON.stringify(retry));
  } finally {
    await transport.close().catch(() => undefined);
    await temporary.cleanup();
  }
});

test(
  "Windows tunnel wrapper strips tunnel-only environment before starting the MCP child",
  { skip: process.platform !== "win32" },
  async () => {
    const temporary = await makeAgentTemp("codex-chat-tunnel-stdio");
    const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
    const minimalPath = [
      path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0"),
      path.join(systemRoot, "System32"),
      systemRoot,
    ].join(";");
    const transport = new StdioClientTransport({
      command: path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      args: [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        path.resolve("scripts/start-tunnel-mcp.ps1"),
        "-Root",
        temporary.directory,
      ],
      cwd: process.cwd(),
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "path")),
        Path: minimalPath,
        CONTROL_PLANE_API_KEY: "test-control-plane-secret",
        OPENAI_API_KEY: "test-openai-secret",
        HTTPS_PROXY: "http://127.0.0.1:7897",
      },
      stderr: "pipe",
    });
    const client = new Client({ name: "codex-chat-tunnel-stdio-test", version: "1.0.0" });

    try {
      await client.connect(transport);
      const workspaceResult = await client.callTool({ name: "workspace_info", arguments: {} });
      const workspace = (workspaceResult.structuredContent as { workspaces: Array<{ id: string }> }).workspaces[0].id;
      const result = await client.callTool({
        name: "run_command",
        arguments: {
          workspace,
          cwd: ".",
          command:
            "if ($env:CONTROL_PLANE_API_KEY -or $env:OPENAI_API_KEY -or $env:HTTPS_PROXY) { exit 9 }; Write-Output 'tunnel-environment-stripped'",
        },
      });
      assert.notEqual(result.isError, true, JSON.stringify(result));
      assert.match(JSON.stringify(result.content), /tunnel-environment-stripped/);
    } finally {
      await transport.close().catch(() => undefined);
      await temporary.cleanup();
    }
  },
);

test("managed tunnel defaults to the user home rather than the installation directory", async () => {
  const { homedir } = await import("node:os");
  const win = process.platform === "win32";
  const transport = new StdioClientTransport({
    command: win ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "/bin/bash",
    // The SDK's allowlist omits Windows shell/module lookup variables.
    env: win ? Object.fromEntries(Object.entries(process.env).filter(
      ([name]) => ["path", "pathext", "psmodulepath", "comspec"].includes(name.toLowerCase())
    )) : undefined,
    args: win ? ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.resolve("scripts/start-tunnel-mcp.ps1")] : [path.resolve("scripts/start-tunnel-mcp.sh")],
    stderr: "pipe",
  });
  const client = new Client({ name: "managed-home-test", version: "1" });
  try {
    await client.connect(transport);
    const result = await client.callTool({ name: "workspace_info", arguments: {} });
    const [workspace] = (result.structuredContent as { workspaces: Array<{ id: string; root: string }> }).workspaces;
    assert.equal(path.relative(homedir(), workspace.root), "");
    const pwd = await client.callTool({ name: "run_command", arguments: { workspace: workspace.id, command: win ? "(Get-Location).Path" : "pwd" } });
    assert.equal(path.relative(homedir(), (pwd.structuredContent as { stdout: string }).stdout.trim()), "");
  } finally {
    await transport.close();
  }
});

test("routed MCP locates scripts independently of workspace overrides", async () => {
  const { machineDefinition, remoteRpcCommand } = await import("../src/machine-operations.js");
  for (const host of ["mac", "rog", "omen"] as const) {
    const target = machineDefinition(host);
    const args = remoteRpcCommand(target);
    assert.equal(args.at(-1), host === "mac" ? "/Users/meta" : "C:/Users/Meta");
    assert.ok(args.some(arg => arg.includes("/codex-plus/local-tools/scripts/host-rpc.")));
    const alternate = remoteRpcCommand({ ...target, workspaceRoot: target.workspaceRoot + "/Documents" });
    assert.deepEqual(alternate.slice(0, -1), args.slice(0, -1));
    assert.equal(alternate.at(-1), target.workspaceRoot + "/Documents");
  }
});
