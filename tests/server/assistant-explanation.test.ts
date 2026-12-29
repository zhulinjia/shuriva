import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { z } from "zod"
import { defaultAssistantLimits, type AssistantLimits } from "../../server/ai/assistant-limits.js"
import { aiFailure } from "../../server/ai/failure.js"
import { modelDecision } from "../../server/ai/model-decision.js"
import { FAILURE_EXPLANATION_PROMPT } from "../../server/ai/prompt.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { ServiceError } from "../../server/errors.js"
import { TransformTickets } from "../../server/ai/transform-tickets.js"
import { enableTransformProposals } from "../fixtures/transform-ai.js"
import { hundredthDisplay } from "../fixtures/transform-example.js"
import type { TransformProposal } from "../../shared/schemas/transform-access.js"
import { rejectedInput } from "../../server/ai/validation-feedback.js"
import type { WorkspaceModel } from "../../server/ai/workspace-model.js"
import { assistantResponseSchema } from "../../shared/schemas/assistant-turn.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { queryOperation } from "../../shared/schemas/workspace-query.js"
import { assertDraft, assistantInput, fixturePrepareRead, fixtureSchema, toolCall, turnOptions } from "../fixtures/assistant-input.js"

const sourceId = randomUUID()
const field = "private_amount"
const current = workspaceDocumentSchema.parse({
    version: 2, title: "private-workspace",
    queries: [{ id: "q", datasourceId: sourceId, operation: queryOperation, table: "orders", fields: [field],
        sql: "SELECT private_amount FROM orders" }],
    components: [{ type: "table", id: "orders", queryId: "q", title: "private-orders", columns: [{ field, label: "金额" }] }],
})
const task = { current, instruction: "将金额按两位小数显示", datasourceIds: [sourceId] }
const delivery = { goal: "edit", requirements: [{ id: "t1", requirement: task.instruction }] }
const target = { taskId: "t1", kind: "column", field, componentId: "orders", intent: "changed" }
const targets = [{ ...target, role: "private-role" }]
const invalid = toolCall("propose_workspace", { targets, mode: "operations",
    candidate: { operations: [{ type: "private-operation" }] } })
const explanation = { kind: "explanation", text: "我已核对订单表。提交的列位置有误，金额显示还没改动。可以重新指定金额列后再试。" }
const finish = { kind: "finish", blocks: [explanation] }

function fixture(request: WorkspaceModel["request"], limits: Partial<AssistantLimits> = {}, tickets?: TransformTickets) {
    return new WorkspaceAssistant({
        getPublic: () => ({ id: sourceId, name: "private-source", engine: "sqlite" }),
        describe: async () => fixtureSchema({ warnings: [], tables: [{ name: "orders", columns: [{ name: field, type: "REAL" }] }] }),
        prepareRead: fixturePrepareRead, isScopeCurrent: () => true,
    }, () => ({ request, planEdit: request }), {
        limits: { ...defaultAssistantLimits, ...limits },
        transformTickets: tickets ?? { available: true, issue() { assert.fail("a script has not been requested") } },
    })
}

test("C22 an unrelated no-op reports its actual cause without echoing the private target", async () => {
    let decisions = 0
    const steps = [
        toolCall("plan_workspace", { delivery, actions: [{ kind: "update", targetId: "orders", aspect: "columns" }] }),
        toolCall("propose_workspace", { mode: "operations", candidate: { operations: [
            { type: "component.rename", componentId: "orders", title: "private-orders" },
        ] } }),
    ]
    const assistant = fixture(async (context, options) => {
        if (options.finishMode === "explanation") {
            assert.partialDeepStrictEqual(context, { failedCheck: {
                code: "edit_constraint", tool: "propose_workspace", stage: "contract", path: ["editPlan"],
                reason: "提交的操作重复了已有设置，未改变预期的组件或属性。",
            } })
            assert.doesNotMatch(JSON.stringify(context), /private-|SELECT|orders/)
            return finish
        }
        return steps[decisions++]
    }, { modelRequests: 3, repairs: 0 })
    const [result] = await assistant.turn(assistantInput(task), turnOptions)
    assert.equal(decisions, 2)
    assert.ok(result?.kind === "text" && result.modelText && result.blocked)
})

