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
import { assistantInput, fixturePrepareRead, fixtureSchema, toolCall, turnOptions } from "../fixtures/assistant-input.js"
import { assertRecoveryTools } from "../fixtures/repeated-repair-assistant.js"

const sourceId = randomUUID()
const read = toolCall("describe_dataset", { sourceId, tableName: "example" })
const done = { id: "a", requirement: "明细", status: "completed", componentIds: ["list"] }
const todo = { id: "b", requirement: "分组", status: "needs_input", reason: "分组规则未知", suggestion: "请指定分组字段" }
const progress = { items: [done, todo] }
const component = { type: "table", queryId: "q", id: "list", title: "明细" }
const base = { id: "q", datasourceId: sourceId, sql: "SELECT id FROM example" }
const candidate = { version: 2, title: "核对", queries: [base], components: [component] }
function propose(extra: object = {}, changes: object = {}) {
    return toolCall("propose_workspace", { mode: "create", candidate: { ...candidate, ...changes }, ...extra })
}
const targets = [{ taskId: "t1", kind: "component", componentId: "list" },
    { taskId: "t2", kind: "column", componentId: "list", field: "id" }]
const staged = propose({ checkpoint: true, taskProgress: progress })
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

const goal = { review: true, goal: "create", requirements: [{ requirement: "明细" }, { requirement: "字段" }] }
const declared = toolCall("describe_dataset", { ...read.args, delivery: goal })
const independent = toolCall("propose_sql", { sourceId, sql: base.sql, destination: "query" })
const checked = toolCall("review_delivery", { decision: "deliver", items: [
    { taskId: "t1", status: "completed", refs: ["f1"] }, { taskId: "t2", status: "completed", refs: ["f3"] },
] })

test("C35–36 concrete bindings need no second opinion, incomplete proofs stay pending", async () => {
    const declaration = toolCall("describe_dataset", { ...read.args, delivery: { goal: "create", requirements: goal.requirements } })
    for (const bound of [targets, targets.slice(0, 1)]) {
        const trial = fixture([declaration, propose({ targets: bound })])
        const { draft, report } = await trial.run()
        assert.ok(draft)
        assert.equal(trial.offered.length, 2)
        assert.ok(!trial.offered.some(tools => tools.includes("review_delivery")))
        assert.equal(report?.items[0]?.evidence?.[0]?.componentId, "list")
        if (bound.length === 2) {
            assert.equal(report?.items[1]?.evidence?.[0]?.field, "id")
            assert.deepEqual(report?.items.map(i => i.status), ["completed", "completed"])
        } else {
            assert.equal(report?.items[1]?.status, "in_progress")
            assert.equal(report?.interrupted, true)
        }
    }
})

test("B14 a single control target must be present even without a progress report", async () => {
    const declaration = toolCall("describe_dataset", { ...read.args, delivery: { goal: "create", requirements: [{ id: "x", requirement: "筛选" }] } })
    const selected = { targets: [{ taskId: "x", kind: "control", field: "id", componentId: "list", operator: "eq", scope: "component" }] }
    const valid = propose(selected, { components: [{ ...component, controls: [{ field: "id", operator: "eq" }] }] })
    for (const first of [true, false]) {
        const trial = fixture([declaration, ...first ? [propose(selected)] : [], valid])
        const { draft } = await trial.run()
        assert.ok(draft)
        assert.equal(trial.prompts.length, first ? 3 : 2)
        if (first) assert.partialDeepStrictEqual(trial.prompts.at(-1), { validation: [{ code: "review_incomplete" }] })
    }
})

test("target repair identifies the static property and array position, never the submitted role", async () => {
    const invalid = propose({ targets: [targets[0], { ...targets[1], role: "do-not-record" }] })
    const trial = fixture([declared, invalid, propose({ targets }), checked])
    assert.ok((await trial.run()).draft)
    const correction = trial.events.find(e => e.kind === "decision" && e.reason === "correction")
    assert.partialDeepStrictEqual(correction, { stage: "contract", issue: "invalid_value", targetIndex: 1, targetProperty: "role" })
    assert.doesNotMatch(JSON.stringify(trial.events), /do-not-record/)
})

