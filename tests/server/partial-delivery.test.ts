import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { assistantResponseSchema, type AssistantResponse } from "../../shared/schemas/assistant-turn.js"
import { taskReportSchema } from "../../shared/schemas/task-progress.js"
import type { TraceEvent } from "../../shared/schemas/assistant-trace.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { defaultAssistantLimits } from "../../server/ai/assistant-limits.js"
import { aiFailure } from "../../server/ai/failure.js"
import { ServiceError } from "../../server/errors.js"
import { assistantInput, fixturePrepareRead, fixtureSchema, toolCall, turnOptions, proposalDocument } from "../fixtures/assistant-input.js"
import { assertRecoveryTools } from "../fixtures/repeated-repair-assistant.js"

const sourceId = randomUUID()
const read = toolCall("describe_dataset", { sourceId, tableName: "example" })
const done = { id: "a", requirement: "明细", status: "completed", componentIds: ["list"] }
const todo = { id: "b", requirement: "分组", status: "needs_input", reason: "分组规则未知", suggestion: "请指定分组字段" }
const progress = { items: [todo] }
const component = { type: "table", queryId: "q", id: "list", title: "明细" }
const base = { id: "q", datasourceId: sourceId, sql: "SELECT id FROM example" }
const candidate = { version: 3, title: "核对", queries: [base], components: [component] }
function propose(extra: object = {}, changes: object = {}) {
    return toolCall("propose_workspace", { create: { ...proposalDocument(candidate), ...changes }, ...extra })
}
const staged = propose({ continue: true, taskProgress: progress })
const invalid = propose({}, { queries: [{ ...base, sql: "SELECT absent FROM example" }] })
const explain = { kind: "finish", blocks: [{ kind: "explanation", text: "分组仍需确认。" }] }
const withheld = { kind: "finish", blocks: [{ kind: "explanation", text: "部分必要条件尚未核实，已按要求暂缓整体交付。" }] }

function fixture(steps: unknown[], requests: number | null = 12, failPreflight = false) {
    let current = true
    const controller = new AbortController()
    const offered: string[][] = []
    const events: TraceEvent[] = []
    const prompts: { checkpoint?: { proposal: object; ref: string }; validation?: { path: unknown[] }[] }[] = []
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id: sourceId, name: "示例", engine: "sqlite" }),
        describe: async () => fixtureSchema({ tables: [{ name: "example", columns: [{ name: "id", type: "INTEGER" }] }], warnings: [] }),
        isScopeCurrent: () => current,
        prepareRead: async query => {
            if (failPreflight) throw new ServiceError("invalid_input", "不可用", "sql_invalid")
            return fixturePrepareRead(query)
        },
    }, () => ({
        async request(context, { tools }) {
            offered.push(Object.keys(tools))
            prompts.push(context as typeof prompts[number])
            const item = steps.shift()
            assert.ok(item, "unexpected decision")
            if (item === "cancel") controller.abort()
            if (item === "stale") current = false
            if (item instanceof Error) throw item
            return item
        },
    }), { limits: { ...defaultAssistantLimits, modelRequests: requests } })
    const run = async () => {
        let feedback: AssistantResponse["feedback"]
        const input = assistantInput({ instruction: "明细和分组", datasourceIds: [sourceId] })
        const blocks = await assistant.turn(input, { ...turnOptions, signal: controller.signal,
            record: event => events.push(event), onFeedback(value) { feedback = value } })
        const result = assistantResponseSchema.parse({ blocks, feedback, requestId: input.requestId, traceId: randomUUID() })
        return { blocks, draft: blocks.find(b => b.kind === "draft"), report: result.feedback?.taskProgress }
    }
    return { run, prompts, offered, events }
}

const incorrectBinding = { components: [{ ...component, controls: [{ field: "never_public", operator: "eq" }] }] }
const incorrect = propose({}, incorrectBinding)
const splitPlan = toolCall("update_task_progress", { items: [
    { id: "a", requirement: "明细", status: "in_progress" }, todo,
] })
const splitDraft = propose({ taskProgress: progress })