test("C41 four failed checks and two cached failures remain visible after a successful lookup", async () => {
    const calls = [1, 1, 2, 2, 3, 4].map(id => toolCall("propose_workspace", {
        delivery, mode: "operations", candidate: { operations: [{ type: "private-operation-" + id }] },
    }))
    calls.splice(4, 0, toolCall("list_workspace_capabilities", {}))
    let explanations = 0
    const assistant = fixture(async (context, options) => {
        if (options.finishMode !== "explanation") {
            assert.ok(calls.length)
            return calls.shift()
        }
        explanations++
        assert.partialDeepStrictEqual(context, {
            completedChecks: ["list_workspace_capabilities"],
            submissions: [{ tool: "propose_workspace", submitted: 6, executed: 4, cached: 2, cachedFailures: 2, failed: 4, passed: 0 }],
            outcome: { draftGenerated: false, delivered: false, saved: false, statementExecuted: false },
            failedCheck: { tool: "propose_workspace", code: "invalid_union", reason: "提交的对象结构或操作类型不符合当前工具的要求。" },
        })
        assert.doesNotMatch(JSON.stringify(context), /private-|private_amount|SELECT|orders/)
        assert.deepEqual(options.tools, {})
        return finish
    }, { repairs: 5, stallLimit: 8 })
    const executed: string[] = []
    const [block] = await assistant.turn(assistantInput(task), { ...turnOptions, onToolEvent: event => executed.push(event.tool) })
    assert.equal(calls.length, 0)
    assert.equal(explanations, 1)
    assert.equal(executed.filter(tool => tool === "propose_workspace").length, 4)
    assert.ok(block?.kind === "text" && block.modelText && block.blocked)
})

test("B32 a declared query or mutation needs a proposal, an explanation or a question", async () => {
    for (const goal of ["query", "mutation"]) for (const ask of [true, false]) {
        const steps = [
            toolCall("describe_dataset", { delivery: { goal, requirements: [{ requirement: "处理记录" }] }, sourceId, tableName: "orders" }),
            { kind: "finish", blocks: [{ kind: "text", text: "操作已完成。" }] },
            { kind: "finish", blocks: [ask ? { kind: "question", text: "需要哪些记录？" } :
                { kind: "explanation", text: "我只查看了结构，尚未提交方案。" }] },
        ]
        const assistant = fixture(async (raw, options) => {
            assert.equal(options.finishMode, "normal")
            if (steps.length === 1) assert.partialDeepStrictEqual(raw, { validation: [{ code: "missing_proposal" }] })
            assert.ok(steps.length)
            return steps.shift()
        })
        const blocks = await assistant.turn(assistantInput({ instruction: "处理记录", datasourceIds: [sourceId] }), turnOptions)
        assert.equal(steps.length, 0)
        assert.doesNotMatch(JSON.stringify(blocks), /操作已完成/)
        assert.partialDeepStrictEqual(blocks, [ask ? { kind: "question", modelText: true } : { kind: "text", modelText: true, blocked: "missing_step" }])
    }
})

test("B33–34 a pre-declaration help loop can explain once, without re-execution or exposing tool payloads", async () => {
    for (const mode of ["valid", "invalid", "limited", "offline"]) {
        let requests = 0, summaries = 0, executions = 0
        const assistant = fixture(async (raw, options) => {
            requests++
            options.beforeSend(Buffer.byteLength(JSON.stringify(raw)))
            if (options.finishMode !== "explanation") return toolCall("list_workspace_capabilities", { contract: "plan.add" })
            assert.equal(++summaries, 1)
            assert.deepEqual(options.tools, {})
            assert.equal(options.allowBatch, false)
            assert.partialDeepStrictEqual(raw, { purpose: "explain_failure", stopped: "repeat_read",
                completedChecks: ["list_workspace_capabilities"],
                readSummary: { executed: 1, cached: 2, recalled: 0, stalled: [
                    { tool: "list_workspace_capabilities", detail: "same_request", cached: true },
                ] } })
            assert.doesNotMatch(JSON.stringify(raw), /"ref"|"results"|plan\.add|private|orders|SELECT|credential/)
            if (mode === "invalid") return toolCall("describe_dataset", { sourceId, tableName: "orders" })
            if (mode === "offline") throw aiFailure("ai_connection_failed")
            return { kind: "finish", blocks: [{ kind: "explanation", text: "反复查阅了同一份功能说明，尚未提交修改。" }] }
        }, { modelRequests: mode === "limited" ? 3 : 5 })
        const blocks = await assistant.turn(assistantInput(task), { ...turnOptions, onToolEvent() { executions++ } })
        assert.equal(executions, 1)
        assert.equal(summaries, mode === "limited" ? 0 : 1)
        assert.equal(requests, 3 + summaries)
        const last = blocks.at(-1)
        if (mode === "valid") assert.ok(last?.kind === "text" && last.modelText && last.blocked === "repeat_read")
        else {
            assert.ok(last?.kind === "question" && !last.modelText)
            assert.match(last.text, mode === "limited" ? /请求上限/ : /功能说明/)
        }
    }
})

