import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { componentOrder, layoutRoot } from "../../shared/workspace-layout.js"
import { changedBindingQueries } from "../../server/workspaces/bindings.js"
import { describeVersionChanges } from "../../server/workspaces/version-changes.js"
import { prepareWorkspaceEdit } from "../../server/workspaces/editing/workspace-edit.js"
import { matchesEdit } from "../../server/workspaces/editing/operations.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"

const datasourceId = randomUUID()
const original = workspaceDocumentSchema.parse({
    version: 3, title: "用户列表",
    queries: [{
        id: "users",
        datasourceId,
        table: "users", identity: "id",
        fields: ["id", "status"],
        filters: [],
        operation: { id: "data.query", version: 2 } as const,
        sql: "SELECT id, status FROM users WHERE status = :p0 ORDER BY id DESC",
        parameters: {"p0":"private-value"},
    }],
    components: [{
        id: "list", type: "table", title: "列表", queryId: "users",
        controls: [{ id: "status", field: "status", label: "状态", operator: "eq", valueType: "text" }],
        columns: [{ field: "status", hint: "private-value" }],
        views: [{ name: "状态视图", columns: [{ field: "status", order: 0 }] }],
    }],
    actions: [{
        id: "export", operation: "file.export", version: 1, trigger: { componentId: "list", event: "pageSubmit" },
        bindingFingerprint: "a".repeat(64),
    }],
})
const totals = {
    id: "totals",
    datasourceId,
    table: "payments",
    fields: ["amount", "times"],
    operation: { id: "data.query", version: 2 } as const,
    sql: "SELECT SUM(paid_amount) AS amount, COUNT(id) AS times FROM payments",
    annotations: { measures: [{ fn: "sum", field: "paid_amount", as: "amount" }, { fn: "count", field: "id", as: "times" }] },
}
const daily = {
    ...totals, id: "daily", fields: ["day", ...totals.fields], annotations: { ...totals.annotations, dimensions: ["day"] },
    sql: "SELECT DATE(paid_at) AS day, SUM(paid_amount) AS amount, COUNT(id) AS times FROM payments GROUP BY DATE(paid_at) ORDER BY day ASC",
    timeAxis: { field: "paid_at", unit: "day", as: "day" },
}
const amount = { id: "amount", type: "metric", title: "累计充值金额", queryId: "totals", field: "amount" }
const times = { ...amount, id: "times", title: "充值笔数", field: "times" }
const trend = { id: "trend", type: "chart", title: "每日充值", queryId: "daily", chartType: "line", xField: "day", yField: "amount" }

const addQuery = (query: object) => ({ type: "query.add", query })
const add = (component: object, beforeId?: string) => ({ type: "component.add", component, ...(beforeId && { beforeId }) })
const change = (componentId: string, changes: object) => ({ type: "component.update", componentId, changes })
const remove = (componentId: string) => ({ type: "component.remove", componentId })
const move = (nodeId: string, beforeId?: string) => ({ type: "layout.move", nodeId, parentId: "root", ...(beforeId && { beforeId }) })
const above = [addQuery(totals), add(amount, "list"), add(times, "list"), addQuery(daily), add(trend, "list")]

function edit(operations: unknown[], current = original) {
    const input = structuredClone({ current, operations })
    const result = prepareWorkspaceEdit(current, { operations })
    assert.deepEqual({ current, operations }, input, "failed and successful batches must leave both inputs untouched")
    return result
}

test("removing the last display preserves a standalone action form but cannot empty a workspace", () => {
    const apiActions = [{ id: "send", operationId: "submit", datasourceId: randomUUID(), revision: "a".repeat(64) }]
    const plain = { ...original }
    delete plain.actions
    assert.equal(edit([remove("list")], plain), undefined)
    assert.equal(edit([remove("list")], { ...original, apiActions }), undefined, "export still references the table")
    const result = edit([remove("list")], { ...plain, apiActions })
    assert.deepEqual(result?.document, { ...plain, apiActions, components: [], queries: [] })
})

