import { applyLayout, componentOrder, layoutRoot } from "../../shared/workspace-layout.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { prepareWorkspaceEdit } from "../../server/workspaces/editing/workspace-edit.js"
import { changedBindingQueries } from "../../server/workspaces/bindings.js"
import { matchesEdit } from "../../server/workspaces/editing/operations.js"
import { describeVersionChanges } from "../../server/workspaces/version-changes.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"

const query = {
    id: "orders",
    datasourceId: randomUUID(),
    table: "orders",
    fields: ["id", "state"],
    identity: "id",
    operation: { id: "data.query", version: 2 } as const,
    sql: "SELECT id, state FROM orders WHERE state = :p0",
    parameters: {"p0":"paid"},
}
const list = {
    id: "list", type: "table", title: "订单", queryId: query.id,
    columns: [{ field: "id", label: "订单编号" }],
    controls: [{ id: "state", field: "state", valueType: "text", label: "状态", operator: "eq" }],
}
const card = (id: string) => ({ id, type: "count", title: "计数" + id, queryId: query.id })
const workspace = (components: object[]) => workspaceDocumentSchema.parse({
    version: 3, title: "订单统计", queries: [query], components,
})
const panel = { type: "panel", id: "billing", mode: "group", title: "支付", text: "仅限已付款" }
const leaf = (componentId: string, tab?: string) => ({ type: "component", componentId, ...(tab && { tab }) })
const layout = (...children: object[]) => ({ type: "container", id: "root", direction: "vertical", children })
const update = (root: object) => ({ type: "layout.replace", nodeId: "root", layout: root })

test("panel membership and removal are replayable presentation edits with stable bindings and visible history", () => {
    const before = workspace([list, card("total"), card("other")])
    const group = { ...panel, children: [leaf("list", "概览"), leaf("total", "总数")] }
    const result = prepareWorkspaceEdit(before, { operations: [update(layout(group, leaf("other")))] })
    assert.ok(result?.target.type === "structure")
    const grouped = workspaceDocumentSchema.parse(result.document)
    assert.ok(matchesEdit(before, grouped, result.target))
    assert.deepEqual(grouped.queries, before.queries)
    assert.deepEqual(changedBindingQueries(grouped, before), new Set())
    assert.match(describeVersionChanges(before, grouped).join(" "), /分组|布局/)
    const forged = structuredClone(grouped)
    forged.queries[0]!.parameters = { p0: "cancelled" }
    assert.ok(!matchesEdit(before, forged, result.target))
    assert.deepEqual(changedBindingQueries(forged, before), new Set([query.id]))

    const move = prepareWorkspaceEdit(grouped, { operations: [
        { type: "layout.move", nodeId: "list", parentId: "root", beforeId: "billing" },
    ] })
    assert.ok(move)
    const moved = workspaceDocumentSchema.parse(move.document)
    assert.ok(matchesEdit(grouped, moved, move.target))
    assert.deepEqual(moved.components, before.components)
    assert.deepEqual(moved.layout?.children[0], leaf("list"))
    assert.deepEqual(changedBindingQueries(moved, grouped), new Set())
    assert.match(describeVersionChanges(grouped, moved).join(" "), /分组|布局/)
    const flat = prepareWorkspaceEdit(moved, { operations: [update(layoutRoot(before))] })
    assert.ok(flat)
    assert.deepEqual(layoutRoot(flat.document), layoutRoot(before))
    assert.deepEqual(flat.document.components, before.components)
})

test("panels reject duplicate definitions, mixed tab membership, arbitrary markup options and a row-bound detail", () => {
    const before = workspace([list, card("total")])
    const valid = { ...panel, children: [leaf("list", "概览"), leaf("total", "总数")] }
    for (const children of [
        [{ ...panel, children: [leaf("list")] }, { ...panel, title: "另一个标题", children: [leaf("total")] }],
        [{ ...panel, children: [leaf("list", "概览"), leaf("total")] }],
        [{ ...panel, children: [leaf("list", "概览"), leaf("total", " ")] }],
        [{ ...valid, html: "<b>" }], [{ ...valid, mode: "overlay" }],
    ]) assert.throws(() => workspaceDocumentSchema.parse({ ...before, layout: layout(...children) }))
    const detail = { id: "row", type: "detail", title: "详情", queryId: query.id, rowFrom: { componentId: list.id, keyField: "id" } }
    assert.doesNotThrow(() => workspace([list, detail]))
    assert.throws(() => workspaceDocumentSchema.parse({
        ...workspace([list, detail]), layout: layout({ ...panel, children: [leaf("list"), leaf("row")] }),
    }))
})