test("a failed SQL preflight is explained as a rejected check without forwarding driver output or claiming execution", async () => {
    let calls = 0, preparations = 0
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id: sourceId, name: "private-source", engine: "sqlite" }),
        describe: async () => fixtureSchema({ warnings: [], tables: [{ name: "orders", columns: [{ name: field, type: "REAL" }] }] }),
        isScopeCurrent: () => true,
        prepareRead: async () => {
            preparations++
            throw new ServiceError("invalid_input", "private-driver-message", "sql_invalid")
        },
        execute: async () => assert.fail("no statement may run"),
    }, () => ({
        async request(context, options) {
            if (++calls === 1) return toolCall("describe_dataset", { delivery: { goal: "query", requirements: [{ requirement: "查询" }] },
                sourceId, tableName: "orders" })
            if (calls === 2) return toolCall("propose_sql", { sourceId, destination: "query", sql: "SELECT private_amount FROM orders" })
            assert.equal(calls, 3)
            assert.equal(options.finishMode, "explanation")
            assert.deepEqual(options.tools, {})
            assert.partialDeepStrictEqual(context, { failedCheck: { stage: "prepare", code: "sql_invalid", tool: "propose_sql" },
                submissions: [{ tool: "propose_sql", submitted: 1, executed: 1, failed: 1, passed: 0 }],
                outcome: { draftGenerated: false, delivered: false, saved: false, statementExecuted: false } })
            assert.doesNotMatch(JSON.stringify(context), /private|SELECT|orders|preflight|results/)
            return { kind: "finish", blocks: [{ kind: "explanation", text: "预检未通过，没有执行查询。" }] }
        },
    }), { limits: { ...defaultAssistantLimits, repairs: 0 } })
    const [block] = await assistant.turn(assistantInput({ instruction: "查询", datasourceIds: [sourceId] }), turnOptions)
    assert.equal(preparations, 1)
    assert.equal(calls, 3)
    assert.ok(block?.kind === "text" && block.modelText && block.blocked)
})