test("one batch appends two aggregate queries and inserts three blocks above the unchanged table", () => {
    const result = edit(above)
    assert.ok(result?.target.type === "structure")
    const parsed = workspaceDocumentSchema.parse(result.document)
    assert.deepEqual(parsed, workspaceDocumentSchema.parse({
        ...original, queries: [...original.queries, totals, daily], components: [amount, times, trend, ...original.components],
    }))
    assert.equal(matchesEdit(original, parsed, result.target), true)
    parsed.queries[0]!.parameters = { p0: "changed" }
    assert.equal(matchesEdit(original, parsed, result.target), false)
    assert.deepEqual(original.queries[0]!.parameters, { p0: "private-value" })
})

test("updates and moves are replayable and affect only the selected display properties", () => {
    const result = edit([
        ...above, change("trend", { title: "每日笔数", chartType: "bar", yField: "times" }),
        change("amount", { field: "times" }), move("trend", "amount"), move("times"),
    ])
    assert.ok(result?.target.type === "structure")
    const parsed = workspaceDocumentSchema.parse(result.document)
    assert.deepEqual(componentOrder(layoutRoot(parsed)), ["trend", "amount", "list", "times"])
    assert.deepEqual(parsed.components, [
        { ...amount, field: "times" }, times,
        { ...trend, title: "每日笔数", chartType: "bar", yField: "times" }, ...original.components,
    ])
    assert.equal(matchesEdit(original, parsed, result.target), true)
    assert.equal(workspaceDocumentSchema.safeParse(edit([...above, change("trend", { xField: "amount" })])?.document).success, false)
})

test("removal retains shared queries until the last consumer is removed, including later consumers in the batch", () => {
    const current = workspaceDocumentSchema.parse(edit(above)?.document)
    const shared = workspaceDocumentSchema.parse(edit([remove("times")], current)?.document)
    assert.deepEqual(shared.queries, current.queries)
    const last = workspaceDocumentSchema.parse(edit([remove("times"), remove("amount")], current)?.document)
    assert.deepEqual(last.queries.map(({ id }) => id), ["users", "daily"])
    const reused = workspaceDocumentSchema.parse(edit([remove("trend"), add({ ...trend, id: "new" })], current)?.document)
    assert.deepEqual(reused.queries, current.queries)
    assert.equal(edit([remove("list")], current), undefined, "cannot remove the trigger of an existing action")
})

test("an incremental row detail shares its parent query and cannot become a separate panel or a new read", () => {
    const detail = { id: "detail", queryId: "users", title: "用户", type: "detail", rowFrom: { componentId: "list", keyField: "id" } }
    const withDrawer = edit([add(detail)])
    assert.ok(withDrawer)
    assert.deepEqual(withDrawer.document.components, [...original.components, detail])
    assert.deepEqual(withDrawer.document.queries, original.queries)
    assert.equal(edit([add({ ...detail, panel: { id: "panel", title: "用户", mode: "dialog" } })]), undefined)
    assert.equal(edit([add({ ...detail, layout: { width: "full" } })]), undefined)
    assert.equal(edit([addQuery({ ...original.queries[0], id: "other" }), add({ ...detail, queryId: "other" })]), undefined)
    assert.equal(edit([add({ ...detail, rowFrom: { componentId: "missing", keyField: "id" } })]), undefined)
})