function assertWithheld(trial: ReturnType<typeof fixture>) {
    assert.deepEqual(trial.offered.at(-1), [])
    const prompt = trial.prompts.at(-1)
    assert.partialDeepStrictEqual(prompt, { withheld: { allOrNothing: true } })
    assert.doesNotMatch(JSON.stringify(prompt), /never_public|SELECT|example|"candidate"|"document"|"results"|"checkpoint"/)
}

test("a checked draft may be held for explicit pending work, with no implicit review or execution", async () => {
    for (const allOrNothing of [true, false]) {
        const run = fixture([read, propose({ ...(allOrNothing && { allOrNothing }), taskProgress: progress }), withheld])
        const result = await run.run()
        assert.equal(!!result.draft, !allOrNothing)
        assert.ok(run.offered.every(tools => !tools.includes("review_delivery")))
        if (allOrNothing) assertWithheld(run)
        else assert.deepEqual(result.report, progress)
    }
})

test("old declarations on metadata cannot commit a partial batch or establish an execution goal", async () => {
    const bad = toolCall("list_datasets", { delivery: { goal: "answer", requirements: [{ requirement: "private-text" }] } })
    const trial = fixture([{ kind: "metadata", calls: [read, bad] }, read, propose()])
    assert.ok((await trial.run()).draft)
    assert.partialDeepStrictEqual(trial.prompts[1], { results: [], validation: [{ path: ["delivery"] }] })
    assert.doesNotMatch(JSON.stringify(trial.prompts), /private-text/)
})

test("a standalone query and a SQL-created table use distinct actual destinations", async () => {
    for (const destination of ["query", "create"]) {
        const trial = fixture([read,destination==="create"?propose(): toolCall("propose_sql", { sourceId, sql: base.sql, destination })])
        const result = await trial.run()
        assert.equal(result.blocks[0]?.kind, destination === "query" ? "sql" : "draft")
        assert.equal(result.report, undefined)
        assert.equal(trial.prompts.length, 2)
    }
})

test("a held checkpoint rechecks cancellation and current scope before any fallback", async () => {
    for (const mode of ["cancel", "stale"]) {
        await assert.rejects(fixture([read, propose({ continue: true, allOrNothing: true }), mode]).run(),
            { reason: mode === "stale" ? "ai_source_scope_changed" : "ai_cancelled" })
    }
})

test("B23 a repeated failed binding allows direct correction and an optional task breakdown", async () => {
    const direct = fixture([read, incorrect, incorrect, incorrect, propose()])
    assert.deepEqual((await direct.run()).draft?.document.components.map(c => c.id), ["list"])
    assertRecoveryTools(direct.offered.at(-1)!, "update_task_progress")
    assert.equal(direct.prompts.length, 5)
    const trial = fixture([read, incorrect, incorrect, incorrect, splitPlan, splitDraft])
    const { draft, report } = await trial.run()
    assert.ok(draft)
    assert.deepEqual(report, progress)
    assertRecoveryTools(trial.offered.at(-2)!, "update_task_progress")
    assertRecoveryTools(trial.offered.at(-1)!, "propose_workspace")
    assert.partialDeepStrictEqual(trial.prompts.at(-2), { recovery: { tool: "propose_workspace", cause: "same_failure" }, validation: [{ code: "control_field" }] })
    assert.partialDeepStrictEqual(trial.prompts.at(-1), { recovery: { tool: "propose_workspace" }, taskProgress: splitPlan.args })
    assert.doesNotMatch(JSON.stringify(trial.prompts.slice(-2)), /never_public|SELECT id FROM example/)
    assert.ok(trial.offered.at(-2)?.includes("repair_proposal"))
    assert.partialDeepStrictEqual(trial.prompts.at(-2), { revision: 3, editable: [["candidate", "components", 0, "controls", 0, "field"]] })
})

const patchField = (revision: number, value: string) => toolCall("repair_proposal", { revision, edits: [
    { op: "set", path: ["candidate", "components", 0, "controls", 0, "field"], value },
] })