test("the terminal explanation unifies inspection and specialist facts without exposing private material", async t => {
    enableTransformProposals(t)
    const tickets = new TransformTickets()
    t.after(() => tickets.dispose())
    const schema = fixtureSchema({ warnings: [], tables: [{ name: "orders", columns: [{ name: field, type: "TEXT" }] }] })
    Object.assign(schema.preferences.access.tables[0]!.columns[0]!, { allowAiValues: true, permissionOrigin: "user" })
    for (const unavailable of [false, true]) {
        let calls = 0, reads = 0
        const reason = "字段取值超过核对上限，脚本又缺少必要映射，未提交修改。"
        const assistant = new WorkspaceAssistant({
            getPublic: () => ({ id: sourceId, name: "private-source", engine: "sqlite" }),
            describe: async () => schema, prepareRead: fixturePrepareRead, isScopeCurrent: () => true,
            execute: async () => {
                reads++
                return Array.from({ length: 21 }, (_, index) => ({ [field]: "private-value-" + index }))
            },
        }, () => ({
            planEdit(context, options) { return this.request(context, options) },
            async request(context, options) {
                const prompt = context as { inspectionTargets: { targetRef: string }[]
                    transformTargets: { fields: { ref: string }[] }[] }
                calls++
                if (calls === 1) return toolCall("inspect_field", { targetRef: prompt.inspectionTargets[0]!.targetRef, mode: "distinct" })
                if (calls === 2) {
                    assert.doesNotMatch(JSON.stringify(context), /private-value-/)
                    return toolCall("plan_transform", { requirement: "private-rule", scope: "value", output: "text",
                        targetRef: prompt.transformTargets[0]!.fields[0]!.ref })
                }
                if (calls === 3) {
                    assert.partialDeepStrictEqual(context, { purpose: "write_transform" })
                    return toolCall("write_transform", { blocked: "missing_mapping" })
                }
                assert.equal(calls, 4)
                assert.equal(options.finishMode, "explanation")
                assert.equal(options.maxOutputTokens, 160)
                assert.deepEqual(options.tools, {})
                assert.partialDeepStrictEqual(context, { inspections: [{ inspection: "too_many_values", valueLimit: 20 }],
                    failedCheck: { tool: "plan_transform", transformBlocked: "missing_mapping" } })
                assert.doesNotMatch(JSON.stringify(context), /private|SELECT|orders|targetRef|instruction|results|sourceId/)
                if (unavailable) throw aiFailure("ai_provider_unavailable")
                return { kind: "finish", blocks: [{ kind: "explanation", text: reason }] }
            },
        }), { transformTickets: tickets, limits: { ...defaultAssistantLimits, repairs: 0, explanationTokens: 160 } })
        const [block] = await assistant.turn(assistantInput({ ...task, instruction: "private-task" }),
            { ...turnOptions, transformProtocol: true, onProposal: () => assert.fail("no script") })
        assert.equal(calls, 4)
        assert.equal(reads, 1)
        assert.ok((block?.kind === "question" || block?.kind === "text") && block.privateContext && block.blocked)
        if (unavailable) {
            assert.ok(!block.modelText)
            assert.match(block.text, /20.*未返回取值.*取值映射/)
        } else assert.ok(block.modelText && block.text === reason)
    }
})

test("one failure explanation respects configured and remaining output limits", async () => {
    for (const available of [undefined, 240]) {
        let attempts = 0
        const assistant = fixture(async (_context, options) => {
            options.beforeSend(100)
            options.onTokens?.({ inputTokens: 10, outputTokens: 10 })
            if (!attempts++) return toolCall(invalid.tool, { ...invalid.args, delivery })
            assert.equal(options.finishMode, "explanation")
            assert.equal(options.maxOutputTokens, available ? available - 10 : 512)
            return finish
        }, { repairs: 0, outputTokens: available ?? null })
        const [reply] = await assistant.turn(assistantInput(task), turnOptions)
        assert.equal(attempts, 2)
        assert.ok(reply?.kind === "text" && reply.modelText)
    }
})

test("a failed lookup cannot replace the rejected proposal in the final explanation", async () => {
    for (const phase of ["decision", "execution"]) {
        let steps = 0
        const assistant = fixture(async (context, options) => {
            if (options.finishMode === "explanation") {
                assert.partialDeepStrictEqual(context, { failedCheck: { tool: "propose_workspace", code: "invalid_union" } })
                assert.doesNotMatch(JSON.stringify(context), /private-|private_amount|SELECT|unknown_query/)
                return finish
            }
            if (++steps === 1) return toolCall(invalid.tool, { ...invalid.args, targets: [target], delivery })
            if (phase === "decision") throw rejectedInput([
                { tool: "describe_workspace", code: "unknown_query", path: ["queryId"], reason: "未知查询" },
            ])
            return toolCall("describe_workspace", { queryId: "missing" })
        }, { repairs: 1 })
        const blocks = await assistant.turn(assistantInput(task), turnOptions)
        assert.equal(steps, 2)
        assert.ok(blocks[0]?.kind === "text" && blocks[0].modelText && blocks[0].blocked)
        assert.ok(!blocks.some(block => block.kind === "draft"))
    }
})

