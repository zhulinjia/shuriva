import { randomUUID } from "node:crypto"
import assert from "node:assert/strict"
import test from "node:test"
import { matchesPlan } from "../../server/ai/edit-result.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"

const before = workspaceDocumentSchema.parse({
    version: 2, title: "图表",
    queries: [{
        id: "q",
        datasourceId: randomUUID(),
        table: "data",
        fields: ["date", "n"], identity: "date",
        operation: { id: "data.query", version: 2 } as const,
        sql: "SELECT \"date\", n FROM data",
    }],
    components: [
        { id: "line", type: "chart", title: "趋势", queryId: "q", chartType: "line", xField: "date", yField: "n" },
        { id: "table", type: "table", title: "明细", queryId: "q" },
    ],
})
const line = before.components[0]!
const table = before.components[1]!
const after = workspaceDocumentSchema.parse({ ...before, components: [line, { ...line, id: "bar", chartType: "bar" }, table] })
const plan = { actions: [{ kind: "addView" as const, targetId: "line", chartType: "bar" as const }] }
test("a repeated view cannot hide omitted work in a multi-action plan", () => {
    const duplicate = { ...before, components: [...before.components, { ...line, id: "duplicate" }] }
    const view = { kind: "addView", targetId: "line", chartType: "line", position: "end" } as const
    assert.ok(matchesPlan(before, duplicate, { actions: [view] }))
    assert.ok(!matchesPlan(before, before, { actions: [view] }))
    assert.ok(!matchesPlan(before, duplicate, { actions: [view, view] }))
    assert.ok(!matchesPlan(before, duplicate, { actions: [{ ...view, position: "start" }] }))
    assert.ok(!matchesPlan(before, duplicate, { actions: [...plan.actions, { kind: "add", outputs: ["bar"] }] }))
})

test("a detail drawer does not create an extra position in a planned move", () => {
    const drawer = { id: "details", type: "detail" as const, title: "详情", queryId: "q", rowFrom: { componentId: "table", keyField: "date" } }
    const current = workspaceDocumentSchema.parse({ ...before, components: [line, drawer, table] })
    const moved = workspaceDocumentSchema.parse({ ...before, components: [table, drawer, line] })
    assert.ok(matchesPlan(current, moved, { actions: [{ kind: "move", targetId: "line" }] }))
})

test("an independent detail cannot become a drawer of an existing table", () => {
    const detail = { id: "single", type: "detail", title: "详情", queryId: "q" }
    const attached = { ...detail, rowFrom: { componentId: "table", keyField: "date" } }
    const standalone = workspaceDocumentSchema.parse({ ...before, components: [line, table, detail] })
    const drawer = workspaceDocumentSchema.parse({ ...before, components: [line, table, attached] })
    const add = { kind: "add" as const, outputs: ["detail" as const] }
    assert.ok(matchesPlan(before, standalone, { actions: [add] }))
    assert.ok(!matchesPlan(before, drawer, { actions: [add] }))
    const chartOnly = workspaceDocumentSchema.parse({ ...before, components: [line] })
    assert.ok(matchesPlan(chartOnly, drawer, { actions: [{ kind: "add", outputs: ["table", "detail"] }] }))
})

test("the final graph must preserve the original display, data and unrelated settings", () => {
    assert.ok(matchesPlan(before, after, plan))
    const bar = after.components[1]!
    for (const components of [[bar, table], [line, bar], [table, line, bar], [line, { ...bar, chartType: "line" }, table],
        [line, bar, { ...table, title: "changed" }], [line, bar, table, { ...bar, id: "another" }]]) {
        assert.ok(!matchesPlan(before, workspaceDocumentSchema.parse({ ...after, components }), plan))
    }
    const other = { ...before.queries[0]!, id: "other" }
    const duplicate = workspaceDocumentSchema.parse({ ...after, queries: [...after.queries, other],
        components: [line, table, { ...bar, queryId: other.id }] })
    assert.ok(!matchesPlan(before, duplicate, plan))
    assert.ok(matchesPlan(before, duplicate, { actions: [{ kind: "add", outputs: ["bar"] }] }))
    assert.ok(!matchesPlan(before, { ...after, queries: [{ ...other, id: "q", limit: 3 }] }, plan))
})

test("copy, update, move and removal cannot silently substitute for each other", () => {
    const copy = { ...line, id: "copy" }
    const copied = { ...before, components: [line, copy, table] }
    const removed = { ...before, components: [table] }
    const moved = { ...before, components: [table, line] }
    const update = { ...before, components: [{ ...line, title: "改名" }, table] }
    const targets = { copy: copied, remove: removed, move: moved, update }
    for (const kind of ["copy", "remove", "move", "update"] as const) {
        for (const [name, document] of Object.entries(targets)) {
            assert.equal(matchesPlan(before, document, { actions: [kind === "update" ? { kind, targetId: "line", aspect: "presentation" } : { kind, targetId: "line" }] }), name === kind, kind + "/" + name)
        }
    }
})

