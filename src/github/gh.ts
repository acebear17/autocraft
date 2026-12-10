// The gh command as a function: arguments in, stdout out, a failure thrown with gh's own message. Reads that take a `Gh` seam
// (main CI, failure logs, the nightly run) use it, so tests replace gh without a process.
import { spawn } from "node:child_process";
import { readEnvFor } from "./read.ts";

export type Gh = (args: string[]) => Promise<string>;

export async function ghExec(args: string[]): Promise<string> {
  const env = await readEnvFor("gh", args);
  return new Promise((resolve, reject) => {
    const p = spawn("gh", args, { stdio: ["ignore", "pipe", "pipe"], ...(env ? { env } : {}) });
    let out = "", err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`gh ${args.slice(0, 2).join(" ")} failed: ${err.trim() || `exit code ${code}`}`))));
  });
}
