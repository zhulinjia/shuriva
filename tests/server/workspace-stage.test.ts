import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import type { AssistantResponse } from "../../shared/schemas/assistant-turn.js"
import { workspaceDocumentSchema, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { queryOperation } from "../../shared/schemas/workspace-query.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { aiFailure } from "../../server/ai/failure.js"
import { defaultAssistantLimits } from "../../server/ai/assistant-limits.js"
import { modelOperations } from "../../server/ai/schemas/proposal-parameters.js"
import { prepareWorkspaceEdit } from "../../server/workspaces/editing/workspace-edit.js"
import { assistantInput, fixturePrepareRead, fixtureSchema, toolCall, turnOptions } from "../fixtures/assistant-input.js"

const sourceId = randomUUID()
const fields = Array.from({ length: 21 }, (_, i) => "f" + i)
const query = { id: "q", datasourceId: sourceId, sql: "SELECT " + fields.join(", ") + " FROM example" }
const table = { type: "table", queryId: "q", id: "list", title: "明细" }
const count = { type: "count", queryId: "q", id: "count", title: "行数" }
const candidate = { version: 2, title: "核对", queries: [query], components: [table] }
const current = workspaceDocumentSchema.parse({ ...candidate, queries: [{ ...query, table: "example", fields, operation: queryOperation }] })
const groups = [["a"], ["b"]]
const first = { taskId: "a", kind: "component", componentId: table.id }
const second = { taskId: "b", kind: "count", componentId: count.id }
const delivery = { goal: "create", requirements: [{ id: "a", requirement: "明细", proof: "component" },
    { id: "b", requirement: "数量", proof: "count" }] }
const read = toolCall("describe_dataset", { sourceId, tableName: "example", delivery })
const start = { mode: "create", candidate, stage: { groups }, targets: [first] }
const next = { mode: "create", candidate: { queries: [], components: [count] }, stage: { from: "r2" }, targets: [second] }
const propose = (input: object) => toolCall("propose_workspace", input)
const stop = { kind: "finish", blocks: [{ kind: "explanation", text: "请确认其余内容。" }] }

type Prompt = {
    facts?: { ref: string; kind: string; field?: string }[]
    checkpoint?: { ref: string; proposal?: unknown; remainingGroups?: string[][]; queryIds?: string[] }
    expected?: { taskId: string; issue?: string; possibleRefs: string[] }[]
    validation?: { path: (string | number)[]; reason: string }[]
}
async function run(sequence: unknown[], document?: WorkspaceDocument, modelRequests = 12, columns = fields) {
    const prompts: Prompt[] = []
    const request = async (input: unknown) => {
        const prompt = input as Prompt
        prompts.push(prompt)
        if (prompt.expected) return toolCall("review_delivery", { decision: "deliver",
            items: prompt.expected.map(item => item.issue || !item.possibleRefs.length
                ? { taskId: item.taskId, status: "blocked", reason: "未交付", suggestion: "请核实需求" }
                : { taskId: item.taskId, status: "completed", refs: item.possibleRefs }) })
        const step = sequence.shift()
        assert.ok(step, "unexpected model decision")
        if (step instanceof Error) throw step
        return step
    }
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id: sourceId, name: "示例", engine: "sqlite" }),
        describe: async () => fixtureSchema({ warnings: [],
            tables: [{ name: "example", columns: columns.map(name => ({ name, type: "INTEGER" })) }] }),
        isScopeCurrent: () => true, prepareRead: fixturePrepareRead,
    }, () => ({ request, planEdit: request }), { limits: { ...defaultAssistantLimits, modelRequests } })
    let feedback: AssistantResponse["feedback"]
    const input = assistantInput({ current: document, instruction: "处理列表和数量", datasourceIds: [sourceId] })
    const blocks = await assistant.turn(input, { ...turnOptions, onFeedback(value) { feedback = value } })
    return { prompts, blocks, draft: blocks.find(b => b.kind === "draft"), report: feedback?.taskProgress }
}

