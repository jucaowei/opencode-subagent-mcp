const DECISION_LABELS = Object.freeze({
    once: "仅允许一次",
    always: "始终允许（按本项目保存）",
    reject: "拒绝",
});

const KNOWN_REPLIES = new Set(["once", "always", "reject"]);
const FAIL_CLOSED_REPLIES = Object.freeze(["reject"]);

const PERMISSION_LABELS = Object.freeze({
    shell: "运行命令",
    bash: "运行命令",
    edit: "编辑文件",
    read: "读取文件",
    webfetch: "访问网页",
    websearch: "网络搜索",
    external_directory: "访问项目外目录",
});

const MAX_ALWAYS_PROPOSALS = 16;
const MAX_RULE_LENGTH = 512;
const MAX_RESOURCE_ITEMS = 8;
const MAX_RESOURCE_LENGTH = 300;
const MAX_PROJECT_PATH_LENGTH = 500;
const MAX_FEEDBACK_LENGTH = 4000;

// Cc/Cf/Cs/Zl/Zp plus other non-printable code points. Rules containing these
// are not shown as saveable: their exact scope would be ambiguous or invisible.
const UNSAFE_RULE_CHARACTERS = /[\p{C}\p{Zl}\p{Zp}]/u;
const DISPLAY_CONTROLS = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]+/gu;

function truncate(value, max) {
    const characters = Array.from(value);
    if (characters.length <= max)
        return value;
    return `${characters.slice(0, max).join("")}…`;
}

function cleanInline(value, max) {
    if (typeof value !== "string")
        return "";
    const cleaned = value
        .replace(DISPLAY_CONTROLS, " ")
        .trim();
    return truncate(cleaned, max);
}

function cleanFeedback(value) {
    if (typeof value !== "string")
        return "";
    const cleaned = value
        .replace(/\r\n?/g, "\n")
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "")
        .replace(/[\u2028\u2029]/g, "\n")
        .replace(/[\p{Cf}\p{Cs}]/gu, "")
        .trim();
    return truncate(cleaned, MAX_FEEDBACK_LENGTH);
}

function projectPathOf(job) {
    const candidates = [
        job?.directory,
        job?.cwd,
        job?.projectDir,
        job?.project,
        job?.project?.directory,
        job?.project?.path,
        job?.projectPath,
        job?.workspace,
        job?.workingDirectory,
    ];
    for (const candidate of candidates) {
        const path = cleanInline(candidate, MAX_PROJECT_PATH_LENGTH);
        if (path)
            return path;
    }
    return "（未提供）";
}

function resourcesOf(req) {
    const raw = Array.isArray(req?.patterns)
        ? req.patterns
        : typeof req?.patterns === "string"
            ? [req.patterns]
            : [];
    const items = [];
    for (const value of raw) {
        const resource = cleanInline(value, MAX_RESOURCE_LENGTH);
        if (resource)
            items.push(resource);
    }
    if (items.length === 0) {
        // These two metadata fields describe the resource itself. Never use the
        // command or diff here: they can contain secrets or large raw payloads.
        for (const key of ["filepath", "filePath"]) {
            const resource = cleanInline(req?.metadata?.[key], MAX_RESOURCE_LENGTH);
            if (resource) {
                items.push(resource);
                break;
            }
        }
    }
    return {
        shown: items.slice(0, MAX_RESOURCE_ITEMS),
        total: items.length,
    };
}

/**
 * A wildcard proposal needs at least one visible literal letter/number as its
 * scope. Patterns such as "*", "**", "* *", "./**" and "*.*" have none and are
 * treated as globally broad. A drive-root pattern is broad even though its
 * drive letter is alphanumeric.
 */