test("a conflicting action after committing to answer receives an isolated explanation of the real conflict", async () => {
    let requests = 0
    const assistant = fixture(async (context, options) => {
        if (++requests === 1) return toolCall("list_workspace_capabilities", { delivery: { ...delivery, goal: "answer" } })
        if (options.finishMode !== "explanation") {
            assert.ok(options.tools.plan_workspace && options.tools.propose_workspace)
            const decision = await modelDecision(context, options, "native")
            return decision.calls([{ toolName: "plan_workspace", input: { actions: [{ kind: "other" }] } }])
        }
        assert.partialDeepStrictEqual(context, { failedCheck: { code: "destination", tool: "plan_workspace", goal: "answer" } })
        assert.doesNotMatch(JSON.stringify(context), /private-|SELECT|actions/)
        return { kind: "finish", blocks: [{ kind: "explanation", text: "我先选了答疑，之后的修改被拒绝，工作台未更改。" }] }
    })
    const [result] = await assistant.turn(assistantInput(task), turnOptions)
    assert.ok(result?.kind === "text" && result.modelText && result.blocked)
    assert.match(result.text, /答疑/)
})

test("the final failure contract permits only one explanation on all three transports", async () => {
    for (const protocol of ["native", "catalog", "structured"] as const) {
        const decision = await modelDecision({}, { tools: { accidental_tool: { inputSchema: z.strictObject({}) } },
            allowFinish: true, allowBatch: true, finishMode: "explanation" }, protocol)
        assert.deepEqual(Object.keys(decision.tools), [protocol === "native" ? "finish_turn" : "assistant_step"])
        assert.doesNotMatch(decision.prompt, /accidental_tool/)
        const submit = (value: object) => protocol === "structured" ? decision.structured(value)
            : protocol === "native" ? decision.calls([{ toolName: "finish_turn",
                input: Object.fromEntries(Object.entries(value).filter(([key]) => key !== "kind")) }])
            : decision.calls([{ toolName: "assistant_step", input: value }])
        assert.deepEqual(submit(finish), finish)
        for (const rejected of [{ ...finish, taskProgress: {} }, { blocks: [explanation, explanation] },
            { blocks: [{ ...explanation, refs: ["r1"] }] }, { blocks: [{ kind: "text", text: "成功" }] },
            toolCall("accidental_tool", {})]) {
            assert.throws(() => submit({ kind: "finish", ...rejected }), { reason: "ai_invalid_response" })
        }
    }
})

test("an oversized request before declaration permits only one isolated explanation within both size limits", async () => {
    const long = { ...task, instruction: "私有需求".repeat(120) }
    for (const fits of [true, false]) {
        let attempts = 0, sent = 0
        const assistant = fixture(async (context, options) => {
            assert.equal(options.finishMode, "explanation")
            assert.deepEqual(options.tools, {})
            assert.doesNotMatch(JSON.stringify(context), /private|私有需求|SELECT|instruction|results/)
            assert.partialDeepStrictEqual(context, { purpose: "explain_failure", stopped: "context",
                sizeLimit: { scope: "request", maxBytes: 1024 } })
            attempts++
            options.beforeSend(fits ? 2048 : 2049)
            sent++
            return finish
        }, { promptKiB: 1, modelRequests: 1, requestKiB: 2 })
        const [block] = await assistant.turn(assistantInput(long), turnOptions)
        assert.equal(attempts, 1)
        assert.equal(sent, fits ? 1 : 0)
        if (fits) assert.ok(block?.kind === "text" && block.modelText && block.blocked === "turn_limit")
        else {
            assert.ok(block?.kind === "question" && block.blocked === "turn_limit")
            assert.match(block.text, /本次.*1 KiB/)
            assert.doesNotMatch(block.text, /2 KiB|private|私有需求/)
        }
    }
})

test("an exhausted cumulative budget can only spend the exact remaining bytes on an explanation of the preflight", async () => {
    for (const remaining of [0, 4096]) {
        const sent: number[] = []
        let summaries = 0
        const assistant = fixture(async (context, options) => {
            if (options.finishMode === "explanation") {
                summaries++
                assert.deepEqual(options.tools, {})
                assert.partialDeepStrictEqual(context, { stopped: "bytes", preflight: { operation: "select", executed: false },
                    submissions: [{ tool: "validate_query", submitted: 1, executed: 1, failed: 0, passed: 1 }],
                    outcome: { draftGenerated: false, delivered: false, saved: false, statementExecuted: false },
                    sizeLimit: { scope: "turn", maxBytes: 16384, remainingBytes: 4096 } })
                assert.doesNotMatch(JSON.stringify(context), /private|SELECT|orders|instruction|金额|results/)
                options.beforeSend(4096)
                sent.push(4096)
                return finish
            }
            const size = sent.length ? 4097 : 16384 - remaining
            options.beforeSend(size)
            sent.push(size)
            return toolCall("validate_query", { delivery, sourceId, sql: "SELECT private_amount FROM orders" })
        }, { modelRequests: 2, requestKiB: 16 })
        const [block] = await assistant.turn(assistantInput(task), turnOptions)
        assert.deepEqual(sent, remaining ? [12288, 4096] : [16384])
        assert.equal(summaries, remaining ? 1 : 0)
        if (remaining) assert.ok(block?.kind === "text" && block.modelText && block.blocked === "turn_limit")
        else {
            assert.ok(block?.kind === "question" && block.blocked === "turn_limit")
            assert.match(block.text, /预检.*未执行.*16 KiB/)
        }
    }
})