test("neither consecutive cards nor panel membership force a particular width or pairing", () => {
    const base = workspace([card("first"), card("second"), card("outside"), card("third"), card("fourth")])
    const root = layoutRoot(base)
    assert.deepEqual(root.children, base.components.map(c => leaf(c.id)))
    const grouped = workspaceDocumentSchema.parse({ ...base, layout: layout(
        { ...panel, children: [
            { type: "container", id: "summary", direction: "horizontal", tab: "汇总", children: [
                { ...leaf("first"), weight: 73 }, { ...leaf("third"), weight: 27 },
            ] }, leaf("second", "单页"),
        ] },
        leaf("outside"), { ...panel, id: "other", children: [leaf("fourth")] },
    ) })
    assert.deepEqual(componentOrder(layoutRoot(grouped)), ["first", "third", "second", "outside", "fourth"])
})

test("one edit can change record presentation, form and page filter together, without changing query or accepting missing effects", () => {
    const before = workspace([list])
    const changes = {
        recordView: { kind: "kanban", groupField: "state", titleField: "id" },
        pageFilters: [{ ...list.controls[0], id: "page" }],
        form: { keyField: "id", operations: ["update"], updateEntry: "toolbar", fields: [{ field: "state" }] },
    }
    const updated = prepareWorkspaceEdit(before, { operations: [{ type: "component.update", componentId: "list", changes }] })
    assert.ok(updated)
    const result = workspaceDocumentSchema.parse(updated.document)
    assert.ok(matchesEdit(before, result, updated.target))
    const partial = workspace([{ ...list, ...changes, form: undefined }])
    assert.ok(!matchesEdit(before, partial, updated.target))
    result.queries[0]!.parameters = { p0: "cancelled" }
    assert.ok(!matchesEdit(before, result, updated.target))
})

test("layout can reposition whole panels, nested tab contents, or individual siblings without interleaving groups", () => {
    const rows = layoutRoot(workspaceDocumentSchema.parse({
        ...workspace([card("a"), card("outside"), card("otherTab"), card("b")]),
        layout: layout({ ...panel, children: [
            { type: "container", id: "summary", direction: "vertical", tab: "概览", children: [leaf("a"), leaf("b")] },
            leaf("otherTab", "其他"),
        ] }, leaf("outside")),
    }))
    const move = (nodeId: string, parentId: string, beforeId?: string) =>
        componentOrder(applyLayout(rows, { type: "layout.move", nodeId, parentId, beforeId }))
    assert.deepEqual(componentOrder(rows), ["a", "b", "otherTab", "outside"])
    assert.deepEqual(move("a", "summary"), ["b", "a", "otherTab", "outside"])
    assert.deepEqual(move("summary", "billing"), ["otherTab", "a", "b", "outside"])
    assert.deepEqual(move("outside", "root", "billing"), ["outside", "a", "b", "otherTab"])
    assert.deepEqual(move("billing", "root"), ["outside", "a", "b", "otherTab"])
})

test("assistant placement cannot silently split a panel without a visible change", () => {
    const before = workspaceDocumentSchema.parse({ ...workspace([list, card("a"), card("b")]),
        layout: layout({ ...panel, children: [leaf("list"), leaf("a")] }, leaf("b")),
    })
    const move = prepareWorkspaceEdit(before, { operations: [{ type: "layout.move", nodeId: "a", parentId: "root" }] })
    assert.ok(move)
    assert.deepEqual(componentOrder(layoutRoot(move.document)), ["list", "b", "a"])
    assert.deepEqual(move.document.components, before.components)
    assert.deepEqual(changedBindingQueries(move.document, before), new Set())
})
