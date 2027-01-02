import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import type { AssistantResponse } from "../../shared/schemas/assistant-turn.js"
import { workspaceDocumentSchema, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { queryOperation } from "../../shared/schemas/workspace-query.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { aiFailure } from "../../server/ai/failure.js"
import { ServiceError } from "../../server/errors.js"
import { datasetPageSize } from "../../server/ai/tools/describe-dataset.js"
import { defaultAssistantLimits } from "../../server/ai/assistant-limits.js"
import { modelOperations } from "../../server/ai/schemas/proposal-parameters.js"
import { prepareWorkspaceEdit } from "../../server/workspaces/editing/workspace-edit.js"
import { assistantInput, fixturePrepareRead, fixtureSchema, toolCall, turnOptions } from "../fixtures/assistant-input.js"

const sourceId = randomUUID()
const fields = Array.from({ length: 21 }, (_, i) => "f" + i)
const query = { id: "q", datasourceId: sourceId, sql: "SELECT " + fields.join(", ") + " FROM example" }
const table = { type: "table", queryId: "q", id: "list", title: "明细" }
const count = { type: "count", queryId: "q", id: "count", title: "行数" }
const candidate = { title: "核对", queries: [query], components: [table] }
const current = workspaceDocumentSchema.parse({ version: 3, ...candidate, queries: [{ ...query, table: "example", fields, operation: queryOperation }] })
const read = toolCall("describe_dataset", { sourceId, tableName: "example" })
const start = { create: candidate, continue: true }
const next = { create: { queries: [], components: [count] }, baseRef: "r2" }
const propose = (input: object) => toolCall("propose_workspace", input)
const stop = { kind: "finish", blocks: [{ kind: "explanation", text: "请确认其余内容。" }] }

type Prompt = {
    checkpoint?: { ref: string; queryIds?: string[] }
    validation?: { path: (string | number)[]; reason: string }[]
}
async function run(sequence: unknown[], document?: WorkspaceDocument, modelRequests = 12, columns = fields) {
    const prompts: Prompt[] = []
    const request = async (input: unknown) => {
        const prompt = input as Prompt
        prompts.push(prompt)
        if (sequence[0] instanceof Error) throw sequence[0]
        assert.ok(!Object.hasOwn(prompt, "expected"))
        const step = sequence.shift()
        assert.ok(step, "unexpected model decision")
        return step
    }
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id: sourceId, name: "示例", engine: "sqlite" }),
        describe: async () => fixtureSchema({ warnings: [],
            tables: [{ name: "example", columns: columns.map(name => ({ name, type: "INTEGER" })) }] }),
        isScopeCurrent: () => true, prepareRead: fixturePrepareRead,
    }, () => ({ request }), { limits: { ...defaultAssistantLimits, modelRequests } })
    let feedback: AssistantResponse["feedback"]
    const input = assistantInput({ current: document, instruction: "处理列表和数量", datasourceIds: [sourceId] })
    const blocks = await assistant.turn(input, { ...turnOptions, onFeedback(value) { feedback = value } })
    return { prompts, blocks, draft: blocks.find(b => b.kind === "draft"), report: feedback?.taskProgress, feedback }
}

test("listing rows with their count accepts a separate aggregate, a shared count, or a grouped delivery", async () => {
    const all = { ...candidate, components: [table, count] }
    const once = await run([read, propose({ create: all })])
    const staged = await run([read, propose(start), propose(next)])
    assert.ok(once.draft && staged.draft)
    assert.deepEqual(once.draft.document, staged.draft.document)
    assert.equal(once.report, undefined)
    assert.equal(staged.report, undefined)
    const metric = { ...count, type: "metric", queryId: "total", field: "n" }
    const aggregate = { ...candidate, components: [table, metric],
        queries: [query, { ...query, id: "total", sql: "SELECT COUNT(*) AS n FROM example" }] }
    const separate = await run([read, propose({ create: aggregate })])
    assert.equal(separate.report, undefined)
    assert.equal(separate.draft?.document.queries[1]?.sql, aggregate.queries[1]!.sql)
    assert.deepEqual(separate.draft?.document.components.map(c => c.type), ["table", "metric"])
})