test("local corrections to a stalled proposal keep only repair paths across revisions and replanning", async () => {
    for (const changes of [
        [patchField(3, "id")],
        [patchField(3, "other_private"), patchField(4, "id")],
        [patchField(3, "other_private"), propose()],
    ]) {
        const trial = fixture([read, incorrect, incorrect, incorrect, ...changes])
        const { draft } = await trial.run()
        assert.ok(draft)
        if (changes.at(-1)?.tool === "repair_proposal") {
            assert.partialDeepStrictEqual(draft.document.components[0], { controls: [{ field: "id", operator: "eq" }] })
        }
        assert.equal(trial.prompts.length, 4 + changes.length)
        assert.doesNotMatch(JSON.stringify(trial.prompts.slice(4)), /never_public|other_private|SELECT id FROM example/)
    }
})

test("a stalled auxiliary preflight does not displace an editable workspace proposal", async () => {
    const bad = toolCall("validate_query", { sourceId, sql: "SELECT COUNT(*) FROM example" })
    const trial = fixture([read, incorrect, bad, bad, bad, patchField(1, "id")])
    const { draft } = await trial.run()
    assert.ok(draft)
    assert.partialDeepStrictEqual(draft.document.components[0], { controls: [{ field: "id", operator: "eq" }] })
    assert.partialDeepStrictEqual(trial.prompts.at(-1), { revision: 1, recovery: { tool: "validate_query" } })
    const mutation = toolCall("propose_sql", { sourceId, sql: "DELETE FROM example WHERE id = 1", destination: "mutation" })
    const denied = fixture([read, incorrect, bad, bad, bad, mutation, explain])
    const { blocks } = await denied.run()
    assert.partialDeepStrictEqual(blocks[0], { kind: "text" })
    assert.ok(denied.prompts.at(-1)?.validation?.length)
    assert.ok(!denied.events.some(e => e.kind === "tool" && e.tool === "propose_sql"))
})

test("changing presentation alone cannot prevent recovery, and an inseparable request may end with an explanation", async () => {
    const attempts = ["一", "二", "三"].map(title => propose({}, {
        components: [{ ...component, title, controls: [{ field: "absent", operator: "eq" }] }],
    }))
    const trial = fixture([read, ...attempts, explain])
    const { draft, blocks } = await trial.run()
    assert.equal(draft, undefined)
    assertRecoveryTools(trial.offered.at(-1)!, "update_task_progress")
    assert.ok(blocks[0]?.kind === "text" && blocks[0].blocked && blocks[0].text.includes("分组"))
})

test("a changed query or control binding still gets a correction, even with the same public diagnosis", async () => {
    for (const variant of [
        { queries: [{ ...base, sql: "SELECT id FROM example WHERE id > 1" }] },
        { components: [{ ...component, controls: [{ field: "other_private", operator: "eq" }] }] },
        { components: [{ ...component, controls: [{ field: "never_public", operator: "range" }] }] },
    ]) {
        const changed = propose({}, { ...incorrectBinding, ...variant })
        const trial = fixture([read, incorrect, incorrect, changed, propose()])
        assert.ok((await trial.run()).draft)
        assert.ok(trial.offered.at(-1)?.includes("repair_proposal"))
        assert.doesNotMatch(JSON.stringify(trial.prompts), /never_public|other_private/)
    }
})

test("the final available request can submit a checked subset directly without exceeding a limit", async () => {
    const trial = fixture([read, incorrect, incorrect, incorrect, splitDraft], 5)
    assert.ok((await trial.run()).draft)
    assertRecoveryTools(trial.offered.at(-1)!, "propose_workspace")
    assert.partialDeepStrictEqual(trial.prompts.at(-1), { recovery: { tool: "propose_workspace", nearLimit: true } })
    const limited = fixture([read, incorrect, incorrect, incorrect], 4)
    assert.equal((await limited.run()).draft, undefined)
    assert.equal(limited.prompts.length, 4)
})

test("a split may obtain missing structural evidence without reopening the turn or changing the delivery", async () => {
    for (const lookup of [read, { kind: "metadata", calls: [read, toolCall("list_workspace_capabilities", { contract: "query" })] }]) {
        const trial = fixture([incorrect, incorrect, incorrect, splitPlan, lookup, splitDraft])
        const { draft, report } = await trial.run()
        assert.ok(draft)
        assert.deepEqual(report, progress)
        assertRecoveryTools(trial.offered[4]!, "propose_workspace")
        assert.ok(trial.events.some(e => e.kind === "tool" && e.tool === "describe_dataset" && e.code === "ok"))
        assert.equal(trial.events.filter(e => e.kind === "decision" && e.reason === "retry" && e.tool === "propose_workspace").length, 1)
    }
})

