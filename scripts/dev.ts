import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const children: ChildProcess[] = [];
let stopping = false;

function start(command: string, args: string[], color: string): void {
  const child = spawn(process.execPath, args, { cwd: root, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, FORCE_COLOR: "1" } });
  children.push(child);
  const pipe = (stream: NodeJS.ReadableStream | null): void => {
    stream?.on("data", (chunk: Buffer) => process.stdout.write(`\u001b[${color}m[${command}]\u001b[0m ${chunk.toString()}`));
  };
  pipe(child.stdout);
  pipe(child.stderr);
  child.on("exit", (code) => {
    if (!stopping) {
      console.error(`${command} exited with code ${code}`);
      void stop(Number(code ?? 1));
    }
  });
}

async function stop(code = 0): Promise<void> {
  if (stopping) return;
  stopping = true;
  for (const child of children) if (child.exitCode === null) child.kill();
  process.exit(code);
}

start("API", ["services/local-api/src/server.ts"], "36");
start("WEB", ["node_modules/vite/bin/vite.js", "--config", "apps/web/vite.config.ts"], "35");
process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