test("a declared workspace cannot terminate with a standalone SQL proposal and the review cites actual outputs", async () => {
    const trial = fixture([declared, independent, propose({ targets }), checked])
    const { draft, report } = await trial.run()
    assert.ok(draft)
    assert.ok(trial.offered[1]!.includes("propose_sql"), "SQL list creation stays available, standalone SQL cannot complete a workspace")
    assert.deepEqual(trial.offered[3], ["review_delivery"])
    assert.equal(report?.items[1]?.evidence?.[0]?.field, "id")
    assert.equal(report?.items[1]?.evidence?.[0]?.kind, "column")
})

test("C12 rejected metadata never commits a declaration or a partial read", async () => {
    const batch = { kind: "metadata", calls: [
        toolCall("describe_dataset", { ...read.args, delivery: { goal: "answer", requirements: [{ requirement: "先了解" }] } }),
        toolCall("describe_dataset", { ...read.args, unknown: true }),
    ] }
    const trial = fixture([batch, declared, propose({ targets }), checked])
    const { draft } = await trial.run()
    assert.ok(draft)
    assert.ok(trial.prompts[1]?.validation?.length)
    assert.ok(!Object.hasOwn(trial.prompts[1]!, "delivery"))
    assert.equal(trial.events.filter(e => e.kind === "decision" && e.reason === "destination" && e.goal === "answer").length, 0)
})

test("C15 a SQL-created list is a draft, never proof of two requirements on its own", async () => {
    const list = toolCall("propose_sql", { ...independent.args, destination: "create" })
    const trial = fixture([declared, list, checked, checked])
    const { draft, report } = await trial.run()
    assert.equal(draft?.document.components[0]?.type, "table")
    assert.ok(report?.items.some(item => item.status !== "completed"))
    const atomic = fixture([toolCall("describe_dataset", { ...read.args, delivery: { ...goal, allOrNothing: true } }), list, checked, checked, withheld])
    assert.ok(!(await atomic.run()).draft)
})

test("a component alone cannot substantiate a requested column, and no fabricated proof survives", async () => {
    const wrong = toolCall("review_delivery", { decision: "deliver", items: [
        { taskId: "t1", status: "completed", refs: ["f1"] }, { taskId: "t2", status: "completed", refs: ["f1"] },
    ] })
    const trial = fixture([declared, propose({ targets }), wrong, wrong])
    const { draft, report } = await trial.run()
    assert.ok(draft && report?.interrupted)
    assert.deepEqual(report.items.map(i => i.status), ["completed", "in_progress"])
    assert.partialDeepStrictEqual(trial.prompts.at(-1), { expected: [{ taskId: "t2" }],
        correction: [{ taskId: "t2", issue: "review_kind_mismatch" }] })
})

test("review can request another cumulative proposal and a later failure retains the last checked draft", async () => {
    const revise = toolCall("review_delivery", { decision: "revise", items: [
        { taskId: "t1", status: "completed", refs: ["f1"] }, { taskId: "t2", status: "blocked", reason: "未配置", suggestion: "补充配置" },
    ] })
    const trial = fixture([declared, propose({ targets }), revise, propose({}, { title: "修订" }), checked])
    const { draft, report } = await trial.run()
    assert.equal(draft?.document.title, "修订")
    assert.ok(trial.prompts[3]?.checkpoint)
    assert.equal(report?.items[1]?.status, "completed")
    const failure = await fixture([declared, propose({ targets }), revise, aiFailure("ai_timeout")]).run()
    assert.equal(failure.draft?.document.title, "核对")
    assert.equal(failure.report?.items[1]?.status, "blocked")
    assert.equal(failure.report?.interrupted, true)
    const limited = fixture([declared, propose({ targets }), revise], 4)
    const retained = await limited.run()
    assert.equal(limited.prompts.length, 3)
    assert.equal(retained.draft?.document.title, "核对")
    assert.deepEqual(retained.report?.items.map(item => item.status), ["completed", "blocked"])
    assert.equal(retained.report?.interrupted, true)
    const lookup = fixture([declared, propose({ targets }), revise, read], 5)
    const afterLookup = await lookup.run()
    assert.equal(lookup.prompts.length, 4)
    assert.equal(afterLookup.draft?.document.title, "核对")
    assert.deepEqual(afterLookup.report?.items.map(item => item.status), ["completed", "blocked"])
    assert.equal(afterLookup.report?.interrupted, true)
})