function isOverlyBroadProposal(pattern) {
    if (!/[*?]/.test(pattern))
        return false;
    const literalScope = pattern.replace(/[*?]/g, "");
    if (!/[\p{L}\p{N}]/u.test(literalScope))
        return true;
    if (/^[A-Za-z]:[\\/*?]*$/.test(pattern))
        return true;
    return false;
}

function assessAlwaysProposals(req, isV2) {
    if (isV2 !== true) {
        return {
            valid: false,
            proposals: [],
            reason: "当前请求不是 OpenCode 2 请求，没有可用的原生保存提议",
        };
    }
    const raw = req?.always;
    if (!Array.isArray(raw) || raw.length === 0) {
        return {
            valid: false,
            proposals: [],
            reason: "请求没有附带明确的可保存规则提议",
        };
    }
    if (raw.length > MAX_ALWAYS_PROPOSALS) {
        return {
            valid: false,
            proposals: [],
            reason: "保存提议数量过多，无法逐条核对",
        };
    }
    const proposals = [];
    for (let index = 0; index < raw.length; index++) {
        const value = raw[index];
        if (typeof value !== "string" || value.length === 0 || value.length > MAX_RULE_LENGTH) {
            return {
                valid: false,
                proposals: [],
                reason: "保存提议不完整或不明确",
            };
        }
        // Trimming or normalizing would change the displayed/persisted scope.
        if (value !== value.trim() || UNSAFE_RULE_CHARACTERS.test(value)) {
            return {
                valid: false,
                proposals: [],
                reason: "保存提议包含不明确或不可见的字符",
            };
        }
        if (isOverlyBroadProposal(value)) {
            return {
                valid: false,
                proposals: [],
                reason: "提议范围过宽（例如全局通配符），不能作为持久规则提供",
            };
        }
        proposals.push(value);
    }
    return { valid: true, proposals, reason: "" };
}

function buildSchema(allowAlways) {
    const decisions = allowAlways ? ["once", "always", "reject"] : ["once", "reject"];
    return {
        type: "object",
        properties: {
            decision: {
                type: "string",
                title: "审批决定",
                description: allowAlways
                    ? "默认仅允许一次。只有明确选择“始终允许（按本项目保存）”才会按项目持久保存所列规则。"
                    : "本次只能允许一次或拒绝，不会保存任何规则。",
                enum: decisions,
                enumNames: decisions.map((decision) => DECISION_LABELS[decision]),
                default: "once",
            },
            feedback: {
                type: "string",
                title: "给代理的说明（可选）",
                description: "可选的补充说明；不会保存为权限规则。",
            },
        },
        required: ["decision"],
    };
}

function buildMessage(job, req, allowAlways, proposals, reason) {
    const description = cleanInline(job?.description, 160) || "（未命名）";
    const model = cleanInline(job?.model, 120) || "（未知）";
    const permission = cleanInline(req?.permission, 80) || "未知";
    const permissionLabel = Object.hasOwn(PERMISSION_LABELS, permission)
        ? `（${PERMISSION_LABELS[permission]}）`
        : "";
    const projectPath = projectPathOf(job);
    const resources = resourcesOf(req);

    const lines = [
        `opencode 代理「${description}」（模型：${model}）请求权限：${permission}${permissionLabel}。`,
        "",
        `项目路径：${projectPath}`,
    ];

    if (resources.shown.length > 0) {
        lines.push("当前资源（本次请求针对以下内容）：");
        for (const resource of resources.shown)
            lines.push(`- ${JSON.stringify(resource)}`);
        if (resources.total > resources.shown.length)
            lines.push(`- （另有 ${resources.total - resources.shown.length} 项未显示）`);
    }
    else {
        lines.push("当前资源：（请求未提供可显示的当前资源）");
    }

    if (allowAlways) {
        lines.push(
            "",
            "可保存的规则准确范围（逐条如下）：",
            ...proposals.map((proposal) => `- ${JSON.stringify(proposal)}`),
            "",
            "选择始终允许后，OpenCode 会按项目持久保存以上规则，不会保存为全局规则。保存范围可能比本次资源更宽，请核对后选择。默认仅允许一次。",
        );
    }
    else {
        lines.push(
            "",
            `本次不提供“始终允许”：${reason}。只能选择“仅允许一次”或“拒绝”。`,
            "不会保存任何规则；系统不会自动同意此操作。",
            "风险：本次操作本身仍可能产生影响，请先核对当前资源，再决定是否“仅允许一次”。",
        );
    }

    return lines.join("\n");
}

/**
 * Builds the MCP elicitation form for one permission request.
 *
 * `always` is offered only for OpenCode 2 requests with at least one
 * explicit, sufficiently scoped native save proposal. The project path,
 * current resources and save scope are shown in Chinese; raw diffs and
 * command metadata are deliberately excluded.
 */
export function buildApproval(job, req, isV2) {
    const always = assessAlwaysProposals(req, isV2);
    if (always.valid) {
        const shell = ["shell","bash"].includes(req.permission);
        const scope = [...always.proposals, ...(Array.isArray(req.patterns) ? req.patterns : [])];
        const sensitive = scope.some(value => typeof value!=="string" ||
            /(?:\.env\b|\.ssh\/|\.aws\/|\.codex\/auth|\.pem\b|\.key\b)/i.test(value));
        const unsafeCommand = shell && scope.some(value =>
            /^(sudo|rm|rmdir|chmod|chown|dd|mkfs|sh|bash|zsh|node|python3?|curl|wget|git (?:push|commit|clean|reset|restore|checkout)|(?:npm|pnpm) (?:unpublish|publish))(?:\s|$)/i.test(value) ||
            /^(git|npm|pnpm|yarn|bun)\s+\*+$/.test(value) || /[|;&`$<>\n]/.test(value));
        if (sensitive || unsafeCommand || req.permission==="external_directory" ||
            projectPathOf(job)==="（未提供）" || !resourcesOf(req).total) {
            always.valid=false;
            always.reason="高风险操作或范围不明确";
        }
    }
    const allowAlways = always.valid && always.proposals.length > 0;
    return {
        message: buildMessage(job, req, allowAlways, always.proposals, always.reason),
        requestedSchema: buildSchema(allowAlways),
    };
}

function allowedRepliesFromForm(form) {
    let allowed = [];
    try {
        if (!form || typeof form !== "object" || Array.isArray(form))
            return [...FAIL_CLOSED_REPLIES];
        const schema = form.requestedSchema ?? form;
        if (!schema || typeof schema !== "object" || Array.isArray(schema) ||
            schema.type !== "object" ||
            !schema.properties || typeof schema.properties !== "object" ||
            Array.isArray(schema.properties) ||
            !Array.isArray(schema.required) || !schema.required.includes("decision")) {
            return [...FAIL_CLOSED_REPLIES];
        }
        const decision = schema.properties.decision;
        if (!decision || typeof decision !== "object" || Array.isArray(decision) ||
            decision.type !== "string" || !Array.isArray(decision.enum)) {
            return [...FAIL_CLOSED_REPLIES];
        }
        for (const choice of decision.enum) {
            if (KNOWN_REPLIES.has(choice) && !allowed.includes(choice))
                allowed.push(choice);
        }
    }
    catch {
        return [...FAIL_CLOSED_REPLIES];
    }
    // A form must always retain the two safe choices. If it does not, fail
    // closed (reject only) rather than trusting an unexpected schema.
    if (!allowed.includes("once") || !allowed.includes("reject"))
        return [...FAIL_CLOSED_REPLIES];
    return allowed;
}

/**
 * Validates an MCP elicitation result against the form that the server built.
 * The client's response is untrusted: only an explicit `accept` with a decision
 * actually offered by the form is honored. Everything else becomes `reject`.
 */
export function parseApproval(form, res) {
    const allowed = allowedRepliesFromForm(form);

    if (!res || typeof res !== "object" || Array.isArray(res) || res.action !== "accept") {
        return {
            reply: "reject",
            message: "用户未接受此操作，已按拒绝处理。",
        };
    }

    const content = res.content;
    if (!content || typeof content !== "object" || Array.isArray(content)) {
        return {
            reply: "reject",
            message: "审批回复无效，已按拒绝处理。",
        };
    }

    if (!Object.hasOwn(content, "decision") ||
        typeof content.decision !== "string" ||
        !allowed.includes(content.decision)) {
        return {
            reply: "reject",
            message: "审批选项无效或未获准，已按拒绝处理。",
        };
    }

    const feedback = Object.hasOwn(content, "feedback") ? cleanFeedback(content.feedback) : "";
    return {
        reply: content.decision,
        ...(feedback ? { message: feedback } : {}),
    };
}
