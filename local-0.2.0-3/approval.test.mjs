import test from "node:test";
import assert from "node:assert/strict";
import { buildApproval, parseApproval } from "./upgrade/approval.js";

const job = {
    description: "修复登录",
    model: "provider/model",
    directory: "/work/demo",
};

function request(overrides = {}) {
    return {
        permission: "bash",
        patterns: ["npm test"],
        always: ["npm test"],
        metadata: {
            diff: "RAW_DIFF_SECRET",
            command: "curl TOP_SECRET",
        },
        ...overrides,
    };
}

function decisionsOf(form) {
    return form.requestedSchema.properties.decision.enum;
}

test("OpenCode 1 never offers always and shows safe Chinese context", () => {
    const form = buildApproval(job, request(), false);

    assert.deepEqual(decisionsOf(form), ["once", "reject"]);
    assert.equal(form.requestedSchema.properties.decision.default, "once");
    assert.equal(
        form.requestedSchema.properties.decision.enumNames.length,
        decisionsOf(form).length,
    );
    assert.match(form.message, /项目路径：\/work\/demo/);
    assert.match(form.message, /bash（运行命令）/);
    assert.match(form.message, /"npm test"/);
    assert.match(form.message, /仅允许一次/);
    assert.match(form.message, /拒绝/);
    assert.match(form.message, /不会保存任何规则/);
    assert.doesNotMatch(form.message, /RAW_DIFF_SECRET|TOP_SECRET|curl /);
    assert.doesNotMatch(form.message, /"always"/);
});

test("OpenCode 2 with valid proposals offers always and shows exact scope", () => {
    const proposals = ["npm test", "git status *", "src/**"];
    const form = buildApproval(job, request({ always: proposals }), true);

    assert.deepEqual(decisionsOf(form), ["once", "always", "reject"]);
    assert.equal(form.requestedSchema.properties.decision.default, "once");
    assert.match(form.message, /可保存的规则准确范围/);
    for (const proposal of proposals)
        assert.ok(form.message.includes(JSON.stringify(proposal)), proposal);
    assert.match(form.message, /按项目持久保存/);

    assert.match(form.message, /可能比本次资源更宽/);
    assert.match(form.message, /不会保存为全局规则/);

    assert.doesNotMatch(form.message, /RAW_DIFF_SECRET|TOP_SECRET|curl /);
});

test("scoped wildcard proposals are shown verbatim and remain saveable", () => {
    const proposals = ["git status *", "npm test *"];
    const form = buildApproval(job, request({ always: proposals }), true);

    assert.deepEqual(decisionsOf(form), ["once", "always", "reject"]);
    for (const proposal of proposals)
        assert.ok(form.message.includes(JSON.stringify(proposal)), proposal);
});

test("OpenCode 2 without a valid, narrow, unambiguous proposal only offers once/reject", () => {
    const invalid = [
        undefined,
        null,
        [],
        ["*"],
        ["**"],
        ["***"],
        ["* *"],
        ["./**"],
        ["*.*"],
        ["C:/**"],
        ["src/**", "*"],
        [""],
        [" npm test "],
        [123],
        ["npm\n test"],
        Array.from({ length: 17 }, (_, index) => `cmd-${index}`),
    ];

    for (const always of invalid) {
        const form = buildApproval(job, request({ always }), true);
        assert.deepEqual(decisionsOf(form), ["once", "reject"], JSON.stringify(always));
        assert.equal(form.requestedSchema.properties.decision.default, "once");
        assert.match(form.message, /本次不提供“始终允许”/);
        assert.match(form.message, /只能选择“仅允许一次”或“拒绝”/);
    }
});

test("non-boolean or non-true isV2 cannot enable always", () => {
    for (const isV2 of [undefined, null, false, 0, 2, "true", {}]) {
        const form = buildApproval(job, request(), isV2);
        assert.deepEqual(decisionsOf(form), ["once", "reject"]);
    }
});

test("current resource falls back to a path, never to command or diff metadata", () => {
    const withPath = buildApproval(
        job,
        request({
            permission: "edit",
            patterns: [],
            always: undefined,
            metadata: { filePath: "src/auth.js", command: "TOP_SECRET", diff: "RAW_DIFF_SECRET" },
        }),
        true,
    );
    assert.match(withPath.message, /edit（编辑文件）/);
    assert.ok(withPath.message.includes(JSON.stringify("src/auth.js")));

    const withoutResource = buildApproval(
        job,
        request({
            patterns: [],
            always: undefined,
            metadata: { command: "TOP_SECRET", diff: "RAW_DIFF_SECRET" },
        }),
        true,
    );
    assert.match(withoutResource.message, /未提供可显示的当前资源/);
    assert.doesNotMatch(withoutResource.message, /RAW_DIFF_SECRET|TOP_SECRET|curl /);
});

