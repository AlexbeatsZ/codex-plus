// Connect two deliberately isolated test homes without weakening the production
// requirement that the broker can read the native client's own rollout.
import fs from "node:fs";
import path from "node:path";

export function exposeNativeTraces(clientHome, models) {
  const brokerHome = process.env.CODEX_PLUS_NATIVE_TRACE_HOME;
  if (!brokerHome) throw new Error("Pass the isolated CODEX_PLUS_NATIVE_TRACE_HOME");
  fs.mkdirSync(brokerHome, { recursive: true });
  const source = path.join(clientHome, "sessions");
  const link = path.join(brokerHome, "sessions");
  fs.mkdirSync(source, { recursive: true });
  fs.symlinkSync(source, link, process.platform === "win32" ? "junction" : "dir");
  fs.writeFileSync(path.join(brokerHome, "models_cache.json"), JSON.stringify({ models }));
  return () => fs.unlinkSync(link);
}
