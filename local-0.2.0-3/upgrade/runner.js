import { Journal, alive, record, visible } from "./journal.js";
import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toOpencodeTools } from "./agents.js";
import { parseModel } from "./config.js";
import { structuredReply } from "./opencode/structured.js";
import { restrictV2Rules } from "./opencode/v2.js";
import { buildRuleset, loadClaudePermissions, } from "./permissions.js";
import { createWorktree, finalizeWorktree, } from "./worktree.js";
/** Longest provider backoff to sit through before failing the run instead. */
const retrySeconds = Number(process.env.OPENCODE_SUBAGENT_RETRY_SECONDS ?? 0);
if (!Number.isFinite(retrySeconds) || retrySeconds<0) throw Error("Invalid retry seconds");
const MAX_RETRY_BACKOFF_MS = retrySeconds ? 1000*retrySeconds : Infinity;
export const MODEL="opencode-go/deepseek-v4.1-flash";
/** Tools subagents never get, matching native behaviour (no nested agents, no user questions). */
const ALWAYS_DISABLED = ["task", "question"];
/** Error for an agent adopted from disk whose last run never finished (the server restarted). */
const INTERRUPTED = 'interrupted: the MCP server restarted while this agent was running. Inspect prior work before calling recover.';
/**
 * Errors that mean the model cannot be reached as configured: V1 reports an unknown model only
 * in the message text, V2 types it (no route to the model or provider, auth, no Go access).
 */
