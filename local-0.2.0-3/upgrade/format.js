import { usageBreakdown } from "./journal.js";
export function formatResult(r) {
    const lines = [];
    if (r.text)
        lines.push(r.text);
    if (r.structured !== undefined) {
        lines.push("```json", JSON.stringify(r.structured, null, 2), "```");
    }
    const u = r.usage;
    lines.push("", "---", `agent_id: ${r.agentId} (continue it with send_message)`, `status: ${r.status} · ${r.model} · ${r.turns} turns · ${(r.durationMs / 1000).toFixed(1)}s · ` +
        `provider cost ${u.cost>0?'$'+u.cost.toFixed(4):'unreported or zero'} · tokens in ${u.input} / out ${u.output} / cache read ${u.cacheRead} / cache write ${u.cacheWrite} / reasoning ${u.reasoning} / total ${usageBreakdown(u).total}`);
    if (r.status === "max_turns")
        lines.push("note: stopped at maxTurns; output is partial.");
    if (r.error)
        lines.push(`error: ${r.error}`);
    if (r.worktree) {
        const w = r.worktree;
        lines.push(w.kept
            ? `worktree: kept at ${w.path} (branch ${w.branch} from ${w.baseRef}, ${w.commits} commits, ` +
                `${w.changedFiles.length} changed files: ${w.changedFiles.slice(0, 20).join(", ")})`
            : "worktree: removed (no changes)");
    }
    return lines.join("\n");
}
export function formatAge(job) {
    return `${(((job.finishedAt ?? Date.now()) - job.startedAt) / 1000).toFixed(0)}s`;
}
export function formatJob(job) {
    return `- ${job.id} [${job.status}] "${job.description}" · ${job.model} · ${job.turns} turns · ${job.status==="running"?job.phase:job.status} · tools ${job.toolsCompleted} ok / ${job.toolFailures} errors · last ${job.lastTool??"—"} · ${formatAge(job)} · ${job.directory}`;
}
//# sourceMappingURL=format.js.map