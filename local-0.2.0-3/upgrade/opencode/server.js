import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { OpencodeClient } from "./client.js";
/** opencode default ports and ones commonly held by long-running instances; never bind them. */
const RESERVED_PORTS = new Set([4096, 4097, 44098, 44099]);
async function freePort() {
    for (;;) {
        const port = await new Promise((resolve, reject) => {
            const srv = createServer();
            srv.once("error", reject);
            srv.listen(0, "127.0.0.1", () => {
                const addr = srv.address();
                srv.close(() => resolve(typeof addr === "object" && addr ? addr.port : 0));
            });
        });
        if (port && !RESERVED_PORTS.has(port))
            return port;
    }
}
const PID_DIR = join(process.env.XDG_RUNTIME_DIR ?? tmpdir(), "opencode-subagent-mcp");
function alive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    }
    catch {
        return false;
    }
}
/**
 * Kills opencode servers left behind by MCP processes that died without cleaning up
 * (e.g. SIGKILL). Each server is recorded as `<mcp pid>.json` while it runs.
 */
export function reapOrphans() {
    let files;
    try {
        files = readdirSync(PID_DIR);
    }
    catch {
        return;
    }
    for (const file of files) {
        const owner = Number(file.replace(/\.json$/, ""));
        if (!owner || alive(owner))
            continue;
        const path = join(PID_DIR, file);
        try {
            const { pid } = JSON.parse(readFileSync(path, "utf8"));
            const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8");
            if (cmdline.includes("serve") && cmdline.includes("opencode"))
                process.kill(pid, "SIGTERM");
        }
        catch {
            // Already gone, or not Linux: nothing to reap.
        }
        rmSync(path, { force: true });
    }
}
const exec = promisify(execFile);
async function getApiVersion(bin) {
    const { stdout } = await exec(bin, ["--version"], { timeout: 10_000 });
    const match = /^(?:opencode\s+)?v?([12])\.\d+\.\d+(?:[-+][\w.-]+)?$/m.exec(stdout.trim());
    if (!match)
        throw new Error(`Unsupported OpenCode version from ${bin}: ${stdout.trim()}`);
    return match[1] === "2" ? 2 : 1;
}
/** Spawns a private, password-protected `opencode serve` on a random loopback port. */
export async function startOpencodeServer(opts) {
    const apiVersion = await getApiVersion(opts.bin);
    if (apiVersion === 2 && opts.pure) {
        throw new Error('OpenCode 2 removed --pure. Set "pure": false in the MCP config only if you trust your OpenCode plugins and project configuration, or point opencodeBin at OpenCode 1.');
    }
    const port = await freePort();
    const url = `http://127.0.0.1:${port}`;
    const password = randomBytes(24).toString("base64url");
    const args = ["serve", "--hostname", "127.0.0.1", "--port", String(port)];
    if (opts.pure)
        args.push("--pure");
    const child = spawn(opts.bin, args, {
        env: {
            ...process.env,
            OPENCODE_SERVER_PASSWORD: password,
            OPENCODE_SERVER_USERNAME: "opencode",
        },
        stdio: ["ignore", "pipe", "pipe"],
    });
    // Poll the authenticated API, not the human-facing startup banner (changed in V2).
    const probe = new OpencodeClient(url, password, apiVersion);
    const started = Date.now();
    const timeoutMs = opts.timeoutMs ?? 20_000;
    let output = "";
    let failure;
    const onData = (chunk) => {
        output = (output + chunk.toString()).slice(-8_192);
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.once("error", (err) => {
        failure = err;
    });
    child.once("exit", (code, signal) => {
        failure = new Error(`opencode serve exited (${code ?? signal})`);
    });
    const unauthenticated = new OpencodeClient(url, "", apiVersion);
    try {
        for (;;) {
            if (failure)
                throw failure;
            const remaining = timeoutMs - (Date.now() - started);
            if (remaining <= 0)
                throw new Error(`opencode serve did not start within ${timeoutMs}ms`);
            const probeSignal = () => AbortSignal.timeout(Math.max(1, Math.min(500, remaining)));
            const health = await probe.health(probeSignal()).catch(() => undefined);
            // Each probe gets its own budget, and a slow answer is a retry, not a failed start.
            if (health?.healthy &&
                health.version.startsWith(`${apiVersion}.`) &&
                (await unauthenticated.rejectsUnauthorized(probeSignal()).catch(() => false))) {
                if (failure)
                    throw failure;
                break;
            }
            await new Promise((resolve) => setTimeout(resolve, 50));
        }
    }
    catch (error) {
        child.kill();
        throw new Error(`${error.message}\n${output}`, { cause: error });
    }
    finally {
        child.stdout.off("data", onData);
        child.stderr.off("data", onData);
    }
    // Keep draining output so the child never blocks on a full pipe.
    child.stdout.resume();
    child.stderr.resume();
    const pidFile = join(PID_DIR, `${process.pid}.json`);
    try {
        mkdirSync(PID_DIR, { recursive: true });
        writeFileSync(pidFile, JSON.stringify({ pid: child.pid, url }));
    }
    catch {
        // Orphan reaping is best effort.
    }
    child.once("exit", () => rmSync(pidFile, { force: true }));
    return {
        url,
        password,
        apiVersion,
        process: child,
        close() {
            if (child.exitCode === null)
                child.kill("SIGTERM");
            rmSync(pidFile, { force: true });
        },
    };
}
//# sourceMappingURL=server.js.map