import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { z } from "zod"
import { defaultAssistantLimits, type AssistantLimits } from "../../server/ai/assistant-limits.js"
import { aiFailure } from "../../server/ai/failure.js"
import { modelDecision } from "../../server/ai/model-decision.js"
import { FAILURE_EXPLANATION_PROMPT } from "../../server/ai/prompt.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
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
const delivery = { goal: "edit", requirements: [{ id: "t1", requirement: task.instruction, proof: "column" }] }
const target = { taskId: "t1", kind: "column", field, componentId: "orders", intent: "changed", check: "display" }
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
            assert.ok(!options.tools.plan_workspace && !options.tools.propose_workspace && !options.tools.propose_sql)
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

test("valid correction can switch strategy and a model explanation can end recovery without a second explanation", async () => {
    for (const complete of [true, false]) {
        const steps = [toolCall(invalid.tool, { ...invalid.args, delivery }), complete ?
            toolCall("plan_workspace", { targets: [target], actions: [{ kind: "formatField", targetId: "orders", role: "column",
                field, display: { format: "number", precision: 2 } }] }) : finish]
        const assistant = fixture(async (_, options) => {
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
            assert.partialDeepStrictEqual(table.columns?.[0], { field, format: "number", precision: 2 })
        } else {
            const [reply] = blocks
            assert.ok(reply?.kind === "text" && reply.modelText && reply.text === explanation.text)
        }
    }
})

test("the same display request accepts a format, an authorized query or a pending browser script", async t => {
    const instruction = "按原值的百分之一展示该列"
    const input = assistantInput({ ...task, instruction })
    const goal = { goal: "edit", requirements: [{ id: "t1", requirement: instruction }] }
    const sql = "SELECT private_amount / 100.0 AS private_amount FROM orders"
    const source = hundredthDisplay
    const tickets = new TransformTickets()
    enableTransformProposals(t)
    t.after(() => tickets.dispose())
    for (const path of ["format", "query", "script"]) {
        const proposals: TransformProposal[] = []
        let requests = 0
        const assistant = fixture(async (context, options) => {
            if (++requests === 2 && path === "script") {
                assert.partialDeepStrictEqual(context, { purpose: "write_transform" })
                return toolCall("write_transform", { source })
            }
            assert.equal(requests, 1)
            assert.ok(options.tools.plan_transform && options.tools.plan_workspace && options.tools.propose_workspace)
            if (path === "format") return toolCall("plan_workspace", { delivery: goal, targets: [target], actions: [
                { kind: "formatField", targetId: "orders", role: "column", field, display: { format: "number", scale: "cents" } },
            ] })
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
            if (path === "query") {
                assert.equal(result.queries[0]?.sql, sql)
                assert.deepEqual(result.components, current.components)
            } else {
                assert.deepEqual(result.queries, current.queries)
                assert.partialDeepStrictEqual(result.components[0], { columns: [{ field, format: "number", scale: "cents" }] })
            }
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
        assert.partialDeepStrictEqual(context, { targets: [target] })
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