test("simple declared standalone reads keep the SQL delivery path", async () => {
    const trial = fixture([toolCall("describe_dataset", {
        ...read.args, delivery: { goal: "query", requirements: [{ requirement: "查询" }] },
    }), independent])
    const { blocks } = await trial.run()
    assert.equal(blocks[0]?.kind, "sql")
    assert.ok(trial.offered[1]!.includes("propose_workspace"), "an explicit revised goal can still use a workspace")
})

for (const failTwice of [false, true]) test("one bad proof out of ten is isolated, second failure=" + failTwice, async () => {
    const requirements = Array.from({ length: 10 }, (_, i) => "面板" + i)
    const delivery = { goal: "create", review: true, requirements: requirements.map(requirement => ({ requirement })) }
    const components = requirements.map((title, i) => ({ ...component, title, id: "c" + i }))
    const binding = components.map(({ id }, i) => ({ taskId: "t" + (i + 1), kind: "component", componentId: id }))
    const items = binding.map(({ taskId }, i) => ({ taskId, status: "completed", refs: ["f" + (3 * i + 1)] }))
    const review = (items: unknown[]) => toolCall("review_delivery", { decision: "deliver", items })
    const wrong = { ...items[6], refs: ["f1"] }
    const trial = fixture([toolCall("describe_dataset", { ...read.args, delivery }),
        propose({ targets: binding }, { components }), review(items.map((v, i) => i === 6 ? wrong : v).reverse()),
        review([failTwice ? wrong : items[6]])])
    const { draft, report } = await trial.run()
    assert.equal(draft?.document.components.length, 10)
    assert.equal(report?.items.filter(i => i.status === "completed").length, failTwice ? 9 : 10)
    assert.equal(!!report?.interrupted, failTwice)
    assert.equal(trial.prompts.length, 4)
    const retry = trial.prompts[3] as { expected: { taskId: string }[]; facts: { componentId: string }[] }
    assert.deepEqual(retry.expected.map(t => t.taskId), ["t7"])
    assert.deepEqual(retry.facts.map(f => f.componentId), ["c6"])
    assert.ok(!("delivery" in retry) && !("proposed" in retry))
})

test("checkpoint, follow-up and final review respect the draft revision and the all-or-nothing declaration", async () => {
    const incomplete = toolCall("review_delivery", { decision: "deliver", items: [
        { taskId: "t1", status: "completed", refs: ["f1"] },
        { taskId: "t2", status: "needs_input", reason: "缺少条件", suggestion: "请指定约束" },
    ] })
    const strict = toolCall("describe_dataset", { ...read.args, delivery: { ...goal, allOrNothing: true } })
    const atomic = fixture([strict, propose({ targets }), incomplete, withheld])
    const refused = await atomic.run()
    assertWithheld(atomic)
    assert.partialDeepStrictEqual(refused.blocks, [{ kind: "text", modelText: true, text: withheld.blocks[0]!.text }])
    assert.equal(refused.draft, undefined)
    assert.equal(refused.report?.items[1]?.suggestion, "请指定约束")
    assert.ok(refused.report?.items.every(i => !i.componentIds && !i.evidence && i.status !== "completed"))
    for (const checkpoint of [false, true]) {
        const trial = fixture([declared, propose({ targets, ...checkpoint ? { checkpoint } : { followUp: true } }),
            ...checkpoint ? [explain, checked] : [checked, explain]])
        const result = await trial.run()
        assert.ok(result.draft && result.report?.items.every(i => i.status === "completed"))
        assert.equal(trial.offered.filter(tools => tools.includes("review_delivery")).length, 1)
    }
})

test("a review cannot outlive its permission or cancellation, even during local correction", async () => {
    const wrong = toolCall("review_delivery", { decision: "deliver", items: [{ taskId: "t1", status: "completed", refs: ["f1"] }] })
    for (const mode of ["stale", "cancel"]) {
        await assert.rejects(fixture([declared, propose({ targets }), wrong, mode]).run(),
            { reason: mode === "stale" ? "ai_source_scope_changed" : "ai_cancelled" })
    }
})