test("mode conflicts retain the precise correction and only allowlisted properties reach the terminal explanation", async () => {
    let decisions = 0
    const assistant = fixture(async (context, options) => {
        options.beforeSend(1024)
        assert.doesNotMatch(JSON.stringify(context), /private-mode|private-candidate/)
        if (options.finishMode === "explanation") {
            assert.doesNotMatch(JSON.stringify(context), /private|SELECT|orders/)
            assert.partialDeepStrictEqual(context, { failedCheck: { section: "mode", goal: "edit",
                allowedModes: ["operations", "replace"], path: ["mode"], code: "invalid_value" } })
            return finish
        }
        if (decisions++) assert.partialDeepStrictEqual(context, { validation: [{ path: ["mode"], code: "invalid_value",
            constraint: { expected: "string", choices: ["operations", "replace"] } }] })
        return toolCall("propose_workspace", { delivery, mode: "private-mode", candidate: { payload: "private-candidate" } })
    }, { modelRequests: 3, repairs: 1 })
    const [block] = await assistant.turn(assistantInput(task), turnOptions)
    assert.equal(decisions, 2)
    assert.ok(block?.kind === "text" && block.modelText)
})

test("an intervening metadata lookup cannot erase the failed target before the final explanation", async () => {
    let attempts = 0
    const assistant = fixture(async (context, options) => {
        if (options.finishMode === "explanation") {
            assert.partialDeepStrictEqual(context, { completedChecks: ["describe_workspace"], stopped: "repeat_read",
                failedCheck: { targetProperty: "role", section: "targets" } })
            return finish
        }
        if (!attempts++) return toolCall(invalid.tool, { ...invalid.args, delivery })
        assert.match(JSON.stringify(context), /普通表格.*省略 role/)
        if (attempts === 2) return toolCall("describe_workspace", { queryId: 0 })
        return toolCall("describe_workspace", {})
    })
    const [reply] = await assistant.turn(assistantInput(task), turnOptions)
    assert.ok(reply?.kind === "text" && reply.modelText && reply.blocked === "repeat_read")
})

test("failed targets get contextual repairs then a single isolated model explanation, with no business payload", async () => {
    const input = assistantInput(task)
    const phases: string[] = []
    const executed: string[] = []
    const assistant = fixture(async (context, options) => {
        const decision = await modelDecision(context, options, "native")
        options.beforeSend(Buffer.byteLength(decision.prompt))
        phases.push(options.finishMode!)
        if (phases.length === 1) return decision.calls([{ toolName: "describe_workspace", input: { delivery } }])
        if (options.finishMode === "explanation") {
            assert.equal(options.systemPrompt, FAILURE_EXPLANATION_PROMPT)
            assert.deepEqual(Object.keys(decision.tools), ["finish_turn"])
            assert.equal(options.allowBatch, false)
            assert.equal(options.maxOutputTokens, 512)
            assert.doesNotMatch(decision.prompt, /private|SELECT|operations|queries|results|validation/)
            assert.partialDeepStrictEqual(context, { instruction: task.instruction, completedChecks: ["describe_workspace"],
                submissions: [{ tool: invalid.tool, submitted: 3, executed: 0, failed: 0, passed: 0, cached: 0 }],
                stopped: "no_progress", failedCheck: { tool: invalid.tool, section: "targets", targetIndex: 0, targetProperty: "role" } })
            return decision.calls([{ toolName: "finish_turn", input: { blocks: [explanation] } }])
        }
        if (phases.length > 2) assert.match(decision.prompt, /普通表格.*省略 role/)
        return decision.calls([{ toolName: invalid.tool, input: invalid.args }])
    })
    const blocks = await assistant.turn(input, { ...turnOptions, onToolEvent: e => executed.push(e.tool) })
    assert.deepEqual(executed, ["describe_workspace"])
    assert.deepEqual(phases, ["normal", "normal", "normal", "normal", "explanation"])
    assert.deepEqual(blocks, [{ kind: "text", text: explanation.text, refs: [], modelText: true, blocked: "no_progress" }])
    assistantResponseSchema.parse({ requestId: input.requestId, traceId: randomUUID(), blocks })
})