test("a stage validates an aggregate binding and accepts a corrected output", async () => {
    const submission = (field: string) => propose({ ...next,
            create: { queries: [{ ...query, id: "hours", sql: "SELECT SUM(f1) AS total FROM example" }],
                components: [{ ...count, type: "metric", field, queryId: "hours" }] } })
    const trial = await run([read, propose(start), submission("absent"), submission("total")])
    assert.equal(trial.prompts[3]?.checkpoint?.ref, "r2")
    assert.ok(trial.prompts[3]?.validation?.length)
    assert.equal(trial.draft?.document.components.length, 2)
    assert.partialDeepStrictEqual(trial.draft?.document.components[1], { field: "total", queryId: "hours" })
})

test("replaying a chart with point detail keeps the private query stable and out of the next group's catalog", async () => {
    const series = { ...query, sql: "SELECT f0, SUM(f1) AS total FROM example GROUP BY f0" }
    const chart = { type: "chart", chartType: "line", xField: "f0", yField: "total", queryId: "q",
        id: "trend", title: "趋势", drilldown: { fields: ["f0", "f1"] } }
    const firstGroup = propose({ ...start, create: { ...candidate, queries: [series], components: [chart] } })
    const result = await run([read, firstGroup, propose(next)])
    assert.deepEqual(result.prompts[2]?.checkpoint?.queryIds, ["q"])
    assert.ok(result.draft?.document.components.some(c => c.id === count.id), JSON.stringify(result.prompts.map(p => p.validation)))
    assert.ok(result.draft?.document.components.some(c => c.type === "table" && c.subview?.event === "point"))
    assert.equal(result.report, undefined)
    assert.doesNotMatch(JSON.stringify(result.prompts), /(?:detail_|rows_)[a-f0-9]{32}/)
})

test("twenty incremental components keep their query through ten server-validated stages", async () => {
    const operations = Array.from({ length: 10 }, (_, i) => propose({ create: { ...(i === 0 && { title: "数据" }), queries: i ? [] : [query],
            components: [0, 1].map(k => ({ ...table, id: "item" + (i * 2 + k) })) }, ...(i && { baseRef: "r" + (i + 1) }), ...(i < 9 && { continue: true }) }))
    const result = await run([read, ...operations])
    assert.equal(result.prompts.length, 11)
    assert.equal(result.report, undefined)
    assert.deepEqual(result.draft?.document.components.map(c => c.id), Array.from({ length: 20 }, (_, i) => "item" + i))
    assert.equal(result.draft?.document.queries.length, 1)
})

test("ten independent items expose every result and only validated groups survive a third-stage SQL error or fifth-stage timeout", async () => {
    const stages = Array.from({ length: 5 }, (_, i) => fields.slice(2 * i, 2 * i + 2))
    function stage(ids: string[], index: number, invalid = false) {
        return propose({ create: {
                ...(!index && { title: "逐项核对" }),
                queries: ids.map(id => ({ ...query, id: "q" + id, sql: invalid ? "SELECT FROM" : "SELECT " + id + " FROM example" })),
                components: ids.map(id => ({ ...table, id: "list" + id, queryId: "q" + id, title: id })),
            }, ...(index && { baseRef: "r" + (index + 1) }), ...(index < 4 && { continue: true }) })
    }
    const steps = stages.map((ids, i) => stage(ids, i))
    const success = await run([read, ...steps])
    const failedSQL = await run([read, ...steps.slice(0, 2), stage(stages[2]!, 2, true), aiFailure("ai_provider_unavailable")])
    const timeout = await run([read, ...steps.slice(0, 4), aiFailure("ai_timeout")])
    assert.equal(success.report, undefined)
    for (const [trial, delivered] of [[success, 10], [failedSQL, 4], [timeout, 8]] as const) {
        assert.deepEqual(trial.draft?.document.components.map(c => c.id), fields.slice(0, delivered).map(id => "list" + id))
        assert.equal(trial.draft?.document.queries.length, delivered)
    }
    for (const [trial, cause] of [[failedSQL, "模型服务暂时不可用"], [timeout, "模型服务响应超时"]] as const) {
        assert.ok(trial.feedback?.notices.some(message => message.includes(cause)))
        assert.deepEqual(trial.report, { items: [], interrupted: true })
    }
})