const SETUP_ERRORS = new Set(["provider.no-route", "provider.auth", "provider.go-access"]);
function describeError(err) {
    const message = err.data?.message ?? err.name ?? "unknown error";
    return SETUP_ERRORS.has(err.name ?? "") || /model not found/i.test(message)
        ? `${message.split("\n")[0]} Check the model name (\`opencode models\` lists them) and that its provider is logged in (\`opencode auth login\`).`
        : message;
}
export class Job {
    description;
    directory;
    model;
    permissionMode;
    prompt;
    ruleset;
    worktree;
    repoCwd;
    id;
    status = "running";
    turns = 0;
    startedAt = Date.now();
    finishedAt;
    result;
    /** Progress sink of whichever MCP call is currently waiting on this job. */
    onProgress;
    /** Server-side creation time floor for messages that belong to the current run. */
    promptedAt = 0;
    /** Session usage totals before the current run; usage is reported as the delta. */
    usageBase = emptyUsage();
    maxTurns;
    hitMaxTurns = false;
    stopped = false;
    lastError;
    validateOutput;
    /** Re-asks sent in the current run after an answer that did not fit output_schema. */
    schemaReasks = 0;
    seenParts = new Set();
    settle;
    done;
    constructor(id, description, directory, model, permissionMode, prompt, ruleset, worktree, repoCwd) {
        this.description = description;
        this.directory = directory;
        this.model = model;
        this.permissionMode = permissionMode;
        this.prompt = prompt;
        this.ruleset = ruleset;
        this.worktree = worktree;
        this.repoCwd = repoCwd;
        this.id = id;
        this.reset();
    }
    reset() {
        this.status = "running";
        this.startedAt=Date.now();
        this.lastActivity=this.startedAt;
        this.result=undefined;
        this.phase="starting";
        this.retryAt=undefined;
        this.permissionEvents=[];
        this.toolsStarted=this.toolsCompleted=this.writes=this.toolFailures=this.steers=this.permissionsPending=0;
        this.lastTool=undefined;
        this.seenParts.clear();
        this.turns = 0;
        this.hitMaxTurns = false;
        this.stopped = false;
        this.lastError = undefined;
        this.schemaReasks = 0;
        this.finishedAt = undefined;
        this.done = new Promise((resolve) => (this.settle = resolve));
    }
    finish(result) {
        this.status = result.status;
        this.result = result;
        this.finishedAt = Date.now();
        this.persist?.();
        this.settle(result);
    }
}
export class Runner {
    config;
    client;
    host;
    jobs = new Map();
    /** Session id (including opencode child sessions) → owning job. */
    owners = new Map();
    handledPermissions = new Set();
    finalizing = new Set();
    poller;
    constructor(config, client, host) {
        this.config = config;
        this.client = client;
        this.host = host;
        this.journal=new Journal();
    }
    track(job) {
        job.persist=()=>{
            try { this.journal.save(record(job)); job.journalError=false; }
            catch { job.journalError=true; }
        };
        job.touch=(phase,immediate=true)=>{
            job.lastActivity=Date.now();
            job.phase=phase;
            if(phase!=="retrying")job.retryAt=undefined;
            if(immediate || job.lastActivity-(job.lastSaved??0)>5000) {
                job.lastSaved=job.lastActivity;
                job.persist();
            }
        };
    }
    snapshot(id, includeResult=false) {
        const job=this.jobs.get(id);
        const live=job && (job.status==="running" || job.journalError);
        const stored=live ? undefined : this.journal.get(id);
        if (!stored && !job) throw Error("Unknown agent id. Check history in the original workspace.");
        const row=stored ?? record(job);
        const view=visible(row);
        if (!stored) view.journalError=!!job.journalError;
        if (view.status==="interrupted") {
            view.recovery={tool:"recover", cwd:view.directory, inspect_only:true};
        } else if (includeResult && view.status!=="running") {
            if (row.result && row.result.agentId===id && row.result.status===view.status)
                view.result=row.result;
            else view.resultUnavailable="No cached report. Use recover with inspect_only=true and the original cwd.";
        }
        return view;
    }
    async inspectStored(id) {
        return this.journal.exclusive(id,async()=>{
            const row=this.snapshot(id,true);
            if(row.result || row.status==="running") return row;
            const job=await this.adopt(id);
            if(row.status!=="interrupted" && job.result && job.status===row.status) {
                const saved=this.journal.get(id);
                this.journal.save({...saved,result:job.result});
            }
            return this.snapshot(id,true);
        });
    }
    async steer(id,message) {
        const job=this.jobs.get(id);
        if(!job || job.status!=="running" || job.stopped || job.steering || job.phase==="finishing")
            throw Error("Steer requires a running local agent; check status or use send_message after completion");
        job.steering=true;
        try {
            const oc=await this.client();
            if (oc.apiVersion!==2) throw Error("Steer requires OpenCode 2");
            if(job.status!=="running" || job.stopped) throw Error("Task ended; use send_message");
            // Queue in OpenCode itself. No interruption, no duplicate prompt on transport errors.
            const {data}=await oc.request("POST","/api/session/"+id+"/prompt",{body:{text:message}});
            oc.v2Prompts.set(id,data.id);
            job.steers++;
            job.lastError=undefined;
            job.touch("follow-up queued");
            return {agent_id:id,queued:true,message_id:data.id};
        } finally { job.steering=false; this.maybeComplete(id); }
    }
    list() {
        return [...this.jobs.values()];
    }
    running() {
        return this.list().filter((j) => j.status === "running").length;
    }
    async start(opts) {
        if (this.running() >= this.config.maxConcurrent) {
            throw new Error(`too many running agents (maxConcurrent=${this.config.maxConcurrent})`);
        }
        const oc = await this.client();
        const def = opts.definition;
        const maxTurns = opts.maxTurns ?? def?.maxTurns;
        requireTurnCap(oc, maxTurns);
        const validateOutput = oc.apiVersion === 2 && opts.schema ? structuredReply(opts.schema) : undefined;
        const tools = opts.tools ?? def?.tools;
        const isolation = opts.isolation ?? def?.isolation;
        const mode = opts.permissionMode ?? def?.permissionMode ?? this.config.defaultPermissionMode;
        const model = opts.model ?? def?.model ?? this.config.defaultModel;
        if (model!==MODEL) throw Error("This installation requires "+MODEL);
        if(opts.autoRecover)
            throw Error("Automatic recovery removed. Use recover explicitly, even for read-only tasks.");
        const worktree = isolation
            ? await createWorktree(opts.cwd, `agent-${randomBytes(4).toString("hex")}`)
            : undefined;
        const directory = worktree?.cwd ?? opts.cwd;
        let ruleset = buildRuleset({
            mode, v2:oc.apiVersion===2, nativeDefaults:oc.apiVersion===2 && !tools?.length,
            claude: await loadClaudePermissions(worktree?.repoRoot ?? opts.cwd),
            isolated: Boolean(worktree),
            disallowedTools: await this.deniedPermissions(oc, directory, {
                allow: oc.apiVersion === 2 ? undefined : tools,
                deny: [...(def?.disallowedTools ?? []), ...(opts.disallowedTools ?? [])],
            }),
        });
        if (oc.apiVersion === 2) {
            // V2 offers more capable administrative/background tools. Don't grant them merely
            // because the V1 default covered ordinary tools, and keep plan mode read-only.
            if (mode === "plan") {
                ruleset = [
                    { permission: "*", pattern: "*", action: "deny" },
                    ...["read", "glob", "grep", "webfetch", "websearch"].map((permission) => ({ permission, pattern: "*", action: "allow" })),
                    ...ruleset.filter((rule) => rule.action !== "allow"),
                ];
            }
            if (tools?.length) {
                const allowed = toOpencodeTools(tools)
                    .map(permissionOf)
                    .map((id) => (id === "shell" ? "bash" : id));
                ruleset = restrictV2Rules(ruleset, allowed);
            }
            ruleset.push(...[
                "automation*",
                "machine*",
                "opencode*",
                "subagent*",
                "codemode*",
                "question",
                "interrupt",
                "cancel",
            ].map((permission) => ({ permission, pattern: "*", action: "deny" })));
        }
        const system = [
            def?.prompt,
            worktree &&
                `You are working in an isolated git worktree at ${worktree.path} (branch ${worktree.branch}, ` +
                    `based on ${worktree.baseRef}). Stay inside it. Commit your work there when it is complete.`,
        ]
            .filter(Boolean)
            .join("\n\n");
        const prompt = {
            model: parseModel(model),
            agent: opts.opencodeAgent ?? "general",
            ...(system && { system }),
            variant: opts.effort ?? def?.effort ?? "high",
            ...(opts.schema && {
                format: { type: "json_schema", schema: opts.schema, retryCount: 2 },
            }),
        };
        const session = await oc
            .createSession(directory, {
            title: opts.description,
            permission: ruleset,
        }, prompt)
            .catch(async (error) => {
            if (worktree)
                await finalizeWorktree(worktree).catch(() => undefined);
            throw error;
        });
        const job = new Job(session.id, opts.description, directory, model, mode, prompt, ruleset, worktree, opts.cwd);
        this.track(job);
        job.maxTurns = maxTurns;
        job.validateOutput = validateOutput;
        this.jobs.set(job.id, job);
        this.owners.set(job.id, job);
        await this.send(job, opts.prompt);
        return job;
    }
    /**
     * Returns the job for an agent id, loading it from its opencode session when it belongs to an
     * earlier MCP process. Adopted sessions are not running here, so their state is derived from
     * their stored messages. Throws when opencode has no such session.
     */
    async adopt(agentId) {
        const saved=this.journal.get(agentId);
        if(saved?.status==="running" && saved.pid!==process.pid && alive(saved.pid))
            throw Error("Agent is active in another MCP process. Use status; do not start a duplicate.");
        const known = this.jobs.get(agentId);
        if (known && (!saved || saved.pid===process.pid || known.observedAt===saved.updatedAt))
            return known;
        const oc = await this.client();
        let session;
        try {
            session = await oc.getSession(agentId);
        }
        catch {
            throw new Error(`unknown agent ${agentId}`);
        }
        if(oc.apiVersion!==2 || session.model?.providerID+"/"+session.model?.id!==MODEL)
            throw Error("Cannot verify persisted OpenCode 2 model "+MODEL);
        const mode = saved?.permissionMode ?? this.config.defaultPermissionMode;
        const ruleset = buildRuleset({
            mode,
            claude: await loadClaudePermissions(session.directory),
            isolated: false,
            disallowedTools: ALWAYS_DISABLED,
        });
        const job = new Job(session.id, session.title, session.directory, MODEL, mode, {
            model: parseModel(MODEL), variant:session.model?.variant ?? "high",
            agent: "general",
            // V2 already persists the full system/schema instructions in the session.
            // Re-sending just the schema here would replace the combined entry. Adopt
            // the validator below without rewriting the instructions on resume.
            ...(oc.apiVersion === 1 &&
                session.outputSchema && {
                format: { type: "json_schema", schema: session.outputSchema },
            }),
        }, ruleset);
        this.track(job);
        if (saved) {
            for(const k of ["startedAt","lastActivity","turns","toolsStarted","toolsCompleted","toolFailures","lastTool","writes","steers","usageBase","permissionEvents","repoCwd"])
                if (saved[k]!==undefined) job[k]=saved[k];
        }
        job.adopted=true; job.observedAt=saved?.updatedAt;
        if(session.outputSchema)
            job.validateOutput = structuredReply(session.outputSchema);
        // Settling a stored answer must not start a new model call; resume resets this.
        job.schemaReasks = SCHEMA_REASKS;
        await this.settleAdopted(oc, job, saved);
        this.jobs.set(job.id,job);
        this.owners.set(job.id,job);
        return job;
    }
    /**
     * Finishes an adopted job from its stored messages: a final assistant message that completed
     * normally goes through the normal completion path, anything else (unfinished or unanswered)
     * finished as stopped with an interruption error, since the server running it is gone.
     */
    async settleAdopted(oc, job, saved) {
        const messages = await oc.recentMessages(job.directory, job.id);
        const last = messages.at(-1);
        // OpenCode 2 closes a step cut off by its server shutting down with an abort error;
        // that run did not finish either.
        const completed = last?.info.role === "assistant" &&
            last.info.error?.name !== "MessageAbortedError" &&
            Boolean(last.info.time?.completed || last.info.error);
        const interrupted=!completed || last?.info.finish==="tool-calls";
        job.stopped=interrupted || saved?.status==="stopped";
        await this.complete(job, interrupted ? INTERRUPTED : undefined, messages);
        if (!interrupted && saved && visible(saved).status==="interrupted") {
            const latest=this.journal.get(job.id);
            if(latest?.updatedAt===saved.updatedAt && latest.pid===saved.pid)
                this.journal.save({...saved,result:job.result,usage:record(job).usage,status:job.status,phase:job.status,updatedAt:Date.now(),finishedAt:job.finishedAt});
        }
    }
    /** Resumes an agent with a new message, keeping its full history (SendMessage parity). */
    async resume(agentId, message, maxTurns, recovery=false) {
        return this.journal.exclusive(agentId, async()=>{
            if(this.running()>=this.config.maxConcurrent) throw Error("Too many running agents");
            const saved=this.journal.get(agentId);
            if(saved?.isolated && !this.jobs.get(agentId)?.worktree) throw Error("Check original worktree before restarting an isolated task");
            if(recovery && (!saved || visible(saved).status!=="interrupted")) throw Error("Only interrupted tasks may recover");
            if(!recovery && saved && visible(saved).status==="interrupted")
                throw Error("Interrupted task. Use recover in the original cwd.");
            if(recovery) {
                const prior=await this.adopt(agentId);
                if(prior.status!=="stopped") return prior;
            }
            return this.resumeLocked(agentId,message,maxTurns);
        });
    }
    async resumeLocked(agentId, message, maxTurns) {
        if (maxTurns !== undefined)
            requireTurnCap(await this.client(), maxTurns);
        const job = await this.adopt(agentId);
        if (job.status === "running") {
            throw new Error(`agent ${agentId} is still running; wait for it or stop it first`);
        }
        if (job.worktree && !job.result?.worktree?.kept) {
            // The worktree was cleaned up because it had no changes; give the agent a fresh one.
            job.worktree = await createWorktree(job.repoCwd ?? job.worktree.repoRoot, job.worktree.path.split("/").pop());
            job.directory = job.worktree.cwd;
        }
        this.track(job); job.adopted=false;
        job.reset();
        job.maxTurns = maxTurns ?? job.maxTurns;
        await this.send(job, message);
        return job;
    }
    async send(job, text) {
        const oc = await this.client();
        job.usageBase = sessionUsage(await oc.getSession(job.id));
        job.promptedAt = Date.now() - 1_000;
        job.touch("model active");
        this.ensurePoller();
        try {
            await oc.promptAsync(job.directory, job.id, {
                ...job.prompt,
                parts: [
                    { type: "text", text: job.validateOutput ? `${text}\n\n${SCHEMA_REMINDER}` : text },
                ],
            });
            if (oc.apiVersion === 2)
                this.maybeComplete(job.id);
        }
        catch (err) {
            await this.complete(job, err.message);
        }
    }
    async stop(agentId) {
        const job = await this.adopt(agentId);
        if (job.status === "running") {
            job.stopped = true;
            await (await this.client()).abort(job.directory, job.id);
            await this.complete(job);
        }
        return job;
    }
    /**
     * Turns Claude-style tool allow/deny lists into opencode permissions to deny outright.
     * opencode hides a tool whose permission is denied for every pattern. (The per-prompt
     * `tools` map is not used: it is deprecated and replaces the session's permission rules
     * instead of merging, see opencode#35647 and #17607.)
     */
    async deniedPermissions(oc, directory, lists) {
        const denied = new Set([...toOpencodeTools(lists.deny), ...ALWAYS_DISABLED].map(permissionOf));
        if (lists.allow?.length) {
            const allowed = new Set(toOpencodeTools(lists.allow).map(permissionOf));
            for (const id of await oc.toolIds(directory)) {
                const perm = permissionOf(id);
                if (!allowed.has(perm))
                    denied.add(perm);
            }
        }
        return [...denied];
    }
    // ---- event handling -------------------------------------------------------------------
    handleEvent(event) {
        const props = event.properties;
        switch (event.type) {
            case "activity": {
                const job=this.jobs.get(props.sessionID);
                if(job?.status==="running") job.touch(props.phase,false);
                return;
            }
            case "session.created":
            case "session.updated": {
                const info = props.info;
                const parent = info?.parentID && this.owners.get(info.parentID);
                if (info?.id && parent)
                    this.owners.set(info.id, parent);
                return;
            }
            case "permission.asked":
                void this.handlePermission(props);
                return;
            case "message.part.updated":
                this.handlePart(props);
                return;
            case "session.error": {
                const job = this.owners.get(props.sessionID);
                const err = props.error;
                if (job && job.id === props.sessionID && err && err.name !== "MessageAbortedError") {
                    job.lastError = describeError(err);
                    this.maybeComplete(job.id);
                }
                return;
            }
            case "session.idle":
                this.maybeComplete(props.sessionID);
                return;
            case "session.status": {
                const status = props.status;
                if (status?.type === "idle")
                    this.maybeComplete(props.sessionID);
                if (status?.type === "retry")
                    this.handleRetry(props.sessionID, status);
                return;
            }
        }
    }
    /** Called after the event stream (re)connects: pick up prompts and completions we missed. */
    async resync() {
        for (const job of this.list()) {
            if (job.status !== "running")
                continue;
            this.maybeComplete(job.id);
            const oc = await this.client().catch(() => undefined);
            if (oc?.apiVersion === 2) {
                const pending = await oc.pendingPermissions(job.id).catch(() => []);
                for (const event of pending)
                    this.handleEvent(event);
            }
        }
    }
    handlePart(props) {
        const job = this.owners.get(props.sessionID);
        if (!job || job.status !== "running")
            return;
        const part = props.part;
        if (part.type === "step-finish" && props.sessionID === job.id) {
            if (job.seenParts.has(part.id))
                return;
            job.seenParts.add(part.id);
            job.turns++; job.touch("step finished");
            if (job.maxTurns && job.turns >= job.maxTurns && !job.hitMaxTurns) {
                job.hitMaxTurns = true;
                void this.client()
                    .then((oc) => oc.abort(job.directory, job.id))
                    .catch(() => undefined);
            }
            return;
        }
        if (part.type === "tool" && part.state) {
            const key = `${part.id}:${part.state.status}`;
            if (job.seenParts.has(key))
                return;
            job.lastTool=part.tool;
            switch(part.state.status){
              case "streaming":job.touch("preparing tool");return;
              case "running":job.toolsStarted++;job.touch("using tool");break;
              case "completed":
                job.seenParts.add(key); job.toolsCompleted++;
                if(["edit","write","apply_patch","patch","multiedit"].includes(part.tool))job.writes++;
                job.touch("tool returned");return;
              case "error":job.toolFailures++;job.touch("tool failed");break;
            }
            if (part.state.status !== "running" && part.state.status !== "error")
                return;
            job.seenParts.add(key);
            job.onProgress?.(`${part.tool}${part.state.status === "error" ? " (failed)" : ""}`);
        }
    }
    async handlePermission(req) {
        const job = this.owners.get(req.sessionID);
        const key = JSON.stringify([req.sessionID, req.id]);
        if (!job || !req.id || job.status!=="running" || this.handledPermissions.has(key))
            return;
        this.handledPermissions.add(key);
        job.permissionsPending++;
        job.touch("waiting for permission");
        // Only record bounded, non-content metadata. The provider owns persistent grants.
        const event = { at:Date.now(), source:"opencode", tool:
            ["read","edit","bash","shell","external_directory","glob","grep","webfetch","websearch"].includes(req.permission)
                ? req.permission : "other" };
        try {
            const answer = await Promise.resolve().then(()=>this.host.askPermission(job, req))
                .catch(() => ({reply:"reject", reason:"unavailable"}));
            if (answer.resolved) {
                event.outcome="resolved_by_provider";
                return;
            }
            const decision = ["once","always","reject"].includes(answer.reply) ? answer.reply : "reject";
            await (await this.client()).replyPermission(job.directory,req.id,decision,answer.message,req.sessionID);
            event.outcome=answer.reason ?? decision;
        } catch {
            event.outcome="delivery_failed";
            // A network failure must not permanently suppress an unresolved request.
            this.handledPermissions.delete(key);
        } finally {
            job.permissionEvents.push(event);
            job.permissionEvents=job.permissionEvents.slice(-20);
            job.permissionsPending=Math.max(0,job.permissionsPending-1);
            if (job.status==="running") job.touch(job.permissionsPending ? "waiting for permission" : "permission processed");
            else job.persist?.();
        }
    }
    ensurePoller() {
        if (this.poller)
            return;
        // Safety net for missed idle events: SSE can drop between reconnects.
        this.poller = setInterval(() => {
            const running = this.list().filter((j) => j.status === "running");
            if (!running.length) {
                clearInterval(this.poller);
                this.poller = undefined;
                return;
            }
            void this.resync().catch(() => undefined);
        }, 15_000);
        this.poller.unref();
    }
    maybeComplete(sessionID) {
        const job = this.jobs.get(sessionID);
        if (!job || job.status !== "running" || this.finalizing.has(job.id))
            return;
        this.finalizing.add(job.id);
        void (async () => {
            try {
                const oc = await this.client();
                const busy = (await oc.status(job.directory))[job.id];
                if (busy?.type === "retry") {
                    this.finalizing.delete(job.id);
                    this.handleRetry(job.id, busy);
                    return;
                }
                if (busy && busy.type !== "idle")
                    return;
                const generation=job.steers;
                const messages = await this.runMessages(oc, job);
                if (job.steering || generation!==job.steers) return;
                const last = messages.at(-1);
                const settled = last?.info.role === "assistant" && (last.info.time?.completed || last.info.error);
                // opencode reports errors raised before the model answers (unknown model, provider not
                // logged in) only as session.error and then goes idle without an assistant message.
                if (!settled && !job.stopped && !job.lastError)
                    return;
                await this.complete(job, undefined, messages);
            }
            catch {
                // Retry on the next idle event or poll.
            }
            finally {
                this.finalizing.delete(job.id);
            }
        })();
    }
    /**
     * opencode retries provider errors on its own, silently and for as long as the provider
     * asks. Short backoffs are reported as progress; errors that need the user (an exhausted
     * subscription limit) or a long backoff fail the run so the caller can fall back.
     */
    handleRetry(sessionID, status) {
        const job = this.jobs.get(sessionID);
        if (!job || job.status !== "running" || job.stopped || this.finalizing.has(job.id))
            return;
        const message = status.message ?? "provider error";
        const backoff = (status.next ?? 0) - Date.now();
        if (!SETUP_ERRORS.has(status.errorType) && !status.action?.reason && backoff <= MAX_RETRY_BACKOFF_MS) {
            job.retryAt=status.next;
            job.touch("retrying");
            job.onProgress?.(`retrying after a provider error (attempt ${status.attempt ?? 1}): ${message}`);
            return;
        }
        this.finalizing.add(job.id);
        void (async () => {
            try {
                const oc = await this.client();
                await oc.abort(job.directory, job.id).catch(() => undefined);
                await this.complete(job, `The model provider is unavailable: ${message}. Check provider availability before resuming the same agent.`);
            }
            finally {
                this.finalizing.delete(job.id);
            }
        })();
    }
    async runMessages(oc, job) {
        const recent = await oc.recentMessages(job.directory, job.id);
        return recent.filter((m) => (m.info.time?.created ?? 0) >= job.promptedAt);
    }
    async complete(job, failure, messages) {
        if (job.status !== "running")
            return;
        const oc = await this.client();
        const generation=job.steers;
        messages ??= await this.runMessages(oc, job).catch(() => []);
        const assistant = messages.filter((m) => m.info.role === "assistant");
        const total = await oc
            .getSession(job.id)
            .then(sessionUsage)
            .catch(() => job.usageBase);
        if(!job.stopped && (job.steering || generation!==job.steers))return;
        if(job.status!=="running")return;
        const usage = Object.fromEntries(Object.entries(total).map(([k, v]) => [k, v - job.usageBase[k]]));
        let text = "";
        for (const m of assistant.toReversed()) {
            text = m.parts
                .filter((p) => p.type === "text" && !p.synthetic && p.text)
                .map((p) => p.text)
                .join("\n")
                .trim();
            if (text)
                break;
        }
        const last = assistant.at(-1)?.info;
        let structured = assistant.toReversed().find((m) => m.info.structured !== undefined)
            ?.info.structured;
        const aborted = last?.error?.name === "MessageAbortedError";
        if(aborted && !failure && !job.stopped) { job.stopped=true; failure="OpenCode aborted this run. Inspect partial results before continuing."; }
        let errorText = failure ?? (aborted || !last?.error ? undefined : describeError(last.error)) ?? job.lastError;
        let invalidOutput = false;
        if (job.validateOutput && !job.stopped && !job.hitMaxTurns && !errorText) {
            try {
                structured = job.validateOutput(text);
            }
            catch (error) {
                errorText = error.message;
                invalidOutput = true;
            }
        }
        if (invalidOutput && job.schemaReasks < SCHEMA_REASKS) {
            // Same session, so the model keeps its context; the run's usage and messages carry on.
            job.schemaReasks++;
            job.onProgress?.(`answer did not fit output_schema, asking again: ${errorText}`);
            try {
                await oc.promptAsync(job.directory, job.id, {
                    ...job.prompt,
                    parts: [
                        {
                            type: "text",
                            text: `Your last answer was rejected: ${errorText}. Reply again with only the JSON value matching the output schema in your instructions, with no other text.`,
                        },
                    ],
                });
                return;
            }
            catch (error) {
                errorText = `${errorText}; re-asking failed: ${error.message}`;
            }
        }
        if (job.adopted) job.persist=undefined;
        job.phase="finishing";
        const status = job.stopped
            ? "stopped"
            : job.hitMaxTurns
                ? "max_turns"
                : invalidOutput || (errorText && (!text || oc.apiVersion === 2))
                    ? "failed"
                    : "completed";
        let worktree;
        if (job.worktree) {
            worktree = await finalizeWorktree(job.worktree).catch(() => undefined);
        }
        let fullOutputPath;
        if (text.length > this.config.maxResultChars) {
            const dir = join(tmpdir(), "opencode-subagent-mcp");
            await mkdir(dir, { recursive: true });
            fullOutputPath = join(dir, `${job.id}-${Date.now()}.md`);
            await writeFile(fullOutputPath, text);
            text = `${text.slice(0, this.config.maxResultChars)}\n\n[truncated; full output: ${fullOutputPath}]`;
        }
        job.finish({
            agentId: job.id,
            status,
            text,
            ...(structured !== undefined && { structured }),
            ...(errorText && { error: errorText }),
            turns: job.turns,
            usage,
            model: last?.providerID && last.modelID ? `${last.providerID}/${last.modelID}` : job.model,
            durationMs: Date.now() - job.startedAt,
            ...(worktree && { worktree }),
            ...(fullOutputPath && { fullOutputPath }),
        });
    }
}
/**
 * V2's execution events are asynchronous: the next provider request can already be in
 * flight before our interrupt arrives. Its API has no enforceable per-invocation limit.
 * Do not silently run an uncapped agent when the caller supplied a budget.
 */
const SCHEMA_REMINDER = "End your answer with only the JSON that the output schema in your instructions asks for.";
const SCHEMA_REASKS = 1;
function requireTurnCap(client, maxTurns) {
    if (client.apiVersion === 2 && maxTurns !== undefined) {
        throw new Error("OpenCode 2 cannot enforce max_turns. Use OpenCode 1 for capped runs, or omit the limit explicitly.");
    }
}
function emptyUsage() {
    return { cost: 0, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
}
function sessionUsage(s) {
    return {
        cost: s.cost ?? 0,
        input: s.tokens?.input ?? 0,
        output: s.tokens?.output ?? 0,
        reasoning: s.tokens?.reasoning ?? 0,
        cacheRead: s.tokens?.cache?.read ?? 0,
        cacheWrite: s.tokens?.cache?.write ?? 0,
    };
}
/** opencode checks all file-mutating tools against the single `edit` permission. */
const EDIT_TOOL_IDS = new Set(["edit", "write", "apply_patch", "multiedit", "patch"]);
function permissionOf(toolId) {
    return EDIT_TOOL_IDS.has(toolId) ? "edit" : toolId;
}
