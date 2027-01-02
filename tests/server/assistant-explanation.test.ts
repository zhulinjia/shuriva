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
import { assertDraft, assistantInput, fixturePrepareRead, fixtureSchema, scriptedReads, toolCall, turnOptions , proposalDocument } from "../fixtures/assistant-input.js"

const sourceId = randomUUID()
const field = "private_amount"
const current = workspaceDocumentSchema.parse({
    version: 3, title: "private-workspace",
    queries: [{ id: "q", datasourceId: sourceId, operation: queryOperation, table: "orders", fields: [field],
        sql: "SELECT private_amount FROM orders" }],
    components: [{ type: "table", id: "orders", queryId: "q", title: "private-orders", columns: [{ field, label: "金额" }] }],
})
const task = { current, instruction: "将金额按两位小数显示", datasourceIds: [sourceId] }
const invalid = toolCall("propose_workspace", { operations: [{ type: "private-operation" }] })
const explanation = { kind: "explanation", text: "我已核对订单表。提交的列位置有误，金额显示还没改动。可以重新指定金额列后再试。" }
const finish = { kind: "finish", blocks: [explanation] }

function fixture(request: WorkspaceModel["request"], limits: Partial<AssistantLimits> = {}, tickets?: TransformTickets) {
    return new WorkspaceAssistant({
        getPublic: () => ({ id: sourceId, name: "private-source", engine: "sqlite" }),
        describe: async () => fixtureSchema({ warnings: [], tables: [{ name: "orders", columns: [{ name: field, type: "REAL" }] }] }),
        prepareRead: fixturePrepareRead, isScopeCurrent: () => true,
    }, () => ({ request }), {
        limits: { ...defaultAssistantLimits, ...limits },
        transformTickets: tickets ?? { available: true, issue() { assert.fail("a script has not been requested") } },
    })
}

test("an unchanged proposal reports the actual outcome without echoing the private target", async () => {
    let decisions = 0
    const assistant = fixture(async () => {
        decisions++
        return toolCall("propose_workspace", { operations: [
            { type: "component.update", componentId: "orders", changes: { title: "private-orders" } },
        ] })
    }, { modelRequests: 3, repairs: 0 })
    const [result] = await assistant.turn(assistantInput(task), turnOptions)
    assert.equal(decisions, 1)
    assert.ok(result?.kind === "text" && !result.modelText && result.text.includes("相同"))
    assert.doesNotMatch(result.text, /private-|SELECT|orders/)
})