for (const size of [5, 10, 20, 40, 80]) test("a wide shared query preserves all " + size + " fields", async () => {
    const columns = Array.from({ length: size }, (_, i) => "wide_field_" + i)
    const wide = { ...query, sql: "SELECT " + columns.join(", ") + " FROM example" }
    const components = [table, { ...table, id: "other" }]
    const reads = Array.from({ length: Math.ceil(size / datasetPageSize) }, (_, index) =>
        toolCall("describe_dataset", { sourceId, tableName: "example", cursor: index * datasetPageSize }))
    const result = await run([...reads, propose({ create: { ...candidate, queries: [wide], components }, allOrNothing: true })], undefined, 12, columns)
    assert.equal(result.prompts.length, reads.length + 1)
    assert.deepEqual(result.draft?.document.queries[0]?.fields, columns)
    assert.deepEqual(result.draft?.document.components.map(c => "queryId" in c && c.queryId), ["q", "q"])
    assert.equal(result.report, undefined)
})

test("later groups require the latest receipt and retain verified queries and earlier components", async () => {
    const third = propose({ create: { queries: [{ ...query, id: "projected", sql: "SELECT f1 FROM example" }],
            components: [{ ...table, queryId: "projected", id: "other" }] }, baseRef: "r3" })
    const result = await run([read, propose(start), propose({ ...next, continue: true }), propose(next), third])
    assert.equal(result.prompts[4]?.checkpoint?.ref, "r3")
    assert.ok(result.prompts[4]?.validation?.length)
    assert.deepEqual(result.draft?.document.queries.map(q => q.id), ["q", "projected"])
    assert.deepEqual(result.draft?.document.components.map(c => c.id), ["list", "count", "other"])
})

test("a complete ordinary proposal supersedes a grouped checkpoint without inheriting its merge behavior", async () => {
    const complete = { ...candidate, title: "重提", components: [table, count] }
    const trial = await run([read, propose(start), propose({ create: complete })])
    assert.equal(trial.draft?.document.title, complete.title)
    assert.deepEqual(trial.draft?.document.components.map(c => c.id), ["list", "count"])
    assert.equal(trial.report, undefined)
})

test("obsolete group metadata and conflicting checkpoint instructions are rejected before staging", async () => {
    for (const invalid of [{ stage: { groups: [["a"]] } }, { stage: { from: "r1" } }, { stage: {} },
        { followUp: true }, { checkpoint: true }]) {
        const result = await run([read, propose({ ...start, ...invalid }), stop])
        assert.equal(result.draft, undefined)
        assert.equal(result.prompts[2]?.checkpoint, undefined)
        assert.ok(result.prompts[2]?.validation?.length)
    }
})

test("a stale ref, different mode, malformed delta or unverified target cannot displace a checked group", async () => {
    for (const bad of [{ stage: { from: "r1" } }, { mode: "operations" }, { mode: undefined }, { candidate },
        { targets: [{ taskId: "t1", componentId: "missing", kind: "component" }] },
        { candidate: { queries: [{ ...query, id: "new", sql: "SELECT missing FROM example" }],
            components: [{ ...count, queryId: "new" }] } }]) {
        const trial = await run([read, propose(start), propose({ ...next, ...bad }), propose(next)])
        assert.deepEqual(trial.draft?.document.components.map(c => c.id), ["list", "count"])
        assert.equal(trial.prompts[3]?.checkpoint?.ref, "r2")
        assert.ok(trial.prompts[3]?.validation?.length)
    }
})

const format = { type: "component.update", componentId: "list", changes: { columns: [{ field: "f0", label: "标记", wrap: true }] } }
const opening = { operations: [format], continue: true }
const title = { type: "component.update", componentId: "list", changes: { title: "清单" } }
const closing = { operations: [title], baseRef: "r1" }