test("the model chooses groups once, submits only additions and reviews all targets on one verified draft", async () => {
    const taskProgress = { items: delivery.requirements.map(({ id, requirement }) => ({
        id, requirement, status: "pending", ...(id === "b" && { dependsOn: ["a"] }),
    })) }
    const result = await run([read, propose({ ...start, taskProgress }), propose(next)])
    assert.equal(result.blocks.length, 1)
    assert.deepEqual(result.draft?.document.components.map(c => c.id), ["list", "count"])
    assert.equal(result.draft?.document.queries.length, 1)
    const snapshot = result.prompts[2]?.checkpoint
    assert.ok(snapshot && !("proposal" in snapshot))
    assert.deepEqual(snapshot.remainingGroups, [["b"]])
    assert.deepEqual(snapshot.queryIds, ["q"])
    assert.deepEqual(result.report?.items.map(i => [i.id, i.status]), [["a", "completed"], ["b", "completed"]])
    assert.deepEqual(result.report?.items[1]?.dependsOn, ["a"])
})

test("twenty dependent requirements across ten stages keep all queries, targets and components through final review", async () => {
    const requirements = fields.slice(0, 20).map(id => ({ id, requirement: "核对字段 " + id, proof: "component" }))
    const stages = Array.from({ length: 10 }, (_, n) => requirements.slice(n * 2, n * 2 + 2).map(t => t.id))
    const taskProgress = { items: requirements.map(({ id, requirement }, i) => ({
        id, requirement, status: "pending", ...(i > 0 && { dependsOn: [requirements[i - 1]!.id] }),
    })) }
    const steps = stages.map((ids, n) => {
        const queries = ids.map(id => ({ ...query, id: "q" + id, sql: "SELECT " + id + " FROM example" }))
        const components = ids.flatMap(id => [table, count].map(part => ({
            ...part, id: part.id + id, title: part.title + id, queryId: "q" + id,
        })))
        const targets = ids.flatMap(taskId => [first, second].map(target => ({
            ...target, taskId, componentId: target.componentId + taskId,
        })))
        return propose({ mode: "create", targets, stage: n === 0 ? { groups: stages } : { from: "r" + (n + 1) },
            ...(n === 0 && { taskProgress }), candidate: { ...(n === 0 && { version: 2, title: "分组核对" }), queries, components } })
    })
    const trial = await run([{ ...read, args: { ...read.args, delivery: { goal: "create", requirements } } }, ...steps], undefined, 20)
    assert.equal(trial.draft?.document.queries.length, 20)
    assert.equal(trial.draft?.document.components.length, 40)
    assert.deepEqual(trial.report?.items.map(item => [item.id, item.status, item.evidence?.length, item.dependsOn]),
        taskProgress.items.map(item => [item.id, "completed", 2, item.dependsOn]))
    assert.equal(trial.prompts.filter(p => p.expected).length, 1)
    assert.equal(trial.prompts.at(-1)?.expected?.length, 20)
    assert.deepEqual(trial.prompts.flatMap(p => p.checkpoint ? [p.checkpoint.queryIds?.length] : []),
        [2, 4, 6, 8, 10, 12, 14, 16, 18])
    assert.ok(trial.prompts.every(p => !p.checkpoint?.proposal))
})

test("ten independent items expose every result and only validated groups survive a third-stage SQL error or fifth-stage timeout", async () => {
    const requirements = fields.slice(0, 10).map(id => ({ id, requirement: "展示 " + id, proof: "component" }))
    const stages = Array.from({ length: 5 }, (_, i) => requirements.slice(2 * i, 2 * i + 2).map(item => item.id))
    const firstRead = { ...read, args: { ...read.args, delivery: { goal: "create", requirements } } }
    function stage(ids: string[], index: number, invalid = false) {
        return propose({
            mode: "create", stage: index ? { from: "r" + (index + 1) } : { groups: stages },
            targets: ids.map(id => ({ taskId: id, kind: "component", componentId: "list" + id })),
            candidate: {
                ...(!index && { version: 2, title: "逐项核对" }),
                queries: ids.map(id => ({ ...query, id: "q" + id, sql: invalid ? "SELECT FROM" : "SELECT " + id + " FROM example" })),
                components: ids.map(id => ({ ...table, id: "list" + id, queryId: "q" + id, title: id })),
            },
        })
    }
    const steps = stages.map((ids, i) => stage(ids, i))
    const success = await run([firstRead, ...steps])
    const failedSQL = await run([firstRead, ...steps.slice(0, 2), stage(stages[2]!, 2, true), aiFailure("ai_provider_unavailable")])
    const timeout = await run([firstRead, ...steps.slice(0, 4), aiFailure("ai_timeout")])
    for (const [trial, completed] of [[success, 10], [failedSQL, 4], [timeout, 8]] as const) {
        assert.equal(trial.report?.items.length, 10)
        assert.deepEqual(trial.report.items.filter(item => item.status === "completed").map(item => item.id), fields.slice(0, completed))
        assert.deepEqual(trial.draft?.document.components.map(c => c.id), fields.slice(0, completed).map(id => "list" + id))
        assert.equal(trial.draft?.document.queries.length, completed)
    }
})