test("shared query changes require all retained users, and every planned action must be satisfied", () => {
    const changed = { ...before, queries: [{ ...before.queries[0]!, limit: 1 }] }
    const update = { kind: "update" as const, targetId: "table", aspect: "query" as const }
    assert.equal(matchesPlan(before, changed, { actions: [update] }), false)
    assert.ok(matchesPlan(before, changed, { actions: [update, { ...update, targetId: "line" }] }))
    const copy = { ...before, components: [line, table, { ...line, id: "copy" }] }
    assert.equal(matchesPlan(before, copy, { actions: [{ kind: "add", outputs: ["bar"] }] }), false)
    assert.equal(matchesPlan(before, after, { actions: [{ kind: "add", outputs: ["bar"] }, { kind: "move", targetId: "line" }] }), false)
    const top = { ...plan.actions[0]!, position: "start" as const, title: "图 B" }
    const bar = { ...after.components[1]!, title: "图 B" }
    const combined = { actions: [top, { kind: "remove" as const, targetId: "table" }] }
    assert.equal(matchesPlan(before, { ...before, components: [line, bar] }, combined), false)
    assert.equal(matchesPlan(before, { ...before, components: [after.components[1]!, line] }, combined), false)
    assert.ok(matchesPlan(before, { ...before, components: [bar, line] }, combined))
})

test("a layout change cannot substitute for an update or change another target, and add honors quantity", () => {
    const resize = { ...before, components: [line, { ...table, layout: { width: "half" as const } }] }
    for (const actions of [[{ kind: "update" as const, targetId: "table", aspect: "presentation" as const }],
        [{ kind: "layout" as const, targetIds: ["line"] }]]) assert.ok(!matchesPlan(before, resize, { actions }))
    assert.ok(matchesPlan(before, resize, { actions: [{ kind: "layout", targetIds: ["table"] }] }))
    assert.ok(!matchesPlan(before, after, { actions: [{ kind: "update", targetId: "table", aspect: "presentation" }, { kind: "add", outputs: ["bar"] }] }))
    const extra = workspaceDocumentSchema.parse({ ...after,
        components: [...after.components, { id: "metric", type: "metric", title: "数量", queryId: "q", field: "n" }] })
    assert.ok(!matchesPlan(before, extra, { actions: [{ kind: "add", outputs: ["bar"] }] }))
    assert.ok(matchesPlan(before, extra, { actions: [{ kind: "add", count: 2, outputs: ["bar", "metric"] }] }))
})

test("planned outputs must match the requested shapes, and one targeted update cannot change multiple unrelated components", () => {
    assert.equal(matchesPlan(before, after, { actions: [{ kind: "add", outputs: ["metric"] }] }), false)
    assert.ok(matchesPlan(before, after, { actions: [{ kind: "add", outputs: ["bar"] }] }))
    const both = { ...before, components: [{ ...line, title: "A" }, { ...table, title: "B" }] }
    assert.ok(!matchesPlan(before, both, { actions: [{ kind: "update", targetId: "table", aspect: "presentation" }] }))
    const title = { ...before, components: [line, { ...table, title: "B" }] }
    for (const aspect of ["columns", "query", "binding"] as const) {
        assert.ok(!matchesPlan(before, title, { actions: [{ kind: "update", aspect, targetId: "table" }] }))
    }
    const columns = { ...before, components: [line, { ...table, columns: [{ field: "date", label: "日期" }] }] }
    assert.ok(matchesPlan(before, columns, { actions: [{ kind: "update", targetId: "table", aspect: "columns" }] }))
    assert.ok(!matchesPlan(before, { ...columns, queries: [{ ...before.queries[0]!, limit: 5 }] },
        { actions: [{ kind: "update", targetId: "table", aspect: "columns" }] }))
})