test("a missing table may be verified in recovery before retrying the same query and component", async () => {
    const initial = propose()
    const trial = fixture([initial, initial, initial, splitPlan, read, splitDraft])
    const { draft, report } = await trial.run()
    assert.deepEqual(report, progress)
    assert.equal(draft?.document.queries[0]?.sql, base.sql)
    assert.equal(trial.events.filter(e => e.kind === "tool" && e.tool === "describe_dataset").length, 1)
    assert.equal(trial.events.filter(e => e.kind === "decision" && e.reason === "retry" && e.tool === "propose_workspace").length, 1)
})

test("unrelated titles cannot restart a failed query reference correction", async () => {
    {
        const attempts = ["一", "二", "三"].map(title => propose({}, {
            title,
            components: [{ ...component, title, queryId: "missing" }],
        }))
        const trial = fixture([read, ...attempts, splitPlan, splitDraft])
        const { draft, report } = await trial.run()
        assert.partialDeepStrictEqual(trial.prompts[4], { recovery: { tool: "propose_workspace", cause: "same_failure" } })
        assert.equal(trial.events.filter(e => e.kind === "decision" && e.reason === "retry" && e.tool === "propose_workspace").length, 1)
        assert.ok(draft)
        assert.deepEqual(report, progress)
    }
})

test("distinct proposals with identical public shape diagnostics can still be corrected", async () => {
    const attempts = ["first", "second", "third"].map(id => propose({}, { components: [{ ...component, queryId: id }] }))
    const trial = fixture([read, ...attempts, propose()])
    const { draft } = await trial.run()
    assert.ok(draft)
    assert.ok(trial.prompts.slice(2).every(prompt => prompt.validation?.length))
    assert.ok(trial.events.every(e => e.kind !== "decision" || e.reason !== "retry" || e.tool !== "propose_workspace"))
})

test("independent corrections in the same split share the original budget and reject cycles", async () => {
    const first = propose({ taskProgress: progress }, { title: "" })
    const second = propose({ taskProgress: progress }, { queries: [{ ...base, sql: "SELECT unknown FROM example" }] })
    const steps = [read, incorrect, incorrect, incorrect, splitPlan, first, second]
    const corrected = fixture([...steps, splitDraft])
    assert.deepEqual((await corrected.run()).report, progress)
    assert.notDeepEqual(corrected.prompts[6]?.validation, corrected.prompts[7]?.validation)
    const limited = fixture([...steps], steps.length)
    assert.equal((await limited.run()).draft, undefined)
    assert.equal(limited.prompts.length, steps.length)
    const looping = fixture([...steps, first, second, explain])
    assert.ok((await looping.run()).blocks.some(block => block.kind === "text" && block.blocked === "no_progress"))
    assert.partialDeepStrictEqual(looping.prompts.at(-1), { purpose: "explain_failure" })
    assert.equal(looping.events.filter(e => e.kind === "decision" && e.reason === "retry" && e.tool === "propose_workspace").length, 1)
})

test("an atomic interruption never publishes an earlier checkpoint as the full proposal", async () => {
    const trial = fixture([read, propose({ continue: true, allOrNothing: true }), incorrect, explain, withheld])
    const result = await trial.run()
    assert.equal(result.draft, undefined)
    assert.ok(!JSON.stringify(result).includes("never_public"))
})