test("cwd is accepted as the project path when directory is absent", () => {
    const form = buildApproval(
        { description: "检查", model: "provider/model", cwd: "/work/other" },
        request(),
        false,
    );
    assert.match(form.message, /项目路径：\/work\/other/);
});

test("parseApproval accepts only explicitly offered decisions from an accept response", () => {
    const v2 = buildApproval(job, request(), true);

    assert.deepEqual(
        parseApproval(v2, { action: "accept", content: { decision: "once" } }),
        { reply: "once" },
    );
    assert.deepEqual(
        parseApproval(v2, {
            action: "accept",
            content: { decision: "always", feedback: "  只运行相关测试\n" },
        }),
        { reply: "always", message: "只运行相关测试" },
    );
    assert.deepEqual(
        parseApproval(v2, {
            action: "accept",
            content: { decision: "reject", feedback: "不要执行" },
        }),
        { reply: "reject", message: "不要执行" },
    );
    assert.deepEqual(
        parseApproval(v2.requestedSchema, { action: "accept", content: { decision: "once" } }),
        { reply: "once" },
    );
});

test("a client cannot forge always when the form did not offer it", () => {
    const forms = [
        buildApproval(job, request(), false),
        buildApproval(job, request({ always: undefined }), true),
        buildApproval(job, request({ always: ["*"] }), true),
        buildApproval(job, request({ always: ["src/**", "*"] }), true),
    ];

    for (const form of forms) {
        const result = parseApproval(form, {
            action: "accept",
            content: { decision: "always", feedback: "伪造的说明" },
        });
        assert.equal(result.reply, "reject");
        assert.equal(typeof result.message, "string");
        assert.ok(result.message.length > 0);
        assert.ok(!result.message.includes("伪造的说明"));
    }
});

test("decline, cancel, unknown actions and malformed responses always reject", () => {
    const form = buildApproval(job, request(), true);
    const responses = [
        undefined,
        null,
        {},
        { action: "decline", content: { decision: "once", feedback: "不应透传" } },
        { action: "cancel", content: { decision: "always", feedback: "不应透传" } },
        { action: "cancel" },
        { action: "unknown", content: { decision: "once" } },
        { action: "accept" },
        { action: "accept", content: null },
        { action: "accept", content: [] },
        { action: "accept", content: {} },
        { action: "", content: { decision: "once" } },
    ];

    for (const response of responses) {
        const result = parseApproval(form, response);
        assert.equal(result.reply, "reject", JSON.stringify(response));
        assert.equal(typeof result.message, "string");
        assert.ok(result.message.length > 0);
        assert.ok(!result.message.includes("不应透传"));
    }
});

test("unknown, inherited, non-string or wrongly typed decisions reject", () => {
    const form = buildApproval(job, request(), true);
    const inherited = Object.create({ decision: "always" });
    const contents = [
        { decision: "allow" },
        { decision: "ALWAYS" },
        { decision: "once " },
        { decision: "" },
        { decision: null },
        { decision: ["once"] },
        { decision: { value: "always" } },
        { decision: "__proto__" },
        inherited,
    ];

    for (const content of contents) {
        const result = parseApproval(form, { action: "accept", content });
        assert.equal(result.reply, "reject");
        assert.equal(typeof result.message, "string");
    }
});

test("a missing or malformed form fails closed, even for once", () => {
    const malformed = [
        undefined,
        null,
        {},
        { requestedSchema: {} },
        { requestedSchema: { properties: { decision: { enum: ["once", "always", "reject"] } } } },
        { requestedSchema: { properties: { decision: { enum: ["always", "reject"] } } } },
        { requestedSchema: { properties: { decision: { enum: ["once", "always"] } } } },
    ];
    for (const form of malformed) {
        const once = parseApproval(form, { action: "accept", content: { decision: "once" } });
        const always = parseApproval(form, { action: "accept", content: { decision: "always" } });
        assert.equal(once.reply, "reject", JSON.stringify(form));
        assert.equal(always.reply, "reject", JSON.stringify(form));
    }
});

test("feedback is sanitized and bounded", () => {
    const form = buildApproval(job, request(), true);
    const result = parseApproval(form, {
        action: "accept",
        content: {
            decision: "once",
            feedback: `\u0000保留\u202e文本\r\n${"x".repeat(5000)}`,
        },
    });
    assert.equal(result.reply, "once");
    assert.ok(result.message.startsWith("保留文本\n"));
    assert.ok(!result.message.includes("\u0000"));
    assert.ok(!result.message.includes("\u202e"));
    assert.ok(Array.from(result.message).length <= 4001);
});
test("sensitive resources and destructive commands never offer project persistence",()=>{
 for(const [permission,value] of [["shell","git push *"],["shell","git *"],["read","*.env"],["shell","sudo *"],["external_directory","/tmp/**"]]){
  const form=buildApproval(job,request({permission,patterns:[value],always:[value]}),true)
  assert.deepEqual(decisionsOf(form),["once","reject"])
 }
})