test("later edits may add settings but cannot silently replace a verified display", async () => {
    const overwritten = { ...format, changes: { columns: [{ field: "f0", label: "冲突" }] } }
    const trial = await run([propose(opening), propose({ ...closing, operations: [title, overwritten] }),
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
    const width = (width: number) => ({ type: "component.update", componentId: table.id, changes:{ columns:[{ field: "f0", width }] } })
    const startWidth = propose({ ...opening, operations: [width(110)] })
    const overwrite = propose({ ...closing, operations: [title, width(220)] })
    const extend = propose({ ...closing, operations: [title, format] })
    const trial = await run([startWidth, overwrite, extend], document)
    assert.equal(trial.prompts[2]?.checkpoint?.ref, "r1")
    assert.ok(trial.prompts[2]?.validation?.some(issue => issue.reason.includes("列属性")))
    const result = trial.draft?.document.components[0]
    assert.ok(result?.type === "table")
    assert.equal(result.title, title.changes.title)
    assert.equal(result.columns?.[0]?.width, 110)
    assert.equal(result.columns?.[0]?.label, "标记")
    assert.equal(result.columns?.[0]?.wrap, true)
    assert.equal(trial.report, undefined)
})

test("a server replay can cross 20 operations while standalone, forged and incremental batches retain the limit", async () => {
    const resize = (field: string, width:number) => ({ type: "component.update", componentId:"list",changes:{columns:[{ field, width }] } })
    const widths = fields.slice(1).map(field => resize(field,110))
    const tooMany = { operations: [...widths, title] }
    assert.equal(modelOperations.safeParse(tooMany).success, false)
    assert.equal(prepareWorkspaceEdit(current, tooMany), undefined)
    const firstGroup = propose({ ...opening, operations: [format, ...widths.slice(0, 19)] })
    const lastGroup = propose({ ...closing, operations: [...widths.slice(19), title] })
    const trial = await run([firstGroup, propose({ ...closing, ...tooMany }), lastGroup], current)
    const result = trial.draft?.document.components[0]
    assert.ok(trial.prompts[2]?.validation?.length)
    assert.ok(result?.type === "table")
    assert.equal(result.title, "清单")
    assert.equal(result.columns?.length, 21)
    for (const extra of [{}, { staged: true }, { stage: { from: "r1" } }, { stage: { more: true } }]) {
        const bypass = await run([propose({ ...tooMany, ...extra }), stop], current)
        assert.equal(bypass.draft, undefined)
    }
    const replanned = await run([firstGroup, propose(tooMany), stop], current)
    assert.ok(replanned.prompts[2]?.validation?.length)
    assert.equal(replanned.draft?.document.components[0]?.title, table.title)
    const repair = toolCall("repair_proposal", { revision: 1, edits: [{ op: "set", path: ["candidate", "operations", 20, "changes", "columns",0,"width"], value: 111 }] })
    const invalid = propose({ ...closing, operations: [resize(fields[20]!,2), title] })
    const repaired = await run([firstGroup, invalid, repair], current)
    const final = repaired.draft?.document.components[0]
    assert.ok(final?.type === "table" && final.title === title.changes.title)
    assert.equal(final.columns?.[20]?.width, 111)
})

test("the last decision recovers the checkpoint after a lookup or rejected delta without extra calls", async () => {
    for (const extra of [[], [toolCall("list_datasets", {})], [propose({ ...next, baseRef: "r1" })]]) {
        const trial = await run([read, propose(start), ...extra], undefined, 2 + extra.length)
        assert.equal(trial.prompts.length, 2 + extra.length)
        assert.deepEqual(trial.draft?.document.components.map(c => c.id), ["list"])
    }
})

test("provider failure retains the last group only if partial delivery is allowed", async () => {
    for (const strict of [true, false]) {
        const failure = new ServiceError("upstream_failure", "PRIVATE_PROVIDER_DETAIL", "ai_provider_unavailable")
        const trial = await run([read, propose({ ...start, ...(strict && { allOrNothing: true }) }), failure])
        assert.equal(!!trial.draft, !strict)
        assert.equal(trial.prompts.length, 3)
        assert.doesNotMatch(JSON.stringify(trial), /PRIVATE_PROVIDER_DETAIL/)
        if (strict) {
            const [notice] = trial.blocks
            assert.ok(notice?.kind === "question" && notice.blocked && !notice.modelText)
            assert.match(notice.text, /模型服务暂时不可用.*暂缓整体交付/)
        } else {
            assert.ok(trial.feedback?.notices.some(message => /系统诊断.*模型服务暂时不可用/.test(message)))
            assert.equal(trial.feedback?.partial, undefined)
        }
        assert.deepEqual(trial.report, { items: [], interrupted: true })
    }
})

test("repeating the same checked temporary document stops instead of spending another decision", async () => {
    const plain = toolCall("describe_dataset", { sourceId, tableName: "example" })
    const staged = propose({ create: candidate, continue: true })
    const result = await run([plain, staged, staged])
    assert.equal(result.prompts.length, 3)
    assert.equal(result.draft?.document.title, candidate.title)
})
