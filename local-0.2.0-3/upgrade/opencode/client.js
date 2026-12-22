import { parseV2Event, projectV2Messages, v2Permissions, } from "./v2.js";
/** Minimal typed client for the parts of the opencode HTTP API this server uses. */
export class OpencodeClient {
    baseUrl;
    apiVersion;
    auth;
    // V2 reports the queued user message ID. Do not settle a resumed run from the old transcript.
    v2Prompts = new Map();
    constructor(baseUrl, password, apiVersion = 1) {
        this.baseUrl = baseUrl;
        this.apiVersion = apiVersion;
        this.auth = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
    }
    async request(method, path, opts = {}) {
        const url = new URL(path, this.baseUrl);
        if (opts.directory)
            url.searchParams.set(this.apiVersion === 2 ? "location[directory]" : "directory", opts.directory);
        for (const [k, v] of Object.entries(opts.query ?? {}))
            url.searchParams.set(k, v);
        const res = await fetch(url, {
            method,
            signal: opts.signal ?? AbortSignal.timeout(15_000),
            redirect: "error",
            headers: {
                authorization: this.auth,
                ...(opts.body !== undefined && { "content-type": "application/json" }),
            },
            body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        });
        const text = await res.text();
        if (!res.ok)
            throw new Error(`opencode ${method} ${url.pathname}: ${res.status} ${text}`);
        return (text ? JSON.parse(text) : undefined);
    }
    async health(signal) {
        if (this.apiVersion === 1)
            return this.request("GET", "/global/health", { signal });
        const info = await this.request("GET", "/api/info", {
            signal,
        });
        return {
            healthy: typeof info.version === "string" && Number.isInteger(info.pid),
            version: info.version,
        };
    }
    async rejectsUnauthorized(signal) {
        const path = this.apiVersion === 2 ? "/api/info" : "/global/health";
        const response = await fetch(new URL(path, this.baseUrl), { signal, redirect: "error" });
        await response.body?.cancel();
        return response.status === 401;
    }
    async createSession(directory, body, options) {
        if (this.apiVersion === 1)
            return this.request("POST", "/session", { directory, body });
        const { data } = await this.request("POST", "/api/session", {
            body: {
                title: body.title,
                parentID: body.parentID,
                location: { directory },
                permissions: v2Permissions(body.permission),
                metadata: { "opencode-subagent-mcp": true, outputSchema: options?.format?.schema },
                agent: options?.agent,
                model: options?.model && {
                    id: options.model.modelID,
                    providerID: options.model.providerID,
                    variant: options.variant,
                },
            },
        });
        return {
            ...data,
            directory: data.location.directory,
            title: data.title ?? "",
            outputSchema: data.metadata?.outputSchema,
        };
    }
    async getSession(sessionID) {
        if (this.apiVersion === 1)
            return this.request("GET", `/session/${sessionID}`);
        const { data } = await this.request("GET", `/api/session/${sessionID}`);
        if (!data.metadata?.["opencode-subagent-mcp"])
            throw new Error("Session was not created by this MCP");
        return {
            ...data,
            directory: data.location.directory,
            title: data.title ?? "",
            outputSchema: data.metadata?.outputSchema,
        };
    }
    async promptAsync(directory, sessionID, body) {
        if (this.apiVersion === 1)
            return this.request("POST", `/session/${sessionID}/prompt_async`, { directory, body });
        this.v2Prompts.set(sessionID, undefined);
        const path = `/api/session/${sessionID}`;
        const instructions = [
            body.system,
            body.format &&
                `Respond with only JSON matching this schema: ${JSON.stringify(body.format.schema)}`,
        ]
            .filter(Boolean)
            .join("\n\n");
        if (instructions) {
            await this.request("PUT", `/api/experimental/session/${sessionID}/instructions/entries/mcp-system`, {
                body: { value: instructions },
            });
        }
        const { data } = await this.request("POST", `${path}/prompt`, {
            body: { text: body.parts.map((part) => part.text).join("\n") },
        });
        this.v2Prompts.set(sessionID, data.id);
    }
    async abort(directory, sessionID) {
        if (this.apiVersion === 1)
            return this.request("POST", `/session/${sessionID}/abort`, { directory });
        const result = await this.request("POST", `/api/session/${sessionID}/interrupt`);
        return result.interrupted;
    }
    async messages(directory, sessionID, limit = 50) {
        if (this.apiVersion === 1)
            return this.request("GET", `/session/${sessionID}/message`, {
                directory,
                query: { limit: String(limit) },
            });
        // The V2 default is newest-first and includes status markers and system messages.
        const expected = this.v2Prompts.get(sessionID);
        if (this.v2Prompts.has(sessionID) && !expected)
            return [];
        const { data } = await this.request("GET", `/api/session/${sessionID}/message`, {
            query: { order: "desc", limit: String(Math.max(1, Math.min(200, limit))) },
        });
        const index = expected ? data.findIndex((message) => message.id === expected) : -1;
        // A very long run may have pushed its initial message out of the first page.
        if (expected && index === -1) {
            const probe = await this.request("GET", `/api/session/${sessionID}/message/${expected}`).catch(() => undefined);
            if (probe?.data.type !== "user")
                return [];
            return projectV2Messages(sessionID, data.filter((message) => message.time.created >= probe.data.time.created));
        }
        return projectV2Messages(sessionID, index < 0 ? data : data.slice(0, index + 1));
    }
    /**
     * The newest messages, oldest first. opencode 1.18 fails to serialize user messages that
     * carry a json_schema `format`, so when a page includes one we shrink the page until it
     * only holds assistant messages (opencode#26929, #40169).
     */
    async recentMessages(directory, sessionID, limit = 50) {
        for (let n = limit;; n = Math.floor(n / 2)) {
            try {
                return await this.messages(directory, sessionID, n);
            }
            catch (err) {
                if (n <= 1)
                    throw err;
            }
        }
    }
    async status(directory) {
        if (this.apiVersion === 1)
            return this.request("GET", "/session/status", { directory });
        const { data } = await this.request("GET", "/api/session/active");
        return Object.fromEntries(Object.keys(data).map((id) => [id, { type: "busy" }]));
    }
    async agents(directory) {
        if (this.apiVersion === 1)
            return this.request("GET", "/agent", { directory });
        for (let attempt = 0;; attempt++) {
            const { data } = await this.request("GET", "/api/agent", { directory });
            // A cold V2 location can answer before built-in agents have registered.
            if (data.length || attempt >= 5) {
                return data.filter((item) => !item.hidden).map((item) => ({ ...item, name: item.id }));
            }
            await new Promise((resolve) => setTimeout(resolve, 200));
        }
    }
    toolIds(directory) {
        return this.request("GET", "/experimental/tool/ids", { directory });
    }
    async pendingPermissions(sessionID) {
        const { data } = await this.request("GET", `/api/session/${sessionID}/permission`);
        return data.flatMap((request) => {
            const event = parseV2Event(JSON.stringify({ type: "permission.asked", data: request }));
            return event ? [event] : [];
        });
    }
    async replyPermission(directory, requestID, reply, message, sessionID) {
        if (this.apiVersion === 2) {
            if (!sessionID)
                throw new Error("Missing session ID for OpenCode 2 permission");
            await this.request("POST", `/api/session/${sessionID}/permission/${requestID}/reply`, {
                body: { decision: reply, message },
            });
            return;
        }
        await this.request("POST", `/permission/${requestID}/reply`, {
            directory,
            body: { reply, ...(message && { message }) },
        });
    }
    /**
     * Streams `/global/event` until `signal` aborts, reconnecting on failure.
     * `onConnect` fires after each (re)connect so callers can resync missed state.
     */
    async streamEvents(onEvent, signal, onConnect) {
        // OpenCode 2 names a tool only when its input starts streaming; later events carry just the id.
        const toolNames = new Map();
        while (!signal.aborted) {
            try {
                const res = await fetch(new URL(this.apiVersion === 2 ? "/api/event" : "/global/event", this.baseUrl), {
                    headers: { authorization: this.auth, accept: "text/event-stream" },
                    signal,
                    redirect: "error",
                });
                if (!res.ok || !res.body)
                    throw new Error(`event stream: ${res.status}`);
                onConnect?.();
                const decoder = new TextDecoder();
                let buffer = "";
                for await (const chunk of res.body) {
                    buffer += decoder.decode(chunk, { stream: true });
                    buffer = buffer.replaceAll("\r\n", "\n");
                    let sep;
                    while ((sep = buffer.indexOf("\n\n")) !== -1) {
                        const frame = buffer.slice(0, sep);
                        buffer = buffer.slice(sep + 2);
                        const data = frame
                            .split("\n")
                            .filter((l) => l.startsWith("data:"))
                            .map((l) => l.slice(5).trimStart())
                            .join("\n");
                        if (!data)
                            continue;
                        const parsed = this.apiVersion === 2 ? parseV2Event(data, toolNames) : parseEvent(data);
                        if (parsed)
                            onEvent(parsed);
                    }
                }
            }
            catch {
                if (signal.aborted)
                    return;
            }
            await new Promise((r) => setTimeout(r, 500));
        }
    }
}
function parseEvent(data) {
    let raw;
    try {
        raw = JSON.parse(data);
    }
    catch {
        return undefined;
    }
    const obj = raw;
    const payload = obj.payload ?? obj;
    if (typeof payload.type !== "string")
        return undefined;
    return { directory: obj.directory, type: payload.type, properties: payload.properties ?? {} };
}
//# sourceMappingURL=client.js.map