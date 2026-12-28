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

const goal = { goal: "create", requirements: [{ requirement: "明细", proof: "component" }, { requirement: "字段", proof: "column" }] }
const declared = toolCall("describe_dataset", { ...read.args, delivery: goal })
const independent = toolCall("propose_sql", { sourceId, sql: base.sql, destination: "query" })
const checked = toolCall("review_delivery", { decision: "deliver", items: [
    { taskId: "t1", status: "completed", refs: ["f1"] }, { taskId: "t2", status: "completed", refs: ["f3"] },
] })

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
    assert.equal(trial.offered[1]!.includes("propose_sql"), false)
    assert.deepEqual(trial.offered[3], ["review_delivery"])
    assert.equal(report?.items[1]?.evidence?.[0]?.field, "id")
    assert.equal(report?.items[1]?.evidence?.[0]?.kind, "column")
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
    assert.equal(trial.offered[1]!.includes("propose_workspace"), false)
})

for (const failTwice of [false, true]) test("one bad proof out of ten is isolated, second failure=" + failTwice, async () => {
    const requirements = Array.from({ length: 10 }, (_, i) => "面板" + i)
    const delivery = { goal: "create", requirements: requirements.map(requirement => ({ requirement, proof: "component" })) }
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
    const refused = await fixture([strict, propose({ targets }), incomplete]).run()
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
    const other = toolCall("describe_dataset", { ...read.args, delivery: { goal: "query", requirements: [{ requirement: "查询" }] } })
    const trial = fixture([other, propose(), toolCall("replan", {}), propose({ delivery: goal, targets }), checked])
    const { draft, report } = await trial.run()
    assert.ok(trial.prompts[2]?.validation?.length)
    assert.ok(draft)
    assert.equal(report?.items[1]?.status, "completed")
})

test("a repeated failed binding forces a fresh task breakdown and a verified independent proposal", async () => {
    const trial = fixture([read, incorrect, incorrect, incorrect, splitPlan, splitDraft])
    const { draft, report } = await trial.run()
    assert.ok(draft)
    assert.deepEqual(report, progress)
    assert.deepEqual(trial.offered.slice(-2), [["update_task_progress"], ["propose_workspace"]])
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
    assert.deepEqual(trial.offered.at(-1), ["update_task_progress"])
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
    assert.deepEqual(trial.offered.at(-1), ["propose_workspace"])
    assert.partialDeepStrictEqual(trial.prompts.at(-1), { recovery: { phase: "deliver" } })
    const limited = fixture([read, incorrect, incorrect, incorrect], 4)
    assert.equal((await limited.run()).draft, undefined)
    assert.equal(limited.prompts.length, 4)
})

test("recovery cannot run other tools, repeat the rejected proposal or outlive cancellation or changed scope", async () => {
    for (const next of [incorrect, read, toolCall("replan", {})]) {
        const trial = fixture([read, incorrect, incorrect, incorrect, splitPlan, next])
        const { draft, blocks } = await trial.run()
        assert.equal(draft, undefined)
        assert.ok(blocks.some(block => block.kind === "question" && block.blocked === "no_progress"))
        assert.equal(trial.prompts.length, 6)
    }
    for (const mode of ["stale", "cancel"]) {
        const trial = fixture([read, incorrect, incorrect, incorrect, splitPlan, mode])
        await assert.rejects(trial.run(), { reason: mode === "stale" ? "ai_source_scope_changed" : "ai_cancelled" })
    }
})

test("a revised subset still needs authorized fields and an accurate task report", async () => {
    const forbidden = propose({ taskProgress: progress }, { queries: [{ ...base, sql: "SELECT secret FROM example" }] })
    assert.equal((await fixture([read, incorrect, incorrect, incorrect, splitPlan, forbidden, forbidden]).run()).draft, undefined)
    const incomplete = propose({ taskProgress: { items: [done] } })
    const trial = fixture([read, incorrect, incorrect, incorrect, splitPlan, incomplete, splitDraft])
    assert.deepEqual((await trial.run()).report, progress)
    assert.partialDeepStrictEqual(trial.prompts.at(-1), { validation: [{ path: ["taskProgress", "items"] }] })
})

test("alternating two previously rejected proposals also switches to a bounded recovery", async () => {
    const trial = fixture([read, incorrect, invalid, incorrect, invalid, splitPlan, splitDraft])
    assert.deepEqual((await trial.run()).report, progress)
    assert.deepEqual(trial.offered.slice(-2), [["update_task_progress"], ["propose_workspace"]])
})

test("a rejected breakdown leaves the final request available to submit and report a usable draft", async () => {
    const trial = fixture([read, incorrect, incorrect, incorrect, toolCall("update_task_progress", { items: [] }), splitDraft], 6)
    assert.deepEqual((await trial.run()).report, progress)
    assert.deepEqual(trial.offered.slice(-2), [["update_task_progress"], ["propose_workspace"]])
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

test("repeated help after observing a table leaves a proposal decision with all prior evidence", async () => {
    const help = toolCall("list_workspace_capabilities", { category: "component" })
    const trial = fixture([read, help, help, propose({ taskProgress: progress })])
    const { draft } = await trial.run()
    assert.ok(draft)
    assert.ok(!trial.offered[3]?.includes("list_workspace_capabilities"))
    assert.ok(trial.offered[3]?.includes("propose_workspace"))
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
