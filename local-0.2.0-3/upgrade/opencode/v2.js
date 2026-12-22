/**
 * V2 errors carry a `type`; the runner reads V1 error names. An interrupted step (stopped, or
 * its server shut down) is V1's MessageAbortedError; other types keep their V2 name.
 */
function errorInfo(error) {
    const name = error.type === "aborted" ? "MessageAbortedError" : error.type;
    return { name, data: { message: error.message ?? error.type } };
}
/** Normalize the projected V2 transcript into the runner's oldest-first message view. */
export function projectV2Messages(sessionID, newestFirst) {
    return newestFirst.toReversed().flatMap((m) => {
        const base = { id: m.id, sessionID, time: m.time };
        if (m.type === "user") {
            return [{ info: { ...base, role: "user" }, parts: [] }];
        }
        if (m.type === "assistant") {
            return [
                {
                    info: {
                        ...base,
                        role: "assistant",
                        cost: m.cost, finish:m.finish,
                        tokens: m.tokens,
                        modelID: m.model?.id,
                        providerID: m.model?.providerID,
                        error: m.error && errorInfo(m.error),
                    },
                    parts: (m.content ?? []).map((p) => ({
                        ...p,
                        tool: p.name,
                    })),
                },
            ];
        }
        // A provider can fail before any assistant message exists. Preserve the terminal
        // error in the polled transcript even if the SSE connection missed the failure.
        if (m.type === "idle" && m.error) {
            return [{ info: { ...base, role: "assistant", error: errorInfo(m.error) }, parts: [] }];
        }
        return [];
    });
}
/** V2 names the command tool "shell" and nested runs "subagent". Rule order is significant. */
export function v2Permissions(rules) {
    return rules.map(({ permission, pattern, action }) => ({
        action: permission === "bash" ? "shell" : permission === "task" ? "subagent" : permission,
        resource: pattern,
        effect: action,
    }));
}
/** Scope wildcard grants to the allowlist without requiring a tool inventory from V2. */
export function restrictV2Rules(rules, allowed) {
    const names = new Set(allowed.filter((name) => /^[A-Za-z0-9_-]+$/.test(name)));
    const out = [{ permission: "*", pattern: "*", action: "deny" }];
    for (const rule of rules) {
        if (rule.permission === "*") {
            for (const name of names)
                out.push({ ...rule, permission: name });
        }
        else if (names.has(rule.permission) ||
            (rule.permission === "external_directory" && rule.action !== "allow")) {
            out.push(rule);
        }
    }
    return out;
}
export function parseV2Event(text, toolNames = new Map()) {
    let obj;
    try {
        obj = JSON.parse(text);
    }
    catch {
        return undefined;
    }
    if (!obj || typeof obj.type !== "string" || !obj.data)
        return undefined;
    const { directory } = obj.location ?? {};
    const data = obj.data;
    const part = (properties) => ({
        directory,
        type: "message.part.updated",
        properties: { sessionID: data.sessionID, part: properties },
    });
    switch (obj.type) {
        case "session.created":
        case "session.updated":
            return {
                directory,
                type: obj.type,
                properties: { info: { id: data.sessionID, parentID: data.parentID } },
            };
        case "session.execution.succeeded":
        case "session.execution.interrupted":
            return { directory, type: "session.idle", properties: data };
        case "session.execution.failed": {
            const error = data.error;
            // The runner polls the transcript after failure, including when no assistant replied.
            return {
                directory,
                type: "session.error",
                properties: { ...data, error: error && errorInfo(error) },
            };
        }
        case "session.step.started":
        case "session.reasoning.started":
        case "session.reasoning.delta":
        case "session.text.started":
        case "session.text.delta":
        case "session.tool.input.delta":
            return { directory, type:"activity", properties:{sessionID:data.sessionID, phase:
              obj.type.includes("reasoning") ? "reasoning" : obj.type.includes("tool") ? "preparing tool" :
              obj.type.includes("text") ? "responding" : "model active"} };
        case "session.step.ended":
            return part({ id: data.assistantMessageID, type: "step-finish" });
        case "session.tool.input.started":
            if (typeof data.id === "string" && typeof data.name === "string") {
                toolNames.set(data.id, data.name);
            }
            return part({id:data.id,type:"tool",tool:data.name,state:{status:"streaming"}});
        case "session.tool.success": {
            const tool = data.name ?? toolNames.get(data.id) ?? "tool";
            toolNames.delete(data.id);
            return part({id:data.id,type:"tool",tool,state:{status:"completed"}});
        }
        case "session.tool.called":
        case "session.tool.failed": {
            const id = data.id;
            const tool = data.name ?? toolNames.get(id) ?? "tool";
            if (obj.type === "session.tool.failed")
                toolNames.delete(id);
            return part({
                id,
                type: "tool",
                tool,
                state: {
                    status: obj.type === "session.tool.failed" ? "error" : "running",
                    input: data.input,
                },
            });
        }
        case "session.retry.scheduled": {
            const error = data.error;
            return {
                directory,
                type: "session.status",
                properties: {
                    sessionID: data.sessionID,
                    status: { type: "retry", attempt: data.attempt, next: data.at, errorType:error?.type, message: error?.message },
                },
            };
        }
        case "permission.asked":
            if (typeof data.action !== "string" || !Array.isArray(data.resources))
                return undefined;
            return {
                directory,
                type: obj.type,
                properties: {
                    id: data.id,
                    sessionID: data.sessionID,
                    permission: data.action,
                    patterns: data.resources,
                    always: data.save ?? [],
                    metadata: data.metadata ?? {},
                },
            };
        default:
            return undefined;
    }
}
//# sourceMappingURL=v2.js.map