test("invalid replies, timeouts and exhausted quota do not restart execution or displace the safe local cause", async () => {
    for (const mode of ["invalid", "provider", "timeout", "limit", "cancel", "revoked", "private"] as const) {
        const controller = new AbortController()
        let count = 0, revoked = false
        const assistant = fixture(async (context, options) => {
            options.beforeSend(100)
            if (options.finishMode !== "explanation") {
                if (mode === "private") return toolCall("plan_workspace", { delivery, actions: [{ kind: "displayRule" }], targets })
                return toolCall(invalid.tool, { ...invalid.args, delivery })
            }
            count++
            if (mode === "private") {
                assert.ok(!Object.hasOwn(context as object, "instruction"))
                assert.doesNotMatch(JSON.stringify(context), /private|金额/)
                return finish
            }
            if (mode === "provider") throw aiFailure("ai_provider_unavailable")
            if (mode === "timeout") throw aiFailure("ai_timeout")
            if (mode === "cancel") controller.abort()
            if (mode === "revoked") revoked = true
            return toolCall("describe_workspace", {})
        }, { repairs: 1, modelRequests: mode === "limit" ? 2 : 5 })
        const result = assistant.turn(assistantInput(task), { ...turnOptions, signal: controller.signal,
            assertCurrent() { if (revoked) throw new Error("permission changed") },
            onToolEvent() { assert.fail("no executor may be reached") } })
        if (mode === "cancel") await assert.rejects(result, { reason: "ai_cancelled" })
        else if (mode === "revoked") await assert.rejects(result, /permission changed/)
        else {
            const [block] = await result
            if (mode === "private") assert.ok(block?.kind === "text" && block.privateContext && block.modelText)
            else {
                assert.ok(block?.kind === "question" && !block.modelText && block.blocked === "turn_limit")
                assert.match(block.text, /展示位置/)
                assert.doesNotMatch(block.text, /private/)
            }
        }
        assert.equal(count, mode === "limit" ? 0 : 1)
    }
})

function verifiedDisplay(raw: unknown) {
    const context = raw as { purpose?: string; expected?: { possibleRefs: string[] }[] }
    if (context.purpose !== "review_delivery") return
    return toolCall("review_delivery", { decision: "deliver", items: [{ taskId: "t1", status: "completed", refs: context.expected![0]!.possibleRefs }] })
}

test("valid correction can switch strategy and a model explanation can end recovery without a second explanation", async () => {
    for (const complete of [true, false]) {
        const steps = [toolCall(invalid.tool, { ...invalid.args, delivery }), complete ?
            toolCall("plan_workspace", { delivery, targets: [target],
                actions: [{ kind: "columnWidth", targetId: "orders", field, width: 186 }] }) : finish]
        const assistant = fixture(async (raw, options) => {
            const review = verifiedDisplay(raw)
            if (review) return review
            assert.equal(options.finishMode, "normal")
            assert.ok(options.tools.plan_workspace && options.tools.propose_workspace)
            return steps.shift()
        })
        const blocks = await assistant.turn(assistantInput(task), turnOptions)
        assert.equal(steps.length, 0)
        if (complete) {
            const draft = assertDraft(blocks)
            assert.deepEqual(draft.queries, current.queries)
            const [table] = draft.components
            assert.ok(table?.type === "table")
            assert.partialDeepStrictEqual(table.columns?.[0], { field, width: 186 })
        } else {
            const [reply] = blocks
            assert.ok(reply?.kind === "text" && reply.modelText && reply.text === explanation.text)
        }
    }
})

