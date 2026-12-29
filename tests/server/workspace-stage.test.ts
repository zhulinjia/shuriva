import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import type { AssistantResponse } from "../../shared/schemas/assistant-turn.js"
import { workspaceDocumentSchema, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { queryOperation } from "../../shared/schemas/workspace-query.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { aiFailure } from "../../server/ai/failure.js"
import { ServiceError } from "../../server/errors.js"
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
const delivery = { goal: "create", requirements: [{ id: "a", requirement: "明细" },
    { id: "b", requirement: "数量" }] }
const read = toolCall("describe_dataset", { sourceId, tableName: "example", delivery })
const reviewRead = { ...read, args: { ...read.args, delivery: { ...delivery, review: true } } }
const start = { mode: "create", candidate, stage: { groups }, targets: [first] }
const next = { mode: "create", candidate: { queries: [], components: [count] }, stage: { from: "r2" }, targets: [second] }
const propose = (input: object) => toolCall("propose_workspace", input)
const stop = { kind: "finish", blocks: [{ kind: "explanation", text: "请确认其余内容。" }] }

type Prompt = {
    facts?: { ref: string; kind: string; field?: string }[]
    checkpoint?: { ref: string; proposal?: unknown; remainingGroups?: string[][]; continuing?: string[]; queryIds?: string[] }
    expected?: { taskId: string; issue?: string; possibleRefs: string[] }[]
    validation?: { path: (string | number)[]; reason: string }[]
}
async function run(sequence: unknown[], document?: WorkspaceDocument, modelRequests = 12, columns = fields) {
    const prompts: Prompt[] = []
    const request = async (input: unknown) => {
        const prompt = input as Prompt
        prompts.push(prompt)
        if (sequence[0] instanceof Error) throw sequence[0]
        if (prompt.expected) return toolCall("review_delivery", { decision: "deliver",
            items: prompt.expected.map(item => item.issue || !item.possibleRefs.length
                ? { taskId: item.taskId, status: "blocked", reason: "未交付", suggestion: "请核实需求" }
                : { taskId: item.taskId, status: "completed", refs: item.possibleRefs }) })
        const step = sequence.shift()
        assert.ok(step, "unexpected model decision")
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
    return { prompts, blocks, draft: blocks.find(b => b.kind === "draft"), report: feedback?.taskProgress, feedback }
}

test("listing rows with their count accepts a separate aggregate, a shared count, or a grouped delivery", async () => {
    const all = { ...candidate, components: [table, count] }
    const once = await run([read, propose({ mode: "create", candidate: all, targets: [first, second] })])
    const staged = await run([read, propose(start), propose(next)])
    assert.ok(once.draft && staged.draft)
    assert.deepEqual(once.draft.document, staged.draft.document)
    assert.deepEqual(once.report?.items.map(i => i.status), ["completed", "completed"])
    assert.deepEqual(staged.report?.items.map(i => i.status), ["completed", "completed"])
    const metric = { ...count, type: "metric", queryId: "total", field: "n" }
    const aggregate = { ...candidate, components: [table, metric],
        queries: [query, { ...query, id: "total", sql: "SELECT COUNT(*) AS n FROM example" }] }
    const separate = await run([read,
        propose({ mode: "create", candidate: aggregate, targets: [first, { ...second, kind: "metric", field: "n" }] })])
    assert.deepEqual(separate.report?.items.map(i => i.status), ["completed", "completed"])
    assert.equal(separate.draft?.document.queries[1]?.sql, aggregate.queries[1]!.sql)
    assert.deepEqual(separate.draft?.document.components.map(c => c.type), ["table", "metric"])
})

test("the model submits only additions and reviews all targets on one verified draft", async () => {
    const taskProgress = { items: delivery.requirements.map(({ id, requirement }) => ({
        id, requirement, status: "pending", ...(id === "b" && { dependsOn: ["a"] }),
    })) }
    const result = await run([reviewRead, propose({ ...start, taskProgress }), propose(next)])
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

test("C31 one outcome can span several proposed or incremental groups and retain every target", async () => {
    const single = { ...delivery, requirements: [{ id: "a", requirement: "核对各视图" }] }
    const begin = { ...read, args: { ...read.args, delivery: single } }
    for (const planned of [true, false]) {
        const stage = planned ? { groups: [["a"], ["a"], ["a"]] } : { groups: [["a"]], more: true }
        const trial = await run([begin, propose({ ...start, stage }),
            propose({ ...next, stage: { from: "r2", more: !planned }, targets: [{ ...second, taskId: "a" }] }),
            propose({ mode: "create", stage: { from: "r3" }, targets: [{ ...first, componentId: "other" }],
                candidate: { queries: [], components: [{ ...table, id: "other" }] } })])
        assert.deepEqual(trial.draft?.document.components.map(c => c.id), ["list", "count", "other"])
        assert.equal(trial.draft?.document.queries.length, 1)
        assert.equal(trial.report?.items.length, 1)
        assert.equal(trial.report?.items[0]?.status, "completed")
        assert.deepEqual(trial.report?.items[0]?.componentIds?.sort(), ["count", "list", "other"])
        assert.equal(trial.report?.items[0]?.evidence?.length, 3)
        assert.ok(trial.prompts.every(p => !p.checkpoint?.proposal && !p.validation?.length))
    }
})

test("C32 the latest receipt may reorder unsubmitted groups or supply them on demand", async () => {
    const goal = { ...delivery, requirements: [...delivery.requirements, { id: "c", requirement: "补充视图" }] }
    const begin = { ...read, args: { ...read.args, delivery: goal } }
    for (const planned of [true, false]) {
        const stage = { groups: planned ? [...groups, ["c"]] : [["a"]] }
        const trial = await run([begin, propose({ ...start, stage }),
            propose({ mode: "create", stage: { from: "r2", ...(planned && { groups: [["c"], ["b"]] }) },
                targets: [{ ...first, taskId: "c", componentId: "other" }],
                candidate: { queries: [], components: [{ ...table, id: "other" }] } }),
            propose({ ...next, stage: { from: "r3" } })], undefined, 4)
        assert.equal(trial.prompts.length, 4)
        assert.deepEqual(trial.prompts[2]?.checkpoint?.remainingGroups, planned ? [["b"], ["c"]] : [])
        assert.deepEqual(trial.prompts[3]?.checkpoint?.remainingGroups, planned ? [["b"]] : [])
        assert.deepEqual(trial.draft?.document.components.map(c => c.id), ["list", "other", "count"])
        assert.deepEqual(trial.report?.items.map(i => [i.id, i.status]), [["a", "completed"], ["b", "completed"], ["c", "completed"]])
    }
})

test("C33 an unfinished segment cannot be claimed or delivered as complete, including allOrNothing", async () => {
    for (const allOrNothing of [true, false]) {
        const goal = { ...delivery, allOrNothing, requirements: [delivery.requirements[0]] }
        const begin = { ...read, args: { ...read.args, delivery: goal } }
        for (const stage of [{ groups: [["a"], ["a"]] }, { groups: [["a"]], more: true }]) {
            const trial = await run([begin, propose({ ...start, stage }), stop, stop])
            assert.equal(!!trial.draft, !allOrNothing)
            assert.notEqual(trial.report?.items[0]?.status, "completed")
            assert.equal(trial.report?.items[0]?.evidence, undefined)
            if (!allOrNothing) assert.equal(trial.report?.interrupted, true)
        }
    }
})

test("C33 interleaved work cannot erase an earlier open segment", async () => {
    const initial = propose({ ...start, stage: { groups: [["a"]], more: true } })
    const last = propose({ mode: "create", stage: { from: "r3" }, targets: [{ ...first, componentId: "other" }],
        candidate: { queries: [], components: [{ ...table, id: "other" }] } })
    const trial = await run([read, initial, propose(next), last])
    assert.deepEqual(trial.prompts[3]?.checkpoint?.continuing, ["a"])
    assert.deepEqual(trial.draft?.document.components.map(c => c.id), ["list", "count", "other"])
    assert.deepEqual(trial.report?.items.map(i => [i.status, i.evidence?.length]), [["completed", 2], ["completed", 1]])
    const interruption = await run([read, initial, propose(next), stop])
    assert.deepEqual(interruption.report?.items.map(i => i.status), ["in_progress", "completed"])
    assert.equal(interruption.report?.interrupted, true)
})

test("C33 declaring only the current group still enforces dependencies and the full progress list", async () => {
    const items = delivery.requirements.map(({ id, requirement }) => ({ id, requirement, status: "pending" }))
    const taskProgress = { items: [items[0], { ...items[1], dependsOn: ["a"] }] }
    const partial = { ...start, stage: { groups: [["a"]] } }
    const trial = await run([reviewRead,
        propose({ ...partial, taskProgress: { items: [items[0]] } }),
        propose({ ...partial, taskProgress }),
        propose({ ...next, stage: { from: "r3" }, taskProgress: { items } }),
        propose({ ...next, stage: { from: "r3" } })])
    assert.ok(trial.prompts[2]?.validation?.some(issue => issue.reason.includes("完整任务清单")))
    assert.ok(trial.prompts[4]?.validation?.some(issue => issue.reason.includes("依赖")))
    assert.equal(trial.prompts[4]?.checkpoint?.ref, "r3")
    assert.deepEqual(trial.report?.items[1]?.dependsOn, ["a"])
    assert.deepEqual(trial.report?.items.map(i => i.status), ["completed", "completed"])
})

test("C34 a grouped script request preserves its visible binding but still needs a separate trial and confirmation", async () => {
    const target = { ...first, kind: "column", field: fields[0], check: "transform" }
    const trial = await run([read, propose({ ...start, targets: [{ ...target, field: "missing" }] }),
        propose({ ...start, targets: [target] }), propose({ ...next, stage: { from: "r3" } })])
    assert.ok(trial.prompts[2]?.validation?.length)
    assert.equal(trial.prompts[2]?.checkpoint, undefined)
    assert.deepEqual(trial.draft?.document.components.map(c => c.id), ["list", "count"])
    assert.equal(trial.report?.items[0]?.status, "blocked")
    assert.equal(trial.report?.items[0]?.evidence, undefined)
    assert.equal(trial.report?.items[1]?.status, "completed")
})

test("twenty dependent requirements across ten stages keep all queries, targets and components through final review", async () => {
    const requirements = fields.slice(0, 20).map(id => ({ id, requirement: "核对字段 " + id }))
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
    const trial = await run([{ ...read, args: { ...read.args, delivery: { goal: "create", requirements, review: true } } }, ...steps], undefined, 20)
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
    const requirements = fields.slice(0, 10).map(id => ({ id, requirement: "展示 " + id }))
    const stages = Array.from({ length: 5 }, (_, i) => requirements.slice(2 * i, 2 * i + 2).map(item => item.id))
    const firstRead = { ...read, args: { ...read.args, delivery: { goal: "create", requirements, review: true } } }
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
    assert.deepEqual(success.report?.items.filter(item => item.status === "completed").map(item => item.id), fields.slice(0, 10))
    for (const [trial, delivered] of [[success, 10], [failedSQL, 4], [timeout, 8]] as const) {
        assert.equal(trial.report?.items.length, 10)
        assert.deepEqual(trial.draft?.document.components.map(c => c.id), fields.slice(0, delivered).map(id => "list" + id))
        assert.equal(trial.draft?.document.queries.length, delivered)
    }
    for (const [trial, cause] of [[failedSQL, "模型服务暂时不可用"], [timeout, "模型服务响应超时"]] as const) {
        assert.ok(trial.feedback?.notices.some(message => message.includes(cause)))
        assert.equal(trial.report?.interrupted, true)
        // Structural validation alone cannot prove the user's goal was met.
        assert.ok(trial.report.items.every(item => item.status === "in_progress"))
        assert.ok(trial.prompts.every(prompt => !prompt.expected))
    }
})

for (const total of [5, 10, 20, 40, 80]) test("a wide shared query preserves every column and reviews " + total + " targets", async () => {
    const size = Math.min(total, 40)
    const columns = Array.from({ length: size }, (_, i) => "wide_field_" + i)
    const wide = { ...query, sql: "SELECT " + columns.join(", ") + " FROM example" }
    const components = columns.map((_, i) => ({ ...table, id: "table" + i }))
    const requirements = columns.map((field, i) => ({ id: "item" + i, requirement: "展示 " + field }))
    const targets = Array.from({ length: total }, (_, n) => {
        const i = n % size
        return { taskId: requirements[i]!.id, componentId: components[i]!.id, kind: "column",
            field: columns[(i + Math.floor(n / size)) % size]! }
    })
    const result = await run([{ ...read, args: { ...read.args, delivery: { goal: "create", requirements, allOrNothing: true } } },
        propose({ mode: "create", targets, candidate: { ...candidate, queries: [wide], components } })], undefined, 12, columns)
    const review = result.prompts.at(-1)!
    const facts = review.facts?.filter(f => f.kind === "column")
    assert.equal(facts?.length, total)
    assert.deepEqual(facts?.map(f => f.field).sort(), targets.map(t => t.field).sort())
    assert.equal(review.expected?.length, size)
    for (const item of review.expected!) {
        const actual = item.possibleRefs.map((ref): string | undefined => facts?.find(f => f.ref === ref)?.field)
        assert.deepEqual(actual.sort(), targets.filter(t => t.taskId === item.taskId).map(t => t.field).sort())
    }
    assert.ok(Buffer.byteLength(JSON.stringify(review)) < 48 * 1024)
    assert.equal(result.draft?.document.components.length, size)
    assert.equal(result.report?.items.filter(t => t.status === "completed").length, size)
})

test("a later group or a standalone progress report cannot drop committed dependencies", async () => {
    const items = delivery.requirements.map(({ id, requirement }) => ({ id, requirement, status: "pending" }))
    const taskProgress = { items: [items[0], { ...items[1], dependsOn: ["a"] }] }
    for (const steps of [[propose({ ...next, taskProgress: { items } })],
        [toolCall("update_task_progress", { items }), toolCall("update_task_progress", taskProgress)]]) {
        const trial = await run([reviewRead, propose({ ...start, taskProgress }), ...steps, propose(next)])
        assert.equal(trial.prompts[3]?.checkpoint?.ref, "r2")
        assert.ok(trial.prompts[3]?.validation?.some(issue => issue.reason.includes("依赖")))
        assert.deepEqual(trial.report?.items[1]?.dependsOn, ["a"])
        assert.equal(trial.report?.items[1]?.status, "completed")
    }
})

test("finishing a grouped checkpoint must preserve dependencies in its progress report", async () => {
    const items = delivery.requirements.map(({ id, requirement }) => ({ id, requirement, status: "pending" }))
    const taskProgress = { items: [items[0], { ...items[1], dependsOn: ["a"] }] }
    const trial = await run([reviewRead, propose({ ...start, taskProgress }),
        { ...stop, taskProgress: { items } }, { ...stop, taskProgress }])
    assert.equal(trial.prompts[3]?.checkpoint?.ref, "r2")
    assert.ok(trial.prompts[3]?.validation?.some(issue => issue.reason.includes("依赖")))
    assert.deepEqual(trial.draft?.document.components.map(component => component.id), ["list"])
    assert.deepEqual(trial.report?.items[1]?.dependsOn, ["a"])
    assert.equal(trial.report?.items[1]?.status, "blocked")
})

test("later groups must use the latest receipt, may add verified queries and retain every earlier target", async () => {
    const goal = { ...delivery, requirements: [...delivery.requirements, { id: "c", requirement: "补充字段" }] }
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
    for (const bad of [{ stage: { groups: [["a", "a"], ["b"]] } }, { stage: { groups: [["a"], ["other"]] } },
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

const format = { type: "table.columns", componentId: "list", columns: [{ field: "f0", label: "标记", wrap: true }] }
const edit = { goal: "edit", requirements: [{ id: "a", requirement: "调整第一个字段" },
    { id: "b", requirement: "新标题" }] }
const opening = { mode: "operations", delivery: edit, stage: { groups }, candidate: { operations: [format] },
    targets: [{ ...first, field: "f0", kind: "column", intent: "changed" }] }
const title = { type: "component.rename", componentId: "list", title: "清单" }
const closing = { mode: "operations", stage: { from: "r1" }, candidate: { operations: [title] },
    targets: [{ ...first, taskId: "b", intent: "changed" }] }

test("later edits may add settings but cannot silently replace a verified display", async () => {
    const overwritten = { ...format, columns: [{ field: "f0", label: "冲突" }] }
    const trial = await run([propose(opening), propose({ ...closing, candidate: { operations: [title, overwritten] } }),
        propose(closing)], current)
    assert.ok(trial.prompts[2]?.validation?.length)
    const result = trial.draft?.document.components[0]
    assert.ok(result?.type === "table")
    assert.equal(result.title, "清单")
    assert.equal(result.columns?.[0]?.label, "标记")
    assert.deepEqual(trial.draft?.document.queries, current.queries)
})

test("later groups preserve a checked width while adding independent settings to the same column", async () => {
    const document = workspaceDocumentSchema.parse({ ...current, components: [
        { ...table, columns: [{ field: "f0", width: 90 }] },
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
    assert.equal(result.columns?.[0]?.label, "标记")
    assert.equal(result.columns?.[0]?.wrap, true)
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
        const trial = await run([reviewRead, propose(start), ...extra], undefined, 3 + extra.length)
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
        const failure = new ServiceError("upstream_failure", "PRIVATE_PROVIDER_DETAIL", "ai_provider_unavailable")
        const trial = await run([initial, propose(start), failure])
        assert.equal(!!trial.draft, !strict)
        assert.equal(trial.prompts.length, 3)
        assert.doesNotMatch(JSON.stringify(trial), /PRIVATE_PROVIDER_DETAIL/)
        if (strict) {
            const [notice] = trial.blocks
            assert.ok(notice?.kind === "question" && notice.blocked && !notice.modelText)
            assert.match(notice.text, /模型服务暂时不可用.*暂缓交付/)
        } else {
            assert.ok(trial.feedback?.notices.some(message => /系统诊断.*模型服务暂时不可用/.test(message)))
            assert.equal(trial.feedback?.partial, undefined)
        }
        assert.ok(!trial.report?.items.some(i => i.id === "b" && i.status === "completed"))
    }
})

test("failed review stops optional follow-up and reports the system cause with the validated edit", async () => {
    const proposal = propose({ mode: "operations", delivery: { ...edit, review: true }, followUp: true, candidate: { operations: [format, title] },
        targets: [...opening.targets, ...closing.targets] })
    const trial = await run([proposal, aiFailure("ai_rate_limited")], current)
    assert.equal(trial.prompts.length, 2)
    assert.equal(trial.prompts[1]?.expected?.length, 2)
    assert.equal(trial.draft?.document.components[0]?.title, title.title)
    assert.equal(trial.report?.interrupted, true)
    assert.ok(trial.feedback?.notices.some(message => /系统诊断.*模型服务限制了请求/.test(message)))
    assert.ok(trial.feedback?.reviewEdit)
})

test("repeating the same checked temporary document stops instead of spending another decision", async () => {
    const plain = toolCall("describe_dataset", { sourceId, tableName: "example" })
    const staged = propose({ mode: "create", candidate, checkpoint: true })
    const result = await run([plain, staged, staged])
    assert.equal(result.prompts.length, 3)
    assert.equal(result.draft?.document.title, candidate.title)
})