test("a wide shared query keeps every target in a bounded review, including the final column", async () => {
    const columns = Array.from({ length: 40 }, (_, i) => "wide_field_" + i)
    const wide = { ...query, sql: "SELECT " + columns.join(", ") + " FROM example" }
    const components = columns.map((_, i) => ({ ...table, id: "table" + i }))
    const requirements = columns.map((field, i) => ({ id: "item" + i, requirement: "展示 " + field, proof: "column" }))
    const targets = columns.map((field, i) => ({ taskId: requirements[i]!.id, componentId: components[i]!.id, kind: "column", field }))
    const result = await run([{ ...read, args: { ...read.args, delivery: { goal: "create", requirements, allOrNothing: true } } },
        propose({ mode: "create", targets, candidate: { ...candidate, queries: [wide], components } })], undefined, 12, columns)
    const review = result.prompts.at(-1)!
    assert.deepEqual(review.facts?.filter(f => f.kind === "column").map(f => f.field), columns)
    assert.ok(review.expected?.every(t => t.possibleRefs.length === 1 && review.facts?.some(f => f.ref === t.possibleRefs[0])))
    assert.ok(Buffer.byteLength(JSON.stringify(review)) < 48 * 1024)
    assert.equal(result.draft?.document.components.length, 40)
    assert.equal(result.report?.items.filter(t => t.status === "completed").length, 40)
})

test("a later group or a standalone progress report cannot drop committed dependencies", async () => {
    const items = delivery.requirements.map(({ id, requirement }) => ({ id, requirement, status: "pending" }))
    const taskProgress = { items: [items[0], { ...items[1], dependsOn: ["a"] }] }
    for (const steps of [[propose({ ...next, taskProgress: { items } })],
        [toolCall("update_task_progress", { items }), toolCall("update_task_progress", taskProgress)]]) {
        const trial = await run([read, propose({ ...start, taskProgress }), ...steps, propose(next)])
        assert.equal(trial.prompts[3]?.checkpoint?.ref, "r2")
        assert.ok(trial.prompts[3]?.validation?.some(issue => issue.reason.includes("依赖")))
        assert.deepEqual(trial.report?.items[1]?.dependsOn, ["a"])
        assert.equal(trial.report?.items[1]?.status, "completed")
    }
})

test("finishing a grouped checkpoint must preserve dependencies in its progress report", async () => {
    const items = delivery.requirements.map(({ id, requirement }) => ({ id, requirement, status: "pending" }))
    const taskProgress = { items: [items[0], { ...items[1], dependsOn: ["a"] }] }
    const trial = await run([read, propose({ ...start, taskProgress }),
        { ...stop, taskProgress: { items } }, { ...stop, taskProgress }])
    assert.equal(trial.prompts[3]?.checkpoint?.ref, "r2")
    assert.ok(trial.prompts[3]?.validation?.some(issue => issue.reason.includes("依赖")))
    assert.deepEqual(trial.draft?.document.components.map(component => component.id), ["list"])
    assert.deepEqual(trial.report?.items[1]?.dependsOn, ["a"])
    assert.equal(trial.report?.items[1]?.status, "blocked")
})

test("later groups must use the latest receipt, may add verified queries and retain every earlier target", async () => {
    const goal = { ...delivery, requirements: [...delivery.requirements, { id: "c", requirement: "补充字段", proof: "column" }] }
    const third = propose({ mode: "create", stage: { from: "r3" },
        targets: [{ taskId: "c", kind: "column", componentId: "other", field: "f1" }],
        candidate: { queries: [{ ...query, id: "projected", sql: "SELECT f1 FROM example" }],
            components: [{ ...table, queryId: "projected", id: "other" }] } })
    const result = await run([{ ...read, args: { ...read.args, delivery: goal } },
        propose({ ...start, stage: { groups: [...groups, ["c"]] } }), propose(next), propose(next), third])
    assert.deepEqual(result.prompts[3]?.checkpoint?.remainingGroups, [["c"]])
    assert.equal(result.prompts[4]?.checkpoint?.ref, "r3")
    assert.ok(result.prompts[4]?.validation?.length)
    assert.deepEqual(result.draft?.document.queries.map(q => q.id), ["q", "projected"])
    assert.deepEqual(result.draft?.document.components.map(c => c.id), ["list", "count", "other"])
    assert.deepEqual(result.report?.items.map(i => i.status), ["completed", "completed", "completed"])
})