test("a batch preserves row ownership, and independent counts can outlive the table", () => {
    const details = { id: "details", table: "users", datasourceId, fields: ["id"], identity: "id",
        operation: { id: "data.query", version: 2 } as const, sql: "SELECT id FROM users" }
    const detail = { id: "detail", queryId: "details", title: "用户", type: "detail", rowFrom: { componentId: "list", keyField: "id" } }
    const related = {
        id: "related", type: "table", title: "充值明细", queryId: "details",
        rowsFrom: {
            componentId: "list", relationId: randomUUID(), keyField: "id", childField: "id",
            keyType: "integer", mappingFingerprint: "b".repeat(43),
        },
    }
    const count = { id: "count", type: "count", title: "数量", queryId: "users" }
    const shared = workspaceDocumentSchema.parse({
        ...original, components: [...original.components, { ...detail, queryId: "users" }],
    })
    assert.ok(edit([add(count)], shared), "the table query can still be reused when a detail drawer shares it")
    assert.equal(edit([move("detail", "list")], shared), undefined)
    assert.equal(edit([move("list", "detail")], shared), undefined)
    assert.equal(edit([add(count, "detail")], shared), undefined)
    assert.equal(edit([move("list")], shared), undefined, "a hidden drawer cannot cause a new version")
    const reordered = edit([add(count), move("list")], shared)
    assert.ok(reordered)
    assert.deepEqual(componentOrder(layoutRoot(reordered.document)), ["count", "list"])
    assert.deepEqual(reordered.document.components, [...shared.components, count])
    const standalone = workspaceDocumentSchema.parse({ ...original, actions: [], components: [...original.components, count] })
    const retained = edit([remove("list")], standalone)
    assert.deepEqual(retained?.document.components, [count])
    assert.deepEqual(retained?.document.queries, original.queries)
    for (const item of [detail, related]) {
        const query = item === related ? { ...details, table: "payments", sql: "SELECT id FROM payments" } : details
        const current = workspaceDocumentSchema.parse({
            ...original, actions: [], components: [...original.components, item],
            queries: [...original.queries, query],
        })
        const extra = [addQuery(totals), add(amount)]
        assert.equal(edit([...extra, remove("list")], current), undefined)
        const replacement = add({ id: "open", type: "table", queryId: item.queryId, title: "全部" })
        assert.equal(edit([remove(item.id), replacement], current), undefined)
        const removed = workspaceDocumentSchema.parse(edit([...extra, remove("list"), remove(item.id)], current)?.document)
        assert.deepEqual(removed.components, [amount])
        assert.deepEqual(removed.queries.map(({ id }) => id), ["totals"])
    }
})

test("a title and structure batch replays atomically and cannot rename a restricted workspace", () => {
    const operations = [...above, { type: "workspace.rename", title: "用户与充值" }]
    const result = edit(operations)
    assert.ok(result)
    const expected = workspaceDocumentSchema.parse({
        ...original, title: "用户与充值", queries: [...original.queries, totals, daily],
        components: [amount, times, trend, ...original.components],
    })
    assert.deepEqual(result.document, expected)
    assert.equal(matchesEdit(original, expected, result.target), true)
    assert.equal(prepareWorkspaceEdit(original, { operations }, true), undefined)
})

test("unknown targets, id reuse, orphaned queries, conflicting titles and private bindings reject the whole batch", () => {
    const table = { id: "new", type: "table", queryId: "users", title: "新表" }
    const invalid = [
        [add(amount)], [addQuery(totals)], [addQuery({ ...totals, id: "users" })],
        [addQuery({ ...totals, id: "unused" })], [add({ ...table, queryId: "unknown" })],
        [remove("amount"), add(amount)], [add({ ...table, id: "list" })],
        [move("unknown")], [move("trend", "trend")], [move("times", "unknown")], [add(table, "unknown")], [remove("unknown")],
        [change("list", { field: "id" })], [change("trend", { queryId: "totals" })], [change("trend", {})],
        [change("amount", { chartType: "line" })], [change("amount", { style: "display:none" })], [change("unknown", { title: "错误" })],
        [add({ ...table, rowsFrom: { componentId: "list", relationId: randomUUID() } })], [add({ ...table, views: [] })],
        [add({ ...table, actions: original.actions })],
        [{ type: "workspace.rename", title: "标题一" }, { type: "workspace.rename", title: "标题二" }],
        [{ type: "query.addFilter", queryId: "users", filter: { field: "id", operator: "eq", value: 1 } }],
    ]
    for (const tail of invalid) assert.equal(edit([...above, ...tail]), undefined, JSON.stringify(tail))
    assert.equal(edit([addQuery(totals), add(amount), remove("amount")]), undefined)
    assert.equal(edit([move("list")]), undefined)
    assert.equal(edit([add({ ...table, id: "extra" }), remove("extra")]), undefined)
})