test("a rejected standalone goal cannot silently switch to a draft and replan can correct an earlier interpretation", async () => {
    const other = toolCall("describe_dataset", { ...read.args, delivery: { goal: "answer", requirements: [{ requirement: "查询" }] } })
    const trial = fixture([other, propose(), toolCall("replan", {}), propose({ delivery: goal, targets }), checked])
    const { draft, report } = await trial.run()
    assert.ok(trial.prompts[2]?.validation?.length)
    assert.ok(trial.offered[1]?.includes("propose_workspace") && trial.offered[2]?.includes("replan"))
    const direct = await fixture([other, propose({ delivery: goal, targets }), checked]).run()
    assert.deepEqual(direct.draft?.document, draft?.document)
    assert.ok(draft)
    assert.equal(report?.items[1]?.status, "completed")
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
    assert.partialDeepStrictEqual(trial.prompts.at(-2), { recovery: { phase: "plan" }, validation: [{ code: "control_field" }] })
    assert.partialDeepStrictEqual(trial.prompts.at(-1), { recovery: { phase: "deliver" }, taskProgress: splitPlan.args })
    assert.doesNotMatch(JSON.stringify(trial.prompts.slice(-2)), /never_public|editable|revision":|repair_proposal/)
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
    assert.partialDeepStrictEqual(trial.prompts.at(-1), { recovery: { phase: "deliver" } })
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
        assert.equal(trial.events.filter(e => e.kind === "decision" && e.reason === "split").length, 1)
    }
})

test("a missing table may be verified in recovery before retrying the same query and component", async () => {
    const initial = propose()
    const trial = fixture([initial, initial, initial, splitPlan, read, splitDraft])
    const { draft, report } = await trial.run()
    assert.deepEqual(report, progress)
    assert.equal(draft?.document.queries[0]?.sql, base.sql)
    assert.equal(trial.events.filter(e => e.kind === "tool" && e.tool === "describe_dataset").length, 1)
    assert.equal(trial.events.filter(e => e.kind === "decision" && e.reason === "split").length, 1)
})