test("A18 a workspace can return to authorized planning after repeated failure", async () => {
    const first = [read, incorrect, incorrect, incorrect]
    const trial = fixture([...first, propose()])
    const result = await trial.run()
    assert.ok(result.draft)
    assert.ok(!trial.offered[4]?.includes("replan"))
    assert.ok(trial.offered[4]?.includes("validate_query") && trial.offered[4]?.includes("propose_workspace"))
    assert.partialDeepStrictEqual(trial.prompts[4], { validation: [{ code: "control_field" }] })
    assert.doesNotMatch(JSON.stringify(trial.prompts[4]), /never_public/)
    const items = [
        { id: "t1", requirement: "明细", status: "in_progress" }, { id: "t2", requirement: "字段", status: "in_progress" },
    ]
    const breakdown = toolCall("update_task_progress", { items })
    const afterPlan = fixture([read, incorrect, incorrect, incorrect, breakdown, propose({ taskProgress: { items: [] } })])
    const resumed = await afterPlan.run()
    assert.ok(resumed.draft)
    assert.ok(afterPlan.offered[5]?.includes("propose_workspace"))
    assert.partialDeepStrictEqual(afterPlan.prompts[5], { taskProgress: breakdown.args })
    assert.equal(resumed.report?.items.length ?? 0, 0)
    const sql = fixture([read, invalid, invalid, invalid, propose()])
    assert.ok((await sql.run()).draft)
    assert.ok(sql.offered[4]?.includes("propose_workspace"))
    assert.match(JSON.stringify(sql.prompts[4]), /validation/)
    const duplicate = fixture([...first, incorrect, explain])
    assert.equal((await duplicate.run()).draft, undefined)
    assert.equal(duplicate.prompts.length, 6)
    for (const mode of ["cancel", "stale"]) {
        const cancelled = fixture([...first, mode])
        await assert.rejects(cancelled.run(), { reason: mode === "stale" ? "ai_source_scope_changed" : "ai_cancelled" })
    }
})

test("B20/B24 unrelated help and replanning cannot reset repeated failures of an unchanged binding", async () => {
    const help = toolCall("list_workspace_capabilities", { contract: "component.count" })
    const trial = fixture([read, incorrect, help, incorrect, incorrect, incorrect, explain])
    const result = await trial.run()
    assert.equal(result.draft, undefined)
    assert.equal(trial.events.filter(e => e.kind === "tool" && e.tool === "propose_workspace").length, 1)
    assert.equal(trial.events.filter(e => e.kind === "decision" && e.detail === "same_failure" && e.cached).length, 3)
    assert.equal(trial.events.filter(e => e.kind === "decision" && e.reason === "retry" && e.tool === "propose_workspace").length, 1)
    assert.partialDeepStrictEqual(trial.prompts.at(-1), { purpose: "explain_failure", stopped: "no_progress" })
})

test("recovery cannot switch deliverables, replay failed evidence or outlive cancellation or changed scope", async () => {
    const revised = await fixture([read, incorrect, incorrect, incorrect, splitPlan, splitDraft]).run()
    assert.ok(revised.draft)
    assert.deepEqual(revised.report, progress)
    for (const next of [incorrect, read]) {
        const trial = fixture([read, incorrect, incorrect, incorrect, splitPlan, next, ...(next === read ? [incorrect] : []), explain])
        const { draft, blocks } = await trial.run()
        assert.equal(draft, undefined)
        assert.ok(blocks.some(block => block.kind === "text" && block.blocked === "no_progress"))
        assert.partialDeepStrictEqual(trial.prompts.at(-1), { purpose: "explain_failure" })
        assert.equal(trial.prompts.length, next === read ? 8 : 7)
        assert.equal(trial.events.filter(e => e.kind === "decision" && e.reason === "retry" && e.tool === "propose_workspace").length, 1)
    }
    for (const mode of ["stale", "cancel"]) {
        const trial = fixture([read, incorrect, incorrect, incorrect, splitPlan, mode])
        await assert.rejects(trial.run(), { reason: mode === "stale" ? "ai_source_scope_changed" : "ai_cancelled" })
    }
})

test("C23 a warning neither forces a progress update nor fixes requirement order", async () => {
    const alternate = { items: [todo, { id: "a", requirement: "明细", status: "pending" }] }
    const steps = [read, incorrect, incorrect, incorrect, splitPlan]
    const trial = fixture([...steps, propose({ taskProgress: alternate })])
    const result = await trial.run()
    assert.ok(result.draft)
    assert.deepEqual(result.report, alternate)
    const omitted = await fixture([...steps, propose()]).run()
    assert.ok(omitted.draft)
    assert.partialDeepStrictEqual(omitted.report, splitPlan.args)
})