test("a complete ordinary proposal supersedes a grouped checkpoint without inheriting its merge behavior", async () => {
    const complete = { ...candidate, title: "重提", components: [table, count] }
    const trial = await run([read, propose(start), propose({ mode: "create", candidate: complete, targets: [first, second] })])
    assert.equal(trial.draft?.document.title, complete.title)
    assert.equal(trial.draft?.document.components.length, 2)
    assert.equal(trial.draft?.document.queries.length, 1)
})

test("group coverage, order, targets and dependencies are checked before committing a checkpoint", async () => {
    for (const bad of [{ stage: { groups: [["a"], ["a"]] } }, { stage: { groups: [["a"], ["other"]] } },
        { targets: [second] }, { targets: [{ ...first, componentId: "missing" }] }, { checkpoint: true },
        { taskProgress: { items: [{ id: "a", requirement: "明细", status: "pending", dependsOn: ["b"] },
            { id: "b", requirement: "数量", status: "pending" }] } }]) {
        const result = await run([read, propose({ ...start, ...bad }), stop])
        assert.equal(result.draft, undefined)
        assert.ok(result.prompts[2]?.validation?.length)
        assert.equal(result.prompts[2].checkpoint, undefined)
    }
})

test("a stale ref, different mode, malformed delta or unverified target cannot displace a checked group", async () => {
    for (const bad of [{ stage: { from: "r1" } }, { mode: "operations" }, { mode: undefined }, { candidate },
        { targets: [first] }, { targets: [{ ...second, componentId: "missing" }] },
        { candidate: { queries: [{ ...query, id: "new", sql: "SELECT missing FROM example" }],
            components: [{ ...count, queryId: "new" }] } }]) {
        const trial = await run([read, propose(start), propose({ ...next, ...bad }), propose(next)])
        assert.deepEqual(trial.draft?.document.components.map(c => c.id), ["list", "count"])
        assert.equal(trial.prompts[3]?.checkpoint?.ref, "r2")
        assert.ok(trial.prompts[3]?.validation?.length)
    }
})

const format = { type: "column.format", componentId: "list", field: "f0", display: { format: "number", precision: 1 } }
const edit = { goal: "edit", requirements: [{ id: "a", requirement: "调整第一个字段", proof: "column" },
    { id: "b", requirement: "新标题", proof: "component" }] }
const opening = { mode: "operations", delivery: edit, stage: { groups }, candidate: { operations: [format] },
    targets: [{ ...first, field: "f0", kind: "column", intent: "changed", check: "display" }] }
const title = { type: "component.rename", componentId: "list", title: "清单" }
const closing = { mode: "operations", stage: { from: "r1" }, candidate: { operations: [title] },
    targets: [{ ...first, taskId: "b", intent: "changed" }] }

test("later edits may add settings but cannot silently replace a verified display", async () => {
    const overwritten = { ...format, display: { format: "currency" } }
    const trial = await run([propose(opening), propose({ ...closing, candidate: { operations: [title, overwritten] } }),
        propose(closing)], current)
    assert.ok(trial.prompts[2]?.validation?.length)
    const result = trial.draft?.document.components[0]
    assert.ok(result?.type === "table")
    assert.equal(result.title, "清单")
    assert.equal(result.columns?.[0]?.format, "number")
    assert.deepEqual(trial.draft?.document.queries, current.queries)
})