test("authorized calculations use a query and display-only conversions use a pending browser script", async t => {
    const sql = "SELECT private_amount / 100.0 AS private_amount FROM orders"
    const source = hundredthDisplay
    const tickets = new TransformTickets()
    enableTransformProposals(t)
    t.after(() => tickets.dispose())
    for (const path of ["query", "script"]) {
        const instruction = path === "query" ? "把该列原值除以100，作为查询结果返回" : "按原值的百分之一展示该列"
        const input = assistantInput({ ...task, instruction })
        const goal = { goal: "edit", requirements: [{ id: "t1", requirement: instruction }] }
        const proposals: TransformProposal[] = []
        let requests = 0
        const assistant = fixture(async (context, options) => {
            const review = verifiedDisplay(context)
            if (review) return review
            if (++requests === 2 && path === "script") {
                assert.partialDeepStrictEqual(context, { purpose: "write_transform" })
                return toolCall("write_transform", { source })
            }
            assert.equal(requests, 1)
            assert.ok(options.tools.plan_transform && options.tools.plan_workspace && options.tools.propose_workspace)
            if (path === "query") return toolCall("propose_workspace", { delivery: goal, mode: "operations",
                targets: [{ taskId: "t1", componentId: "orders", kind: "query", queryId: "q", intent: "changed" }],
                candidate: { operations: [{ type: "query.replace", query: { id: "q", datasourceId: sourceId, sql } }] } })
            const { transformTargets } = context as { transformTargets: { fields: { name: string; ref: string }[] }[] }
            const selected = transformTargets[0]?.fields.find(item => item.name === field)
            assert.ok(selected)
            return toolCall("plan_transform", { requirement: instruction, targetRef: selected.ref, output: "text", scope: "value" })
        }, {}, tickets)
        const blocks = await assistant.turn(input, { ...turnOptions, transformProtocol: true, onProposal: p => proposals.push(p) })
        if (path === "script") {
            assert.equal(requests, 2)
            assert.equal(proposals.length, 1)
            assert.partialDeepStrictEqual(proposals[0]?.candidate, { source, componentId: "orders", spec: { target: field } })
            assert.ok(!blocks.some(b => b.kind === "draft"))
            assert.ok(!JSON.stringify(blocks).includes(source))
        } else {
            assert.equal(proposals.length, 0)
            const result = assertDraft(blocks)
            assert.equal(result.queries[0]?.sql, sql)
            assert.deepEqual(result.components, current.components)
        }
    }
})

test("replanning restores authorized alternatives and lets the model submit a checked replacement query", async () => {
    const instruction = "把金额从分换算为元，查询结果也要按元返回"
    const sql = "SELECT private_amount / 100.0 AS private_amount FROM orders"
    let attempts = 0
    const assistant = fixture(async (context, options) => {
        assert.equal(options.finishMode, "normal")
        if (++attempts === 1) {
            return toolCall("propose_workspace", { mode: "operations", targets: [target],
                delivery: { goal: "edit", requirements: [{ id: "t1", requirement: instruction }] },
                candidate: { operations: [{ type: "table.columns", componentId: "orders", columns: [{ field, format: "unavailable" }] }] } })
        }
        if (attempts === 2) {
            assert.ok(options.tools.replan)
            return toolCall("replan", {})
        }
        assert.equal(attempts, 3)
        assert.ok(options.tools.plan_workspace && options.tools.plan_transform && options.tools.propose_workspace)
        assert.ok(!options.tools.propose_sql)
        assert.ok(!Object.hasOwn(context as object, "targets"), "failed target does not become a checkpoint")
        return toolCall("propose_workspace", { mode: "operations",
            targets: [{ taskId: "t1", componentId: "orders", kind: "query", queryId: "q", intent: "changed" }],
            candidate: { operations: [{ type: "query.replace", query: { id: "q", datasourceId: sourceId, sql } }] } })
    })
    const blocks = await assistant.turn(assistantInput({ ...task, instruction }), {
        ...turnOptions, transformProtocol: true, onProposal() { assert.fail("no automatic script fallback") },
    })
    const draft = assertDraft(blocks)
    assert.equal(draft.queries[0]?.sql, sql)
    assert.deepEqual(draft.components, current.components)
    assert.notEqual(current.queries[0]?.sql, sql)
})
