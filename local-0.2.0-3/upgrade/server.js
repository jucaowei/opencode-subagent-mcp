import { buildApproval, parseApproval } from "./approval.js";
import { setTimeout as delay } from "node:timers/promises";

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { loadAgentDefinitions } from "./agents.js";
import { formatAge, formatJob, formatResult } from "./format.js";
import { OpencodeClient } from "./opencode/client.js";
import { startOpencodeServer } from "./opencode/server.js";
import { PERMISSION_MODES } from "./permissions.js";
import { visible } from "./journal.js";
import { Runner, } from "./runner.js";
/** Read at runtime: package.json sits one level above both src/ and dist/. */
const VERSION = "0.2.0-local.3";
/** Well under the MCP clients' idle timeouts (Claude Code: 30 minutes). */
const HEARTBEAT_MS = 60_000;
const text = (t, isError = false) => ({
    content: [{ type: "text", text: t }],
    ...(isError && { isError }),
});
const guard = (fn) => async (args, extra) => {
    try {
        return await fn(args, extra);
    }
    catch (err) {
        return text(`Error: ${err.message}`, true);
    }
};
export function createServer(config) {
    const mcp = new McpServer({ name: "opencode-subagent-mcp", version: VERSION }, {
        instructions: "Runs subagents on opencode models (default: " +
            config.defaultModel +
            "). Use it like the built-in Agent tool when a cheaper or different model fits the task. " +
            "Tasks run in background by default. Save the id, use status with timeout_seconds and include_result=true until finished. Only recover can restart an interrupted job. " +
            "Steer a running task or continue a finished agent with send_message.",
    });
    // ---- opencode lifecycle -------------------------------------------------------------
    let serverPromise;
    /** Held synchronously so shutdown can kill the child from a signal handler. */
    let liveServer;
    const events = new AbortController();
    const client = async () => {
        if (serverPromise) {
            const current = await serverPromise.catch(() => undefined);
            if (current && current.server.process.exitCode === null && current.server.process.signalCode===null)
                return current.client;
            serverPromise = undefined;
        }
        serverPromise = (async () => {
            const server = await startOpencodeServer({ bin: config.opencodeBin, pure: config.pure });
            liveServer = server;
            const oc = new OpencodeClient(server.url, server.password, server.apiVersion);
            void oc.streamEvents((e) => runner.handleEvent(e), events.signal, () => void runner.resync());
            return { server, client: oc };
        })();
        return (await serverPromise).client;
    };
    // ---- permission prompts via MCP elicitation ------------------------------------------
    let promptChain = Promise.resolve();
    const host = {
        askPermission(job, req) {
            const ask = async () => {
                if (!mcp.server.getClientCapabilities()?.elicitation) {
                    return {
                        reply: "reject", reason:"unavailable",
                        message: "The MCP client cannot show permission prompts; this action was denied.",
                    };
                }
                const oc = await client();
                // Another approval can resolve queued native requests. Never replay a decision.
                if (oc.apiVersion === 2) {
                    const pending = await oc.pendingPermissions(req.sessionID).catch(() => undefined);
                    if (pending && !pending.some(e => e.properties.id === req.id))
                        return { resolved: true };
                }
                if (job.status !== "running" || job.stopped) return { reply: "reject" };
                const form = buildApproval(job, req, oc.apiVersion === 2);
                return parseApproval(form, await mcp.server.elicitInput(form));
            };
            const next = promptChain.then(ask, ask);
            promptChain = next.catch(() => undefined);
            return next;
        },
    };
    const runner = new Runner(config, client, host);
    const resolveCwd = async (cwd) => {
        let base = process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
        if (mcp.server.getClientCapabilities()?.roots) {
            try {
                const { roots } = await mcp.server.listRoots(undefined, { timeout: 5_000 });
                const root = roots.find((r) => r.uri.startsWith("file://"));
                if (root)
                    base = fileURLToPath(root.uri);
            }
            catch {
                // Fall back to the environment.
            }
        }
        return cwd ? resolve(base, cwd) : base;
    };
    /**
     * Waits for a job, streaming its tool activity as MCP progress notifications. A heartbeat
     * keeps quiet stretches (long model turns) from tripping the client's idle timeout.
     * Cancellation detaches this listener. Only an explicit stop should abort the job.
     */
    const foregroundReport = async (job, extra) => {
        const token = extra._meta?.progressToken;
        let progress = 0;
        const notify = (message) => {
            if (token === undefined)
                return;
            void extra
                .sendNotification({
                method: "notifications/progress",
                params: { progressToken: token, progress: ++progress, message },
            })
                .catch(() => undefined);
        };
        job.listeners??=new Set();
        job.listeners.add(notify);
        job.onProgress = message => { for(const fn of job.listeners)fn(message); };
        const heartbeat = setInterval(() => notify(`still running · ${job.turns} turns · ${formatAge(job)}`), HEARTBEAT_MS);
        heartbeat.unref();
        let release;
        const detached = new Promise(r=>release=r);
        const onCancel = () => release(undefined);
        if(extra.signal.aborted) onCancel();
        extra.signal.addEventListener("abort", onCancel, { once: true });
        try {
            const result=await Promise.race([job.done,detached]);
            if (!result)
                return text(`Agent ${job.id} is still running.\n${formatJob(job)}`);
            return {
                ...text(formatResult(result), result.status === "failed"),
                ...(result.structured !== undefined &&
                    typeof result.structured === "object" && {
                    structuredContent: result.structured,
                }),
            };
        }
        finally {
            clearInterval(heartbeat);
            extra.signal.removeEventListener("abort", onCancel);
            job.listeners.delete(notify);
        }
    };
    // ---- tools ----------------------------------------------------------------------------
    mcp.registerTool("agent", {
        title: "opencode subagent",
        description: "Launch a subagent that runs on an opencode model (default " +
            config.defaultModel +
            ") in the current project. Mirrors the built-in Agent tool: give a self-contained task " +
            "prompt; the agent starts with no conversation context and returns only its final report. " +
            "subagent_type accepts Claude agent definitions from .claude/agents/ (their prompt, tools, " +
            "permissionMode and maxTurns apply) or opencode agents (general, explore, plan, build). " +
            "isolation 'worktree' runs it in a temporary git worktree off the default branch, removed " +
            "if unchanged. Background by default. Collect results with status(include_result=true). Model is pinned to " +
            "opencode-go/deepseek-v4.1-flash, effort defaults to high.",
        inputSchema: {
            description: z.string().describe("Short (3-5 word) description of the task"),
            prompt: z.string().describe("The task for the agent to perform"),
            subagent_type: z
                .string()
                .optional()
                .describe("Claude agent definition name or opencode agent name (default: general)"),
            model: z
                .string()
                .optional()
                .describe(`opencode model as provider/model (default: ${config.defaultModel})`),
            isolation: z.enum(["worktree"]).optional(),
            permission_mode: z
                .enum(PERMISSION_MODES)
                .optional()
                .describe(`Permission mode (default: ${config.defaultPermissionMode})`),
            tools: z
                .array(z.string())
                .optional()
                .describe("Allowlist of tools (Claude or opencode names)"),
            disallowed_tools: z.array(z.string()).optional(),
            max_turns: z
                .number()
                .int()
                .positive()
                .optional()
                .describe("OpenCode 1 only; rejected on OpenCode 2"),
            effort: z
                .string()
                .optional()
                .describe("Model variant/reasoning effort, e.g. low, high, max"),
            output_schema: z
                .record(z.string(), z.unknown())
                .optional()
                .describe("JSON Schema the final answer must satisfy; returned as structured output"),
            run_in_background: z.boolean().optional(),
            cwd: z.string().optional().describe("Working directory (default: the project directory)"),
        },
    }, guard(async (args, extra) => {
        const cwd = await resolveCwd(args.cwd);
        const defs = await loadAgentDefinitions(cwd);
        const definition = args.subagent_type ? defs.get(args.subagent_type) : undefined;
        const job = await runner.start({
            description: args.description,
            prompt: args.prompt, 
            cwd,
            definition,
            opencodeAgent: definition ? undefined : args.subagent_type,
            model: args.model,
            permissionMode: args.permission_mode,
            isolation: args.isolation,
            tools: args.tools,
            disallowedTools: args.disallowed_tools,
            maxTurns: args.max_turns,
            effort: args.effort,
            schema: args.output_schema,
        });
        if (args.run_in_background!==false) {
            return text(`Started agent ${job.id} in the background ("${job.description}", ${job.model}). ` +
                "Use status with include_result=true to collect the result.");
        }
        return foregroundReport(job, extra);
    }));
    mcp.registerTool("send_message", {
        title: "Continue an opencode subagent",
        description: "Send a follow-up message to a finished opencode subagent by agent_id. It resumes with its " +
            "full previous history (and its worktree, if one was kept) and returns its new final report. " +
            "Also works for agent_ids from before a restart of the MCP server or Claude Code session, " +
            "use recover for interrupted tasks.",
        inputSchema: {
            agent_id: z.string(),
            message: z.string(),
            max_turns: z
                .number()
                .int()
                .positive()
                .optional()
                .describe("OpenCode 1 only; rejected on OpenCode 2"),
            run_in_background: z.boolean().optional(),
        },
    }, guard(async (args, extra) => {
        const job = await runner.resume(args.agent_id, args.message, args.max_turns);
        if (args.run_in_background!==false)
            return text(`Resumed agent ${job.id} in the background.`);
        return foregroundReport(job, extra);
    }));
    const json=data=>text(JSON.stringify(data));
    mcp.registerTool("status",{
        description:"Read-only job status. Poll until completion, timeout or a permission request. Set include_result=true for result.text, result.structured, result.error and usage. No model call, recovery or interruption. Phase is last observed activity, timestamps are Unix ms. writes counts successful edit tools.",
        inputSchema:{agent_id:z.string(),timeout_seconds:z.number().min(0).max(120).optional(),include_result:z.boolean().default(false)},
        annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false}
    },guard(async (args,extra)=>{
        const until=Date.now()+1000*(args.timeout_seconds ?? 0);
        for (;;) {
            const row=runner.snapshot(args.agent_id,args.include_result);
            const left=until-Date.now();
            if (row.status!=="running" || row.permissionsPending || left<=0 || extra.signal.aborted)
                return json(row);
            await delay(Math.min(left,750),undefined,{signal:extra.signal});
        }
    }));
    mcp.registerTool("history",{
        description:"Persistent task metadata in one workspace, newest first. Does not launch a model.",
        inputSchema:{cwd:z.string().optional(),limit:z.number().int().min(1).max(500).default(50)},
        annotations:{readOnlyHint:true}
    },guard(async args=>json(runner.journal.list(await resolveCwd(args.cwd)).slice(0,args.limit).map(visible))));
    mcp.registerTool("steer",{
        description:"Queue an additional user instruction in an active OpenCode 2 session. Does not preempt an ongoing step. Check the final result with status(include_result=true).",
        inputSchema:{agent_id:z.string(),message:z.string().trim().min(1)}
    },guard(async args=>json(await runner.steer(args.agent_id,args.message))));
    mcp.registerTool("recover",{
        description:"Use inspect_only=true to import a legacy result or check an interruption without running the model. Otherwise explicitly continue an interrupted job with message in its original cwd.",
        inputSchema:{agent_id:z.string(),cwd:z.string(),message:z.string().trim().min(1).optional(),inspect_only:z.boolean().default(false)}
    },guard(async args=>{
        const row=runner.snapshot(args.agent_id);
        if(resolve(row.directory)!==await resolveCwd(args.cwd))
            throw Error("Need original cwd");
        if(args.inspect_only) {
            if(row.status==="running") throw Error("Task still active. Use status.");
            return json(await runner.inspectStored(row.id));
        }
        if(row.status!=="interrupted" || !args.message)
            throw Error("Need an interrupted task and a continuation message");
        const job=await runner.resume(args.agent_id,"Inspect existing work before continuing. Preserve original permissions, avoid duplicate operations, and verify any partial changes.\n"+args.message,undefined,true);
        return json(runner.snapshot(job.id,true));
    }));
    mcp.registerTool("stop", {
        title: "Stop an opencode subagent",
        description: "Abort a running opencode subagent. Returns what it produced so far. agent_ids from before " +
            "a restart of the MCP server still work.",
        inputSchema: { agent_id: z.string() },
    }, guard(async (args) => {
        const job = await runner.stop(args.agent_id);
        const result = await job.done;
        return text(formatResult(result));
    }));
    mcp.registerTool("list", {
        title: "List opencode subagents",
        description: "List this session's opencode subagents and the available agent types. It shows agents " +
            "started or used since this MCP server started; agents from before a restart are not " +
            "listed but their agent_id still works with status, send_message and recover.",
        inputSchema: { cwd: z.string().optional() },
        annotations: { readOnlyHint: true },
    }, guard(async (args) => {
        const cwd = await resolveCwd(args.cwd);
        const defs = [...(await loadAgentDefinitions(cwd)).values()];
        const oc = await client();
        const agents = (await oc.agents(cwd)).filter((a) => a.mode !== "primary" || ["build", "plan"].includes(a.name));
        const jobs = runner.list();
        const previous=runner.journal.list(cwd).filter(r=>!runner.jobs.has(r.id)).slice(0,20).map(visible);
        return text([
            "Agents:",
            ...(jobs.length ? jobs.map(formatJob) : ["(none)"]),
            "",
            ...(previous.length?["Previous workspace tasks (use history for more):",...previous.map(r=>"- "+r.id+" ["+r.status+"] "+r.description)]:[]),
            "Claude agent definitions (subagent_type):",
            ...(defs.length
                ? defs.map((d) => `- ${d.name}${d.description ? `: ${d.description}` : ""}`)
                : ["(none)"]),
            "",
            "opencode agents (subagent_type):",
            ...agents.map((a) => `- ${a.name}${a.description ? `: ${a.description.split("\n")[0]}` : ""}`),
            "",
            `Default model: ${config.defaultModel} · default permission mode: ${config.defaultPermissionMode}`,
        ].join("\n"));
    }));
    const shutdown = () => {
        events.abort();
        liveServer?.close();
    };
    return { mcp, shutdown };
}