test("later groups preserve a checked width while adding independent settings to the same column", async () => {
    const document = workspaceDocumentSchema.parse({ ...current, components: [
        { ...table, columns: [{ field: "f0", width: 90, format: "plain" }] },
    ] })
    const width = { type: "column.width", componentId: table.id, field: "f0", width: 110 }
    const startWidth = propose({ ...opening, candidate: { operations: [width] },
        targets: [{ ...first, kind: "column", field: "f0", intent: "changed" }] })
    const overwrite = propose({ ...closing, candidate: { operations: [title, { ...width, width: 220 }] } })
    const extend = propose({ ...closing, candidate: { operations: [title, format] } })
    const trial = await run([startWidth, overwrite, extend], document)
    assert.equal(trial.prompts[2]?.checkpoint?.ref, "r1")
    assert.ok(trial.prompts[2]?.validation?.some(issue => issue.reason.includes("列属性")))
    const result = trial.draft?.document.components[0]
    assert.ok(result?.type === "table")
    assert.equal(result.title, title.title)
    assert.equal(result.columns?.[0]?.width, 110)
    assert.equal(result.columns?.[0]?.format, "number")
    assert.equal(result.columns?.[0]?.precision, 1)
    assert.deepEqual(trial.report?.items.map(item => item.status), ["completed", "completed"])
})

test("a server replay can cross 20 operations while standalone, forged and incremental batches retain the limit", async () => {
    const widths = fields.slice(1).map(field => ({ type: "column.width", componentId: "list", field, width: 110 }))
    const tooMany = { operations: [...widths, title] }
    assert.equal(modelOperations.safeParse(tooMany).success, false)
    assert.equal(prepareWorkspaceEdit(current, tooMany), undefined)
    const firstGroup = propose({ ...opening, candidate: { operations: [format, ...widths.slice(0, 19)] } })
    const lastGroup = propose({ ...closing, candidate: { operations: [...widths.slice(19), title] } })
    const trial = await run([firstGroup, propose({ ...closing, candidate: tooMany }), lastGroup], current)
    const result = trial.draft?.document.components[0]
    assert.ok(trial.prompts[2]?.validation?.length)
    assert.ok(result?.type === "table")
    assert.equal(result.title, "清单")
    assert.equal(result.columns?.length, 21)
    for (const extra of [{}, { staged: true }, { stage: { from: "r1" } }, { stage: { groups } }]) {
        const bypass = await run([propose({ mode: "operations", delivery: edit, candidate: tooMany, ...extra }), stop], current)
        assert.equal(bypass.draft, undefined)
    }
    const replanned = await run([firstGroup, toolCall("replan", {}),
        propose({ mode: "operations", candidate: tooMany, targets: closing.targets }), stop], current)
    assert.ok(replanned.prompts[3]?.validation?.length)
    assert.equal(replanned.draft?.document.components[0]?.title, table.title)
    const repair = toolCall("repair_proposal", { revision: 1, edits: [{ op: "set", path: ["candidate", "operations", 20, "width"], value: 111 }] })
    const invalid = propose({ ...closing, candidate: { operations: [{ ...widths[19], width: 2 }, title] } })
    const repaired = await run([firstGroup, invalid, repair], current)
    const final = repaired.draft?.document.components[0]
    assert.ok(final?.type === "table" && final.title === title.title)
    assert.equal(final.columns?.[20]?.width, 111)
})

test("the last decision reviews the checkpoint even after another lookup or a rejected group", async () => {
    for (const extra of [[], [toolCall("list_datasets", {})], [propose({ ...next, stage: { from: "r1" } })]]) {
        const trial = await run([read, propose(start), ...extra], undefined, 3 + extra.length)
        assert.equal(trial.prompts.length, 3 + extra.length)
        assert.equal(trial.prompts.at(-1)?.expected?.length, 2)
        assert.deepEqual(trial.draft?.document.components.map(c => c.id), ["list"])
        assert.equal(trial.report?.items[0]?.status, "completed")
        assert.notEqual(trial.report?.items[1]?.status, "completed")
    }
})

test("provider failure retains the last group only if partial delivery is allowed", async () => {
    for (const strict of [true, false]) {
        const initial = { ...read, args: { ...read.args, delivery: { ...delivery, allOrNothing: strict } } }
        const trial = await run([initial, propose(start), aiFailure("ai_provider_unavailable")])
        assert.equal(!!trial.draft, !strict)
        assert.ok(!trial.report?.items.some(i => i.id === "b" && i.status === "completed"))
    }
})

test("repeating the same checked temporary document stops instead of spending another decision", async () => {
    const plain = toolCall("describe_dataset", { sourceId, tableName: "example" })
    const staged = propose({ mode: "create", candidate, checkpoint: true })
    const result = await run([plain, staged, staged])
    assert.equal(result.prompts.length, 3)
    assert.equal(result.draft?.document.title, candidate.title)
})