test("a revised subset still needs authorized fields and an accurate task report", async () => {
    const forbidden = propose({ taskProgress: progress }, { queries: [{ ...base, sql: "SELECT secret FROM example" }] })
    assert.equal((await fixture([read, incorrect, incorrect, incorrect, splitPlan, forbidden, forbidden, forbidden, explain]).run()).draft, undefined)
    const incomplete = propose({ taskProgress: { items: [done] } })
    const trial = fixture([read, incorrect, incorrect, incorrect, splitPlan, incomplete, splitDraft])
    assert.deepEqual((await trial.run()).report, progress)
    assert.ok(trial.prompts.at(-1)?.validation?.length)
})

test("alternating two previously rejected proposals also switches to a bounded recovery", async () => {
    const trial = fixture([read, incorrect, invalid, incorrect, invalid, splitPlan, splitDraft])
    assert.deepEqual((await trial.run()).report, progress)
    assertRecoveryTools(trial.offered.at(-2)!, "update_task_progress")
    assertRecoveryTools(trial.offered.at(-1)!, "propose_workspace")
})

test("a rejected breakdown leaves the final request available to submit and report a usable draft", async () => {
    const trial = fixture([read, incorrect, incorrect, incorrect, toolCall("update_task_progress", { items: [] }), splitDraft], 6)
    assert.deepEqual((await trial.run()).report, progress)
    assertRecoveryTools(trial.offered.at(-2)!, "update_task_progress")
    assertRecoveryTools(trial.offered.at(-1)!, "propose_workspace")
})

test("a private or invalid report cannot certify an unresolved task on a recovered draft", async () => {
    const bad = { items: [done] }
    const trial = fixture([read, incorrect, incorrect, incorrect, splitPlan,
        propose({ taskProgress: bad }), splitDraft])
    const result = await trial.run()
    assert.ok(result.draft)
    assert.deepEqual(result.report, progress)
    assert.doesNotMatch(JSON.stringify(result.report), /completed|componentIds|evidence/)
})

test("a simple proposal does not require a checklist, planning or a summary call", async () => {
    const { run, prompts } = fixture([read, propose()])
    const { draft, report } = await run()
    assert.equal(draft?.document.title, candidate.title)
    assert.equal(report, undefined)
    assert.equal(prompts.length, 2)
})

test("partial delivery retains a verified draft, explanation and question with no global blocker", async () => {
    const question = { kind: "question", text: "按什么分组？" }
    const { run } = fixture([read, propose({ taskProgress: progress, followUp: true }),
        { ...explain, blocks: [...explain.blocks, question] }])
    const { blocks, report } = await run()
    assert.deepEqual(blocks.map(b => b.kind), ["draft", "text", "question"])
    assert.deepEqual(report, { ...progress, interrupted: true })
})

test("temporary versions stay in this turn, and an invalid follow-up never displaces the latest verified draft", async () => {
    const early = toolCall("update_task_progress", { items: [{ ...todo, status: "pending" }] })
    const second = propose({ continue: true, taskProgress: progress }, { title: "修订版" })
    const { run, prompts } = fixture([early, read, staged, second, invalid, explain])
    const { blocks, draft, report } = await run()
    assert.deepEqual(blocks.map(b => b.kind), ["draft", "text"])
    assert.equal(draft?.document.title, "修订版")
    assert.partialDeepStrictEqual(prompts[3]?.checkpoint,{mode:"create",queryIds:[base.id]})
    assert.ok(prompts.at(-1)?.validation?.length)
    assert.deepEqual(report, { ...progress, interrupted: true })
})

test("a valid final proposal supersedes its checkpoint while obsolete completion claims preserve it", async () => {
    const wrong = { items: [{ ...done, componentIds: ["missing"] }] }
    const final = { items: [{ ...todo, status: "skipped" }] }
    const bad = fixture([read, staged, propose({ taskProgress: wrong }, { title: "不得替换" })], 3)
    const replaced = await bad.run()
    assert.equal(replaced.draft?.document.title, candidate.title)
    assert.ok(replaced.report?.interrupted)
    assert.doesNotMatch(JSON.stringify(replaced.report), /missing|completed|componentIds/)
    assert.equal(bad.prompts.length, 3)
    const { report, draft } = await fixture([read, staged, propose({ taskProgress: final }, { title: "最新版" })]).run()
    assert.deepEqual(report, final)
    assert.equal(draft?.document.title, "最新版")
})