test("statistic display changes reuse validated bindings while axes and fields still require validation", () => {
    const before = workspaceDocumentSchema.parse(edit(above)?.document)
    const changed = (id: string, patch: object) => changedBindingQueries(workspaceDocumentSchema.parse({
        ...before, components: before.components.map((item) => item.id === id ? { ...item, ...patch } : item),
    }), before)
    for (const id of ["amount", "trend"]) {
        assert.throws(() => changed(id, { valueFormat: { format: "currency" } }))
        assert.deepEqual(changed(id, { fieldLabels: [{ field: "amount", label: "金额" }] }), new Set())
    }
    assert.throws(() => changed("trend", { xFormat: { format: "date" } }))
    assert.deepEqual(changed("trend", { chartType: "bar" }), new Set())
    assert.deepEqual(changed("trend", { yField: "times" }), new Set(["daily"]))
    assert.deepEqual(changed("amount", { field: "times" }), new Set(["totals"]))
})

test("layout is a replayable presentation change, not a changed query binding", () => {
    const weight = (nodeId: string, weight: number | string | null) => ({ type: "layout.patch", nodeId, changes: { weight } })
    const first = workspaceDocumentSchema.parse(edit(above)?.document)
    const ops = [weight("times", 27), weight("amount", 73), move("times", "amount")]
    const change = edit(ops, first)!
    const next = workspaceDocumentSchema.parse(change.document)
    assert.ok(matchesEdit(first, next, change.target))
    assert.deepEqual(changedBindingQueries(next, first), new Set())
    assert.deepEqual(next.components, first.components)
    assert.deepEqual(next.layout?.children.slice(0, 2), [
        { type: "component", componentId: "times", weight: 27 },
        { type: "component", componentId: "amount", weight: 73 },
    ])
    const summary = describeVersionChanges(first, next).join(" ")
    assert.match(summary, /布局|权重/)
    assert.match(summary, /顺序|移动/)
    const reset = edit([weight("amount", null), weight("times", null), move("amount", "times")], next)
    assert.ok(reset)
    assert.deepEqual(layoutRoot(reset.document), layoutRoot(first))
    assert.equal(edit([...ops, weight("times", "50vw")], first), undefined)
    assert.equal(edit([...ops, { ...weight("times", 2), style: "position:absolute" }], first), undefined)
    assert.equal(edit([weight("missing", 1)], first), undefined)
    assert.equal(edit([{ type: "layout.update", componentId: "amount", width: "half" }], first), undefined)
    assert.equal(edit([{ type: "component.move", componentId: "amount" }], first), undefined)
    assert.ok(edit([addQuery(totals), add(amount), weight("amount", 2)]))
})

test("a top insertion can redundantly name the visible first component without crossing an edit scope", () => {
    const candidate = { placement: "start", operations: above }
    const before = structuredClone(candidate)
    const batch = prepareWorkspaceEdit(original, candidate)
    assert.ok(batch?.insertion)
    assert.deepEqual(batch.document.components.map(({ id }) => id), [amount.id, times.id, trend.id])
    assert.ok(matchesEdit(batch.insertion.base, batch.document, batch.target))
    assert.deepEqual(candidate, before)
    const plain = { placement: "start", operations: [addQuery(totals), add(amount), add(times), addQuery(daily), add(trend)] }
    assert.deepEqual(prepareWorkspaceEdit(original, plain)?.document, batch.document)
    assert.equal(prepareWorkspaceEdit(original, candidate, true), undefined)
    assert.equal(prepareWorkspaceEdit(original, { ...candidate, placement: "end" }), undefined)
    assert.equal(prepareWorkspaceEdit(original, { ...candidate, operations: [addQuery(totals), add(amount, "missing")] }), undefined)
})