test("C41 four failed checks and two cached failures remain visible after a successful lookup", async () => {
    const calls = [1, 1, 2, 2, 3, 4].map(id => toolCall("propose_workspace", { operations: [{ type: "private-operation-" + id }] }))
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

test("public metadata alone allows an explanation or clarification without committing a proposal", async () => {
    for (const ask of [true, false]) {
        const steps = [
            toolCall("describe_dataset", { sourceId, tableName: "orders" }),
            { kind: "finish", blocks: [ask ? { kind: "question", text: "需要哪些记录？" } :
                { kind: "text", refs: [], text: "我只查看了结构，尚未提交方案。" }] },
        ]
        const assistant = fixture(async () => steps.shift())
        const blocks = await assistant.turn(assistantInput({ instruction: "处理记录", datasourceIds: [sourceId] }), turnOptions)
        assert.equal(steps.length, 0)
        assert.equal(blocks[0]?.kind, ask ? "question" : "text")
        assert.ok(!blocks.some(block => block.kind === "draft" || block.kind === "sql"))
    }
})

test("B33–34 a pre-declaration help loop can explain once, without re-execution or exposing tool payloads", async () => {
    for (const mode of ["valid", "invalid", "limited", "offline"]) {
        let requests = 0, summaries = 0, executions = 0
        const assistant = fixture(async (raw, options) => {
            requests++
            options.beforeSend(Buffer.byteLength(JSON.stringify(raw)))
            if (options.finishMode !== "explanation") return toolCall("list_workspace_capabilities", { contract: "operation.component.add" })
            assert.equal(++summaries, 1)
            assert.deepEqual(options.tools, {})
            assert.equal(options.allowBatch, false)
            assert.match(options.systemPrompt!, /初步建议.*布局.*不要求用户拆分/)
            assert.doesNotMatch(options.systemPrompt!, /分步提出需求/)
            assert.partialDeepStrictEqual(raw, { purpose: "explain_failure", stopped: "repeat_read",
                completedChecks: ["list_workspace_capabilities"],
                readSummary: { executed: 1, cached: 3, recalled: 0, stalled: [
                    { tool: "list_workspace_capabilities", detail: "same_request", cached: true },
                ] } })
            assert.doesNotMatch(JSON.stringify(raw), /"ref"|"results"|component\.add|private|orders|SELECT|credential/)
            if (mode === "invalid") return toolCall("describe_dataset", { sourceId, tableName: "orders" })
            if (mode === "offline") throw aiFailure("ai_connection_failed")
            return { kind: "finish", blocks: [{ kind: "explanation", text: "反复查阅了同一份功能说明，尚未提交修改。" }] }
        }, { modelRequests: mode === "limited" ? 3 : 5 })
        const blocks = await assistant.turn(assistantInput(task), { ...turnOptions, onToolEvent() { executions++ } })
        assert.equal(executions, 1)
        assert.equal(summaries, mode === "limited" ? 0 : 1)
        assert.equal(requests, mode === "limited" ? 3 : 4 + summaries)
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
            if (++calls === 1) return toolCall("describe_dataset", {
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
            if (!attempts++) return toolCall(invalid.tool, invalid.args)
            assert.equal(options.finishMode, "explanation")
            assert.equal(options.maxOutputTokens, available ? available - 10 : 512)
            return finish
        }, { repairs: 0, outputTokens: available ?? null })
        const [reply] = await assistant.turn(assistantInput(task), turnOptions)
        assert.equal(attempts, 2)
        assert.ok(reply?.kind === "text" && reply.modelText)
    }
})

test("a later rejected batch cannot erase the checked proposal or change the delivery receipt", async () => {
    const sql = "SELECT id, state FROM events"
    const description = toolCall("describe_dataset", {
        sourceId, tableName: "events",
    })
    const checked = toolCall("validate_query", { sourceId, sql })
    const table = { id: "private-table", type: "table", title: "清单", queryId: "q" }
    const detail = { id: "private-detail", type: "detail", title: "明细", queryId: "q",
        rowFrom: { componentId: table.id, keyField: "id" },
        pageFilters: [{ field: "state", operator: "eq" }, { field: "id", operator: "eq" }] }
    const candidate = { version: 3, title: "private-title", queries: [{ id: "q", datasourceId: sourceId, sql }] }
    const rejected = toolCall("propose_workspace", { create: proposalDocument({
        ...candidate, components: [table, detail], layout: { type: "container", id: "root", direction: "vertical",
            children: [table, detail].map(({ id }) => ({ type: "component", componentId: id })) },
    }) })
    // Use an invalid mixed batch. Independent inspections of a single revision
    // may themselves be legal, and must not be made illegal to trigger recovery.
    const batch = { kind: "metadata", calls: [toolCall("inspect_proposal", { revision: 1 }), toolCall("propose_workspace", { operations: [] })] }
    const attempts = defaultAssistantLimits.stallLimit + 1
    const rejectedBatches = Array.from({ length: attempts }, () => batch)
    const invented = { kind: "finish", blocks: [{ kind: "explanation", text: "未提交校验，已保存。" }] }
    for (const reply of [invented, { kind: "finish", blocks: [] }]) {
        const trial = scriptedReads(sourceId, [description, checked, rejected, ...rejectedBatches, reply])
        const [notice] = await trial.run("查看记录及其详情")
        const terminal = trial.requests.at(-1)
        assert.partialDeepStrictEqual(terminal, {
            purpose: "explain_failure", stopped: "no_progress",
            failedCheck: { tool: "propose_workspace" },
            proposalChecks: [{ reason: "关联组件不能单独放在画布上。" }, { reason: "关联详情不能独立接收页面筛选。" }],
            latestFailure: { code: "metadata_only", batch: { attempts, executed: false } },
            submissions: [{ tool: "validate_query", passed: 1 }, { tool: "propose_workspace", executed: 1, failed: 1 }],
            outcome: { draftGenerated: false, saved: false, delivered: false, statementExecuted: false },
        })
        assert.doesNotMatch(JSON.stringify(terminal), /private-|SELECT|events/)
        assert.ok((notice?.kind === "text" || notice?.kind === "question") && notice.systemFacts && notice.blocked)
        assert.equal(!!notice.modelText, reply === invented)
        assert.match(notice.systemFacts, /预检通过.*已提交校验.*画布.*页面筛选.*整批未执行.*未交付.*未保存/)
        assert.doesNotMatch(notice.systemFacts, /已保存|private-|SELECT|inspect_proposal|\[\d+\]/)
    }
    const valid = toolCall("propose_workspace", { create: proposalDocument({ ...candidate, components: [table] }) })
    const direct = scriptedReads(sourceId, [description, checked, rejected, invented])
    const [directReply] = await direct.run()
    assert.ok(directReply?.kind === "text" && directReply.modelText && directReply.systemFacts)
    assert.match(directReply.systemFacts, /已提交校验.*画布.*页面筛选.*未保存/)
    assert.equal(direct.requests.length, 4)
    const corrected = scriptedReads(sourceId, [description, checked, rejected, batch, valid])
    const blocks = await corrected.run()
    assertDraft(blocks)
    assert.doesNotMatch(JSON.stringify(blocks), /systemFacts|未通过/)
    assert.doesNotMatch(JSON.stringify(corrected.requests), /explain_failure/)
})

test("a failed lookup cannot replace the rejected proposal in the final explanation", async () => {
    for (const phase of ["decision", "execution"]) {
        let steps = 0
        const assistant = fixture(async (context, options) => {
            if (options.finishMode === "explanation") {
                assert.partialDeepStrictEqual(context, { failedCheck: { tool: "propose_workspace", code: "invalid_union" } })
                assert.partialDeepStrictEqual(context, { latestFailure: { tool: "describe_workspace" } })
                assert.doesNotMatch(JSON.stringify(context), /private-|private_amount|SELECT|missing"/)
                return finish
            }
            if (++steps === 1) return invalid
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
            { blocks: [{ ...explanation, systemFacts: "已保存" }] },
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
            return toolCall("validate_query", { sourceId, sql: "SELECT private_amount FROM orders" })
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
            assert.partialDeepStrictEqual(context, { failedCheck: { path: [], code: "unrecognized_keys" } })
            return finish
        }
        if (decisions++) assert.partialDeepStrictEqual(context, { validation: [{ path: [], code: "unrecognized_keys" }] })
        return toolCall("propose_workspace", { mode: "private-mode", candidate: { payload: "private-candidate" } })
    }, { modelRequests: 3, repairs: 1 })
    const [block] = await assistant.turn(assistantInput(task), turnOptions)
    assert.equal(decisions, 2)
    assert.ok(block?.kind === "text" && block.modelText)
})

test("an intervening metadata lookup cannot erase the rejected operation before the final explanation", async () => {
    let attempts = 0
    const assistant = fixture(async (context, options) => {
        if (options.finishMode === "explanation") {
            assert.partialDeepStrictEqual(context, { completedChecks: ["describe_workspace"], stopped: "repeat_read",
                failedCheck: { tool: invalid.tool } })
            return finish
        }
        if (!attempts++) return toolCall(invalid.tool, invalid.args)
        assert.partialDeepStrictEqual(context, { validation: [{ path: ["candidate", "operations", 0, "type"], code: "invalid_union" }] })
        if (attempts === 2) return toolCall("describe_workspace", { queryId: 0 })
        return toolCall("describe_workspace", {})
    })
    const [reply] = await assistant.turn(assistantInput(task), turnOptions)
    assert.ok(reply?.kind === "text" && reply.modelText && reply.blocked === "repeat_read")
})

test("rejected operations get contextual repairs then a single isolated model explanation, with no business payload", async () => {
    const input = assistantInput(task)
    const phases: string[] = []
    const executed: string[] = []
    const assistant = fixture(async (context, options) => {
        const decision = await modelDecision(context, options, "native")
        options.beforeSend(Buffer.byteLength(decision.prompt))
        phases.push(options.finishMode!)
        if (phases.length === 1) return decision.calls([{ toolName: "describe_workspace", input: {} }])
        if (options.finishMode === "explanation") {
            assert.equal(options.systemPrompt, FAILURE_EXPLANATION_PROMPT)
            assert.deepEqual(Object.keys(decision.tools), ["finish_turn"])
            assert.equal(options.allowBatch, false)
            assert.equal(options.maxOutputTokens, 512)
            assert.doesNotMatch(decision.prompt, /private|SELECT|candidate":|operations":|queries|results|validation/)
            assert.partialDeepStrictEqual(context, { instruction: task.instruction, completedChecks: ["describe_workspace"],
                submissions: [{ tool: invalid.tool, submitted: 4, executed: 1, failed: 1, cachedFailures: 3 }],
                stopped: "no_progress", failedCheck: { tool: invalid.tool } })
            return decision.calls([{ toolName: "finish_turn", input: { blocks: [explanation] } }])
        }
        if (phases.length > 2) assert.ok(Object.hasOwn(context as object, "validation"))
        return decision.calls([{ toolName: invalid.tool, input: invalid.args }])
    })
    const blocks = await assistant.turn(input, { ...turnOptions, onToolEvent: e => executed.push(e.tool) })
    assert.equal(executed[0], "describe_workspace")
    assert.deepEqual(phases, ["normal", "normal", "normal", "normal", "normal", "explanation"])
    assert.partialDeepStrictEqual(blocks, [{ kind: "text", text: explanation.text, refs: [], modelText: true, blocked: "no_progress" }])
    const [notice] = blocks
    assert.ok(notice?.kind === "text" && notice.systemFacts)
    assert.match(notice.systemFacts, /提交|校验/)
    assistantResponseSchema.parse({ requestId: input.requestId, traceId: randomUUID(), blocks })
})

test("invalid replies, timeouts and exhausted quota do not restart execution or displace the safe local cause", async () => {
    for (const mode of ["invalid", "provider", "timeout", "limit", "cancel", "revoked", "private"] as const) {
        const controller = new AbortController()
        let count = 0, revoked = false
        const assistant = fixture(async (context, options) => {
            options.beforeSend(100)
            if (options.finishMode !== "explanation") {
                if (mode === "private") return toolCall("plan_transform", {})
                return toolCall(invalid.tool, invalid.args)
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
            onToolEvent(event) { assert.equal(event.tool, invalid.tool) } })
        if (mode === "cancel") await assert.rejects(result, { reason: "ai_cancelled" })
        else if (mode === "revoked") await assert.rejects(result, /permission changed/)
        else {
            const [block] = await result
            if (mode === "private") {
                assert.ok(block?.kind === "text" && block.privateContext && block.modelText && block.systemFacts)
                assert.doesNotMatch(block.systemFacts, /private|金额|SELECT|orders/)
            }
            else {
                assert.ok(block?.kind === "question" && !block.modelText && block.blocked === "turn_limit")
                assert.match(block.text, /第 1 项修改未通过检查/)
                assert.doesNotMatch(block.text, /private/)
            }
        }
        assert.equal(count, mode === "limit" ? 0 : 1)
    }
})

test("valid correction can switch strategy and a model explanation can end recovery without a second explanation", async () => {
    for (const complete of [true, false]) {
        const steps = [toolCall(invalid.tool, invalid.args), complete ?
            toolCall("propose_workspace", {
                operations: [{ type: "component.update", componentId: "orders", changes: { columns: [{ field, width: 186 }] } }] }) : finish]
        const assistant = fixture(async (_raw, options) => {
            assert.equal(options.finishMode, "normal")
            assert.ok(options.tools.propose_workspace)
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
        const proposals: TransformProposal[] = []
        let requests = 0
        const assistant = fixture(async (context, options) => {
            if (++requests === 2 && path === "script") {
                assert.partialDeepStrictEqual(context, { purpose: "write_transform" })
                return toolCall("write_transform", { source })
            }
            assert.equal(requests, 1)
            assert.ok(options.tools.plan_transform && options.tools.propose_workspace)
            if (path === "query") return toolCall("propose_workspace", { operations: [{ type: "query.replace", query: { id: "q", datasourceId: sourceId, sql } }] })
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

test("a failed proposal retains authorized alternatives and lets the model submit a checked replacement query", async () => {
    const instruction = "把金额从分换算为元，查询结果也要按元返回"
    const sql = "SELECT private_amount / 100.0 AS private_amount FROM orders"
    let attempts = 0
    const assistant = fixture(async (context, options) => {
        assert.equal(options.finishMode, "normal")
        if (++attempts === 1) {
            return toolCall("propose_workspace", { operations: [{ type: "component.update", componentId: "orders", changes: { columns: [{ field, format: "unavailable" }] } }] })
        }
        assert.ok(!options.tools.replan)
        assert.equal(attempts, 2)
        assert.ok(options.tools.plan_transform && options.tools.propose_workspace)
        assert.ok(!options.tools.propose_sql)
        assert.ok(!Object.hasOwn(context as object, "targets"), "rejected operation does not become a checkpoint")
        return toolCall("propose_workspace", { operations: [{ type: "query.replace", query: { id: "q", datasourceId: sourceId, sql } }] })
    })
    const blocks = await assistant.turn(assistantInput({ ...task, instruction }), {
        ...turnOptions, transformProtocol: true, onProposal() { assert.fail("no automatic script fallback") },
    })
    const draft = assertDraft(blocks)
    assert.equal(draft.queries[0]?.sql, sql)
    assert.deepEqual(draft.components, current.components)
    assert.notEqual(current.queries[0]?.sql, sql)
})