test("recovery on budget or provider failure rechecks authorization, cancellation and scope changes stop delivery", async () => {
    for (const result of [undefined, aiFailure("ai_provider_unavailable")]) {
        const { run } = fixture([read, staged, result], result ? 3 : 2)
        const { draft, report } = await run()
        assert.equal(draft?.document.title, candidate.title)
        assert.deepEqual(report, { ...progress, interrupted: true })
    }
    for (const mode of ["stale", "cancel"]) {
        await assert.rejects(fixture([read, staged, mode]).run(), { reason: mode === "stale" ? "ai_source_scope_changed" : "ai_cancelled" })
    }
})

test("a retired completion claim cannot be attached to an otherwise valid final submission", async () => {
    const taskProgress = { items: [{ ...done, componentIds: ["missing"] }] }
    const { run } = fixture([read, propose({ taskProgress })], 2)
    const { report, draft } = await run()
    assert.doesNotMatch(JSON.stringify(report ?? {}), /completed|componentIds|missing/)
    assert.equal(draft, undefined)
})

test("an independent SQL proposal cannot replace an already checked workspace checkpoint", async () => {
    const sql = toolCall("propose_sql", { sourceId, sql: base.sql, destination: "query" })
    const trial = fixture([read, staged, sql, explain])
    const { blocks, draft } = await trial.run()
    assert.equal(draft?.document.title, candidate.title)
    assert.ok(!blocks.some(block => block.kind === "sql"))
    assert.ok(!trial.offered[2]?.includes("propose_sql"))
    assert.ok(!trial.events.some(event => event.kind === "tool" && event.tool === "propose_sql"))
    assert.ok(trial.prompts.at(-1)?.validation?.length)
})

test("a checkpoint restricts a failed SQL preflight repair to the workspace destination", async () => {
    const trial = fixture([read, staged, toolCall("validate_query", { sourceId, sql: "SELECT absent FROM example" }), explain])
    const { draft } = await trial.run()
    assert.ok(draft)
    assert.ok(!trial.offered[3]?.includes("propose_sql"))
})

test("B04 repeated help after observing a table still permits another contract and a proposal", async () => {
    const help = toolCall("list_workspace_capabilities", { category: "component" })
    const detail = toolCall(help.tool, { contract: "component.table" })
    const trial = fixture([read, help, help, detail, propose({ taskProgress: progress })])
    const { draft } = await trial.run()
    assert.ok(draft)
    assert.ok(trial.offered[3]?.includes(help.tool))
    assert.ok(trial.offered[3]?.includes("propose_workspace"))
    assert.equal(trial.events.filter(e => e.kind === "tool" && e.tool === help.tool).length, 2)
    assert.partialDeepStrictEqual(trial.prompts[4], { results: [{ tool: read.tool }, { tool: help.tool },
        { tool: help.tool, data: { contract: "component.table" } }] })
})

test("independent rejected SQL preparations are returned together and never create a draft", async () => {
    const batch = propose({}, { queries: [base, { ...base, id: "q2" }],
        components: [component, { ...component, id: "other", queryId: "q2" }] })
    const { run, prompts } = fixture([read, batch, explain], 3, true)
    const { draft } = await run()
    assert.equal(draft, undefined)
    assert.deepEqual(prompts[2]?.validation?.map(i => i.path), [["candidate", "queries", 0, "sql"], ["candidate", "queries", 1, "sql"]])
})

test("unverified task references, duplicate ids and model-owned flags are rejected", async () => {
    for (const raw of [{ items: [todo, todo] }, { items: [done] }, { items: [{ ...todo, suggestion: "" }] },
        { ...progress, interrupted: true }, { ...progress, privateContext: true }]) {
        assert.equal(taskReportSchema.safeParse(raw).success, false)
    }
    const { run } = fixture([{ ...explain, taskProgress: { items: [done] } }, { ...explain, taskProgress: progress }])
    const { draft, report } = await run()
    assert.equal(draft, undefined)
    assert.deepEqual(report, { items: [todo] })
})