test("filling a missing chart may not redirect an anchor by swapping display IDs", () => {
    const batch = (left: string, right: string, before: string, filled: boolean) => ({ placement: "start", operations: [
        addQuery(totals), addQuery(daily), add({ ...amount, id: left }), add({ ...times, id: right }),
        add({ ...amount, id: "other" }, before), ...(filled ? [add(trend)] : []),
    ] })
    const result = prepareWorkspaceEdit(null, batch("a", "b", "a", true), true)
    assert.ok(result)
    assert.equal(result.document.components[0]!.id, "other")
    assert.equal(prepareWorkspaceEdit(null, batch("a", "a", "a", true), true), undefined)
    assert.equal(prepareWorkspaceEdit(null, { operations: [addQuery(daily), add(trend), { type: "layout.patch", nodeId: "list", changes: { weight: 2 } }] }, true), undefined)
})

test("positioned additions can share visible queries without widening restricted insertions", () => {
    const current = workspaceDocumentSchema.parse(edit(above)?.document)
    const bars = { ...trend, chartType: "bar", id: "bars" }
    const another = { ...times, id: "again" }
    for (const placement of ["start", "end"]) {
        const candidate = { placement, operations: [add(bars), add(another)] }
        const before = structuredClone(candidate)
        const result = prepareWorkspaceEdit(current, candidate)
        assert.ok(result && !result.insertion)
        assert.deepEqual(result.document.queries, current.queries)
        assert.deepEqual(result.document.components, placement === "start" ? [bars, another, ...current.components]
            : [...current.components, bars, another])
        assert.ok(matchesEdit(current, result.document, result.target))
        assert.deepEqual(before, candidate)
        assert.equal(prepareWorkspaceEdit(current, candidate, true), undefined)
        for (const extra of [move("trend"), remove("trend"), { type: "layout.patch", nodeId: "list", changes: { weight: 2 } }]) {
            const batch = { placement, operations: [add(bars), extra] }
            const next = prepareWorkspaceEdit(current, batch)
            assert.ok(next && matchesEdit(current, next.document, next.target))
            assert.equal(prepareWorkspaceEdit(current, batch, true), undefined)
        }
        for (const extra of [remove("list"), add({ ...another, id: "dup" }, "list"), add({ ...trend, id: "bad", queryId: "missing" })]) {
            assert.equal(prepareWorkspaceEdit(current, { placement, operations: [add(bars), extra] }), undefined)
        }
    }
    const mixed = prepareWorkspaceEdit(current, { placement: "start", operations: [
        add(bars), addQuery({ ...totals, id: "more" }), add({ ...another, queryId: "more" }, bars.id),
    ] })
    assert.ok(mixed)
    assert.deepEqual(mixed.document.components.slice(0, 2).map((c) => c.id), ["again", "bars"])
    assert.ok(matchesEdit(current, mixed.document, mixed.target))
})

test("C06–07 positioned additions and existing edits replay atomically only against a fully visible document", () => {
    const rename = { type: "component.update", componentId: "list", changes: { title: "新标题" } }
    const before = structuredClone(original)
    for (const placement of ["start", "end"]) {
        const batch = { placement, operations: [rename, addQuery(totals), add(amount), add(times)] }
        const next = prepareWorkspaceEdit(original, batch)
        assert.ok(next && !next.insertion && matchesEdit(original, next.document, next.target))
        const updated = { ...original.components[0], title: rename.changes.title }
        assert.deepEqual(next.document.components, placement === "start" ? [amount, times, updated] : [updated, amount, times])
        assert.deepEqual(next.document.actions, original.actions)
        assert.deepEqual(next.document.queries[0], original.queries[0])
        assert.equal(prepareWorkspaceEdit(original, batch, true), undefined)
        assert.equal(prepareWorkspaceEdit(null, batch, true), undefined)
        assert.equal(prepareWorkspaceEdit(original, { ...batch, operations: [...batch.operations, remove("missing")] }), undefined)
    }
    assert.deepEqual(before, original)
    const current = workspaceDocumentSchema.parse(edit(above)?.document)
    for (const first of [remove("amount"), move("amount")]) {
        const next = prepareWorkspaceEdit(current, { placement: "start", operations: [first, add({ ...times, id: "added" })] })
        assert.ok(next && matchesEdit(current, next.document, next.target))
        assert.deepEqual(componentOrder(layoutRoot(next.document)).slice(0, 2), ["added", "times"])
    }
})
