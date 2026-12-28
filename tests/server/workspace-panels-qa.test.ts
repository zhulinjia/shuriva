import { compilePresentation } from "../../server/workspaces/editing/presentation-plan.js"
import { moveCell, panelOrder } from "../../shared/workspace-layout.js"
import { preflightEdit } from "../../server/workspaces/editing/edit-preflight.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { matchesPlan } from "../../server/ai/edit-result.js"
import type { EditPlan } from "../../server/workspaces/editing/schemas/edit-plan.js"
import { prepareWorkspaceEdit } from "../../server/workspaces/editing/workspace-edit.js"
import { changedBindingQueries } from "../../server/workspaces/bindings.js"
import { matchesEdit } from "../../server/workspaces/editing/operations.js"
import { describeVersionChanges } from "../../server/workspaces/version-changes.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { workspaceCells } from "../../src/app/community/workspaces/workspace-grid.js"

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
    version: 2, title: "订单统计", queries: [query], components,
})
const panel = { id: "billing", mode: "group", title: "支付", text: "仅限已付款", tab: "概览" }
const update = (componentId: string, panel: object | null) => ({ type: "component.update", componentId, changes: { panel } })
const plan = (...ids: string[]): EditPlan => ({ actions: ids.map(targetId => ({ kind: "update", aspect: "presentation", targetId })) })

test("panel membership and removal are replayable presentation edits with stable bindings and visible history", () => {
    const before = workspace([list, card("total"), card("other")])
    const result = prepareWorkspaceEdit(before, { operations: [update("list", panel), update("total", { ...panel, tab: "总数" })] })
    assert.ok(result?.target.type === "structure")
    const grouped = workspaceDocumentSchema.parse(result.document)
    assert.ok(matchesEdit(before, grouped, result.target))
    assert.ok(matchesPlan(before, grouped, plan("list", "total")))
    assert.ok(!matchesPlan(before, grouped, plan("list")))
    assert.deepEqual(grouped.queries, before.queries)
    assert.deepEqual(changedBindingQueries(grouped, before), new Set())
    assert.match(describeVersionChanges(before, grouped).join(" "), /分组/)
    const forged = structuredClone(grouped)
    forged.queries[0]!.parameters = { p0: "cancelled" }
    assert.ok(!matchesPlan(before, forged, plan("list", "total")))
    assert.deepEqual(changedBindingQueries(forged, before), new Set([query.id]))

    const move = prepareWorkspaceEdit(grouped, { operations: [update("list", null)] })
    assert.ok(move)
    const moved = workspaceDocumentSchema.parse(move.document)
    assert.ok(matchesPlan(grouped, moved, plan("list")))
    assert.deepEqual(moved.components[0], before.components[0])
    assert.deepEqual(moved.components[1], grouped.components[1])
    assert.deepEqual(changedBindingQueries(moved, grouped), new Set())
    assert.match(describeVersionChanges(grouped, moved).join(" "), /分组/)
    assert.deepEqual(prepareWorkspaceEdit(moved, { operations: [update("total", null)] })?.document, before)
})

test("panels reject inconsistent definitions, mixed tab membership, arbitrary markup options and a row-bound detail", () => {
    for (const patch of [{ title: "另一个标题" }, { mode: "drawer" }, { text: undefined }, { tab: undefined }, { tab: " " }, { html: "<b>" }]) {
        assert.throws(() => workspace([{ ...list, panel }, { ...card("total"), panel: { ...panel, ...patch } }]))
    }
    const detail = { id: "row", type: "detail", title: "详情", queryId: query.id, rowFrom: { componentId: list.id, keyField: "id" } }
    assert.doesNotThrow(() => workspace([list, detail]))
    assert.throws(() => workspace([list, { ...detail, panel }]))
})

test("automatic half widths only pair cards inside the same visible panel and tab", () => {
    const cells = workspaceCells(workspace([
        { ...card("first"), panel },
        { ...card("second"), panel: { ...panel, tab: "单页" } },
        card("outside"),
        { ...card("third"), panel },
        { ...card("fourth"), panel: { ...panel, id: "other" } },
    ]))
    const paired = cells.filter(cell => cell.span.includes("col-span-6")).map(cell => cell.component.id)
    assert.deepEqual(paired, ["first", "third"])
})

test("one edit can change record presentation, form and page filter together, without changing query or accepting missing effects", () => {
    const before = workspace([list])
    const targetId = "list"
    const actions: EditPlan = { actions: (["recordView", "pageFilters", "form"] as const).map(aspect => ({ kind: "update", targetId, aspect })) }
    const changes = {
        recordView: { kind: "kanban", groupField: "state", titleField: "id" },
        pageFilters: [{ ...list.controls[0], id: "page" }],
        form: { keyField: "id", operations: ["update"], updateEntry: "toolbar", fields: [{ field: "state" }] },
    }
    assert.equal(preflightEdit(before, actions), undefined)
    assert.ok(preflightEdit(before, { actions: [...actions.actions, actions.actions[0]!] }))
    const updated = prepareWorkspaceEdit(before, { operations: [{ type: "component.update", componentId: "list", changes }] })
    assert.ok(updated)
    const result = workspaceDocumentSchema.parse(updated.document)
    assert.ok(matchesPlan(before, result, actions))
    assert.ok(!matchesPlan(before, result, { actions: actions.actions.slice(0, 2) }))
    const partial = workspace([{ ...list, ...changes, form: undefined }])
    assert.ok(!matchesPlan(before, partial, actions))
    result.queries[0]!.parameters = { p0: "cancelled" }
    assert.ok(!matchesPlan(before, result, actions))
})

test("layout moves whole panels and tabs at boundaries and never interleaves groups", () => {
    const rows = panelOrder(workspace([
        { ...card("a"), panel }, card("outside"), { ...card("otherTab"), panel: { ...panel, tab: "其他" } },
        { ...card("b"), panel },
    ]).components)
    const ids = (items: typeof rows) => items.map(c => c.id)
    assert.deepEqual(ids(rows), ["a", "b", "otherTab", "outside"])
    assert.deepEqual(ids(moveCell(rows, 0, 1)), ["b", "a", "otherTab", "outside"])
    assert.deepEqual(ids(moveCell(rows, 1, 2)), ["otherTab", "a", "b", "outside"])
    assert.deepEqual(ids(moveCell(rows, 3, 2)), ["outside", "a", "b", "otherTab"])
    assert.deepEqual(ids(moveCell(rows, 2, 3)), ["outside", "a", "b", "otherTab"])
})

test("assistant placement cannot silently split a panel without a visible change", () => {
    const before = workspace([{ ...list, panel }, { ...card("a"), panel }, card("b")])
    const after = workspace([{ ...list, panel }, card("b"), { ...card("a"), panel }])
    assert.equal(compilePresentation(before, { actions: [{ kind: "place", targetId: "a", position: "end" }] })?.kind, "question")
    assert.ok(!matchesPlan(before, after, { actions: [{ kind: "move", targetId: "a" }] }))
})