test("unrelated titles cannot restart a failed version or query reference correction", async () => {
    for (const failure of ["version", "queryId"]) {
        const attempts = ["一", "二", "三"].map(title => propose({}, {
            title, version: failure === "version" ? 30 : 2,
            components: [{ ...component, title, queryId: failure === "queryId" ? "missing" : "q" }],
        }))
        const trial = fixture([read, ...attempts, splitPlan, splitDraft])
        const { draft, report } = await trial.run()
        assert.partialDeepStrictEqual(trial.prompts[4], { recovery: { phase: "plan" } })
        assert.equal(trial.events.filter(e => e.kind === "decision" && e.reason === "split").length, 1)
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
    assert.ok(trial.events.every(e => e.kind !== "decision" || e.reason !== "split"))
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
    const looping = fixture([...steps, first, second])
    assert.ok((await looping.run()).blocks.some(block => block.kind === "question" && block.blocked === "no_progress"))
    assert.equal(looping.events.filter(e => e.kind === "decision" && e.reason === "split").length, 1)
})

test("recovery cannot pass an atomic task by omitting a required filter or citing its column instead", async () => {
    const strict = { goal: "create", allOrNothing: true, requirements: [
        { id: "a", requirement: done.requirement }, { id: "b", requirement: "按编号筛选" },
    ] }
    const first = toolCall("describe_dataset", { ...read.args, delivery: strict })
    const required = { ...todo, requirement: "按编号筛选", reason: "缺少筛选", suggestion: "核实字段" }
    const plan = toolCall("update_task_progress", { items: [{ ...done, status: "in_progress", componentIds: undefined }, required] })
    const subset = propose({ taskProgress: { items: [done, required] }, targets: [
        { taskId: "a", kind: "component", componentId: "list" },
        { taskId: "b", kind: "control", componentId: "list", field: "id", operator: "eq" },
    ] })
    const wrong = { taskId: "b", status: "completed", refs: ["f3"] }
    const review = (items: object[]) => toolCall("review_delivery", { decision: "deliver", items })
    const trial = fixture([first, incorrect, incorrect, incorrect, plan, subset,
        review([{ taskId: "a", status: "completed", refs: ["f1"] }, wrong]), review([wrong]), withheld])
    const { draft, report } = await trial.run()
    assertWithheld(trial)
    assert.equal(draft, undefined)
    assert.ok(report?.interrupted && report.items.every(item => item.status !== "completed" && !item.evidence))
    assert.equal(trial.offered.filter(tools => tools.includes("review_delivery")).length, 2)
})

test("A18 a declared workspace can return to authorized planning after repeated failure without resetting the goal", async () => {
    const again = toolCall("replan", {})
    const first = [declared, incorrect, incorrect, incorrect, again]
    const trial = fixture([...first, propose({ targets }), checked])
    const result = await trial.run()
    assert.ok(result.draft)
    assert.ok(trial.offered[4]?.includes("replan"))
    assert.ok(trial.offered[5]?.includes("validate_query") && trial.offered[5]?.includes("propose_workspace"))
    assert.partialDeepStrictEqual(trial.prompts[5], { delivery: { goal: "create" }, originalValidation: [{ code: "control_field" }] })
    assert.doesNotMatch(JSON.stringify(trial.prompts[5]), /never_public/)
    const items = [
        { id: "t1", requirement: "明细", status: "in_progress" }, { id: "t2", requirement: "字段", status: "in_progress" },
    ]
    const breakdown = toolCall("update_task_progress", { items })
    const completed = { items: items.map(item => ({ ...item, status: "completed", componentIds: ["list"] })) }
    const afterPlan = fixture([declared, incorrect, incorrect, incorrect, breakdown, again, propose({ targets, taskProgress: completed }), checked])
    const resumed = await afterPlan.run()
    assert.ok(resumed.draft)
    assert.ok(afterPlan.offered[5]?.includes("replan"))
    assert.partialDeepStrictEqual(afterPlan.prompts[6], { taskProgress: breakdown.args, delivery: { goal: "create" } })
    assert.deepEqual(resumed.report?.items.map(item => item.status), ["completed", "completed"])
    const sql = fixture([declared, invalid, invalid, invalid, again, propose({ targets }), checked])
    assert.ok((await sql.run()).draft)
    assert.ok(sql.offered[4]?.includes("replan"))
    assert.doesNotMatch(JSON.stringify(sql.prompts[5]), /SELECT absent/)
    const duplicate = fixture([...first, incorrect, explain])
    assert.equal((await duplicate.run()).draft, undefined)
    assert.equal(duplicate.prompts.length, 7)
    for (const mode of ["cancel", "stale"]) {
        const cancelled = fixture([...first, mode])
        await assert.rejects(cancelled.run(), { reason: mode === "stale" ? "ai_source_scope_changed" : "ai_cancelled" })
    }
})

test("B20/B24 unrelated help and replanning cannot reset repeated failures of an unchanged binding", async () => {
    const help = toolCall("list_workspace_capabilities", { contract: "component.count" })
    const repeat = toolCall("replan", {})
    const trial = fixture([declared, incorrect, help, incorrect, incorrect, repeat, incorrect, explain])
    const result = await trial.run()
    assert.equal(result.draft, undefined)
    assert.equal(trial.events.filter(e => e.kind === "tool" && e.tool === "propose_workspace").length, 1)
    assert.equal(trial.events.filter(e => e.kind === "decision" && e.detail === "same_failure" && e.cached).length, 3)
    assert.equal(trial.events.filter(e => e.kind === "decision" && e.reason === "split").length, 1)
    assert.partialDeepStrictEqual(trial.prompts.at(-1), { purpose: "explain_failure", stopped: "no_progress" })
})

test("recovery cannot switch deliverables, replay failed evidence or outlive cancellation or changed scope", async () => {
    const revised = await fixture([read, incorrect, incorrect, incorrect, splitPlan, toolCall("replan", {}), splitDraft]).run()
    assert.ok(revised.draft)
    assert.deepEqual(revised.report, progress)
    for (const next of [incorrect, read]) {
        const trial = fixture([read, incorrect, incorrect, incorrect, splitPlan, next, ...(next === read ? [incorrect] : []), explain])
        const { draft, blocks } = await trial.run()
        assert.equal(draft, undefined)
        assert.ok(blocks.some(block => block.kind === "question" && block.blocked === "no_progress"))
        assert.equal(trial.prompts.length, next === read ? 7 : 6)
        assert.equal(trial.events.filter(e => e.kind === "decision" && e.reason === "split").length, 1)
    }
    for (const mode of ["stale", "cancel"]) {
        const trial = fixture([read, incorrect, incorrect, incorrect, splitPlan, mode])
        await assert.rejects(trial.run(), { reason: mode === "stale" ? "ai_source_scope_changed" : "ai_cancelled" })
    }
})

test("C23 a warning neither forces a progress update nor fixes requirement order", async () => {
    const alternate = { items: [...progress.items].reverse() }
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
    assert.equal((await fixture([read, incorrect, incorrect, incorrect, splitPlan, forbidden, forbidden, forbidden]).run()).draft, undefined)
    const incomplete = propose({ taskProgress: { items: [done] } })
    const trial = fixture([read, incorrect, incorrect, incorrect, splitPlan, incomplete, splitDraft])
    assert.deepEqual((await trial.run()).report, progress)
    assert.partialDeepStrictEqual(trial.prompts.at(-1), { validation: [{ path: ["taskProgress", "items"] }] })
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

test("an optional final reply cannot silently remove or skip unresolved tasks from a recovered draft", async () => {
    const omitted = { items: [done] }
    for (const taskProgress of [omitted, { items: [done, { ...todo, status: "skipped" }] }, undefined]) {
        const trial = fixture([read, incorrect, incorrect, incorrect, splitPlan, propose({ taskProgress: omitted }),
            { ...explain, taskProgress }])
        const { draft, report } = await trial.run()
        assert.ok(draft)
        assert.deepEqual(report, { ...splitPlan.args, interrupted: true })
    }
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
    assert.deepEqual(report, progress)
})

test("temporary versions stay in this turn, and an invalid follow-up never displaces the latest verified draft", async () => {
    const early = toolCall("update_task_progress", { items: [{ ...todo, status: "pending" }] })
    const second = propose({ checkpoint: true, taskProgress: progress }, { title: "修订版" })
    const { run, prompts } = fixture([early, read, staged, second, invalid, explain])
    const { blocks, draft, report } = await run()
    assert.deepEqual(blocks.map(b => b.kind), ["draft", "text"])
    assert.equal(draft?.document.title, "修订版")
    assert.deepEqual(prompts[3]?.checkpoint?.proposal, { mode: "create", candidate })
    assert.ok(prompts.at(-1)?.validation?.length)
    assert.deepEqual(report, progress)
})

test("a final proposal supersedes its checkpoint and references only existing components", async () => {
    const wrong = { items: [{ ...done, componentIds: ["missing"] }] }
    const final = { items: [done, { ...todo, status: "skipped" }] }
    const { run, prompts } = fixture([read, staged, propose({ taskProgress: wrong }), propose({ taskProgress: final }, { title: "最新版" })])
    const { report, draft } = await run()
    assert.deepEqual(prompts[3]?.validation?.[0]?.path, ["taskProgress", "items", 0, "componentIds"])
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

test("invalid reporting cannot discard a validated document on the final decision", async () => {
    const taskProgress = { items: [{ ...done, componentIds: ["missing"] }] }
    const { run } = fixture([read, propose({ taskProgress })], 2)
    const { report, draft } = await run()
    assert.equal(report, undefined)
    assert.equal(draft?.document.title, candidate.title)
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
    for (const raw of [{ items: [done, done] }, { items: [{ ...done, componentIds: [] }] }, { items: [{ ...todo, suggestion: "" }] },
        { ...progress, interrupted: true }, { ...progress, privateContext: true }]) {
        assert.equal(taskReportSchema.safeParse(raw).success, false)
    }
    const { run } = fixture([{ ...explain, taskProgress: progress }, { ...explain, taskProgress: { items: [todo] } }])
    const { draft, report } = await run()
    assert.equal(draft, undefined)
    assert.deepEqual(report, { items: [todo] })
})