test("layout, presentation, query and rebinding each require their own effect and cannot carry unrelated changes", () => {
    const width = { ...before, components: [{ ...line, layout: { width: "half" as const } }, table] }
    assert.ok(!matchesPlan(before, width, { actions: [
        { kind: "layout", targetIds: ["line"] }, { kind: "layout", targetIds: ["table"] },
    ] }))
    const solo = workspaceDocumentSchema.parse({ ...before, components: [table] })
    const limited = { ...solo, queries: [{ ...solo.queries[0]!, limit: 7 }] }
    const binding = { kind: "update" as const, targetId: "table", aspect: "binding" as const }
    assert.ok(!matchesPlan(solo, limited, { actions: [binding] }))
    const query = { ...binding, aspect: "query" as const }
    assert.ok(matchesPlan(solo, limited, { actions: [query] }))
    assert.ok(!matchesPlan(solo, { ...limited, components: [{ ...table, title: "changed" }] }, { actions: [query] }))
    const count = { type: "count" as const, id: "total", queryId: "q", title: "总数" }
    const card = workspaceDocumentSchema.parse({ ...solo, components: [count] })
    const filtered = { ...card, components: [{ ...count, filters: [{ field: "date", operator: "eq" as const, value: "changed" }] }] }
    assert.ok(matchesPlan(card, filtered, { actions: [{ kind: "update", targetId: "total", aspect: "countFilters" }] }))
    assert.ok(!matchesPlan(card, filtered, { actions: [{ kind: "update", targetId: "total", aspect: "presentation" }] }))
})

test("mixed additions must preserve the original chart units, dates and labels", () => {
    const display = { valueFormat: { format: "currency", scale: "cents", currency: "CNY" }, xFormat: { format: "date" },
        fieldLabels: [{ field: "n", label: "金额" }] }
    const original = workspaceDocumentSchema.parse({ ...before, components: [{ ...line, ...display }, table] })
    const mixed = (patch: object) => workspaceDocumentSchema.parse({ ...original, components: [
        ...original.components, { ...after.components[1], ...display, ...patch },
        { type: "metric", id: "sum", title: "总量", queryId: "q", field: "n" },
    ] })
    const matches = (patch: object) => matchesPlan(original, mixed(patch), {
        actions: [...plan.actions, { kind: "add", outputs: ["metric"] }],
    })
    assert.ok(matches({}))
    for (const patch of [{ valueFormat: { format: "plain" } }, { xFormat: undefined }, { fieldLabels: undefined }]) {
        assert.ok(!matches(patch))
    }
})

test("a workspace rename cannot rewrite other metadata, data or components", () => {
    const title = { ...before, title: "新标题" }
    const matches = (doc: typeof before) => matchesPlan(before, doc, { actions: [{ kind: "workspace", aspect: "title" }] })
    assert.ok(matches(title))
    assert.ok(!matches({ ...title, description: "超出范围" }))
    assert.ok(!matches({ ...title, queries: [{ ...before.queries[0]!, limit: 2 }] }))
    assert.ok(!matches({ ...title, components: [line, { ...table, title: "额外改动" }] }))
})

test("generic document matching requires a verifier for every planned action", () => {
    const add = { kind: "add" as const, outputs: ["bar" as const] }
    assert.ok(matchesPlan(before, after, { actions: [add] }))
    assert.ok(!matchesPlan(before, after, { actions: [{ ...add, count: 2 }] }))
    for (const action of [
        { kind: "subview", targetId: "line", mode: "dialog" },
        { kind: "tableColumns", targetId: "table", language: "zh" },
        { kind: "removeAction", targetId: "table", actionId: "unknown" },
        { kind: "update", targetId: "unknown", aspect: "presentation" },
    ] as const) assert.ok(!matchesPlan(before, after, { actions: [action, add] }))
})

test("appending fields preserves sibling counts independently for each query in either plan order", () => {
    function document(append: boolean) {
        const queries = ["one", "two"].map(id => ({ ...before.queries[0]!, id, table: id, sql: `SELECT "date"${append ? ", n" : ""} FROM "${id}"`, fields: append ? ["date", "n"] : ["date"] }))
        const components = queries.flatMap(({ id }) => [
            { type: "table", id, queryId: id, title: id, ...(append ? { columns: [{ field: "n", label: "数量" }] } : {}),
                controls: [{ id: "day", label: "日期", field: "date", operator: "eq", valueType: "text" }] },
            { type: "count", id: id + "Count", queryId: id + "Source", title: "总数" },
        ])
        const counts = queries.map(q => ({ ...q, id: q.id + "Source", sql: `SELECT "date" FROM "${q.id}"`, fields: ["date"] }))
        return workspaceDocumentSchema.parse({ ...before, queries: [...queries, ...counts], components })
    }
    const base = document(false)
    const result = document(true)
    const actions = base.queries.slice(0, 2).flatMap(({ id }) => (["query", "columns"] as const).map(aspect => ({ kind: "update" as const, aspect, targetId: id })))
    assert.ok(matchesPlan(base, result, { actions }))
    assert.ok(matchesPlan(base, result, { actions: [...actions].reverse() }))
    assert.ok(!matchesPlan(base, result, { actions: actions.slice(0, 1) }))
    assert.ok(!matchesPlan(base, { ...result, queries: result.queries.map(q => ({ ...q, limit: 7 })) }, { actions }))
})
