import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import type { CandidateBlock } from "../../server/ai/candidate-validation.js"
import { deliveryFacts, hasProof, proofOf } from "../../server/ai/delivery-facts.js"
import { matchTarget } from "../../server/ai/delivery-match.js"
import { deliveryTargetSchema, type DeliveryTarget } from "../../server/ai/schemas/delivery-target.js"
import { queryOperation, workspaceDocumentSchema, type WorkspaceDocument } from "../../shared/schemas/workspace.js"

const fields = ["code", "state", "name", "amount", "units"]
const query = { id: "dataset", table: "inventory", datasourceId: randomUUID(), operation: queryOperation, fields,
    sql: "SELECT code, state, name, amount, units FROM inventory" }
const table = { id: "catalog", type: "table", queryId: query.id, title: "private-title" }
const control = { id: "local", label: "private-label", field: "code", operator: "contains", valueType: "text" }
const base = { taskId: "t1", componentId: table.id }
const state = { ...base, field: "state" }
const makeTable = (settings: object = {}) => workspaceDocumentSchema.parse({
    version: 2, title: "目录", queries: [query], components: [{ ...table, ...settings }],
})
function facts(document: WorkspaceDocument, options: {
    before?: WorkspaceDocument
    targets?: DeliveryTarget[]
    selected?: string
    reuse?: CandidateBlock["reuse"]
} = {}) {
    const candidates: Parameters<typeof deliveryFacts>[0]["candidates"] = {
        reportTargets: draft => new Set(draft.document.components.filter(c => !options.selected || c.id === options.selected).map(c => c.id)),
        recordForm: component => ({ form: component.form, targeted: !!options.selected }),
        reviewBaseline: () => options.before,
    }
    const result = deliveryFacts({ candidates, targetId: options.selected }, { kind: "draft", mode: options.before ? "edit" : "create",
        document, reuse: options.reuse }, options.targets)
    const serialized = JSON.stringify(Array.from(result.values()))
    assert.doesNotMatch(serialized, /SELECT|private-|defaultValue|keyField|displayPlan|parameters/)
    return result
}

test("control targets require the correct input field, scope and operator, and never widen ambiguous targets", () => {
    const map = facts(makeTable({ controls: [control],
        pageFilters: [{ ...control, id: "global", operator: "eq", defaultValue: "private-filter" }] }))
    const target = { ...base, kind: "control", field: "code" } as const
    assert.equal(matchTarget(target, map).issue, "review_ambiguous")
    assert.equal(matchTarget({ ...target, field: undefined }, map).issue, "review_field_mismatch")
    assert.equal(matchTarget({ ...target, field: "name" }, map).issue, "review_field_mismatch")
    assert.equal(matchTarget({ ...target, controlId: "global", scope: "component" }, map).issue, "review_scope_mismatch")
    assert.equal(matchTarget({ ...target, scope: "page", operator: "contains" }, map).issue, "review_operator_mismatch")
    assert.equal(matchTarget({ ...target, queryId: "other" }, map).issue, "review_target_mismatch")
    assert.equal(matchTarget({ ...target, componentId: "other" }, map).issue, "review_target_mismatch")
    const [ref] = matchTarget({ ...target, scope: "component", operator: "contains" }, map).refs
    const proof = proofOf(map.get(ref!)!)
    assert.equal(hasProof(map, proof), true)
    assert.equal(hasProof(map, { ...proof, scope: "page" }), false)
    assert.equal(hasProof(map, { ...proof, operator: "eq" }), false)
    assert.ok(!deliveryTargetSchema.safeParse({ ...target, defaultValue: "private-filter" }).success)
})

test("only actual displayed layout slots can prove field targets", () => {
    const recordView = { kind: "cards", titleField: "name", statusField: "state", emphasis: ["amount"],
        sections: [{ columns: 2, title: "private-section", fields: ["units"] }] }
    const map = facts(makeTable({ recordView }))
    const title = { ...base, kind: "column", field: "name", role: "title" } as const
    assert.equal(matchTarget(title, map).refs.length, 1)
    assert.equal(matchTarget({ ...title, role: "status" }, map).issue, "review_role_mismatch")
    assert.equal(matchTarget({ ...title, role: "section", field: "units" }, map).refs.length, 1)
    assert.equal(matchTarget({ ...title, field: "code" }, map).issue, "review_field_mismatch")
    assert.equal(matchTarget({ ...base, kind: "recordSections", minEntries: 2 }, map).issue, "review_incomplete")
    assert.equal(matchTarget({ ...state, kind: "column", role: "status", check: "transform" }, map).issue, "review_incomplete")
    assert.equal(deliveryTargetSchema.safeParse({ ...state, kind: "column", check: "display" }).success, false)
    for (const kind of ["dictionary", "color"]) assert.equal(deliveryTargetSchema.safeParse({ ...state, kind }).success, false)
})

test("added, preserved and changed are checked per capability with no implied display conversion", () => {
    const before = makeTable({ columns: [{ field: "state", width: 150 }] })
    const after = makeTable({ columns: [{ field: "state", width: 160 }], controls: [control] })
    const map = facts(after, { before })
    assert.equal(matchTarget({ ...state, kind: "column", intent: "changed" }, map).refs.length, 1)
    assert.equal(matchTarget({ ...state, kind: "column", intent: "preserved" }, map).issue, "review_intent_mismatch")
    assert.equal(matchTarget({ ...state, kind: "column", check: "transform" }, map).refs.length, 0)
    assert.doesNotMatch(JSON.stringify([...map.values()]), /display|format|dictionary/)
    assert.equal(matchTarget({ ...base, kind: "control", field: "code", intent: "added" }, map).refs.length, 1)
    assert.equal(matchTarget({ ...base, kind: "query", intent: "preserved" }, map).refs.length, 1)
})

test("removal requires a matching previous capability, an explicit target, and a still visible owner", () => {
    const before = makeTable({ controls: [control] })
    const after = makeTable()
    const target = { ...base, kind: "control", field: "code", scope: "component", intent: "removed" } as const
    assert.equal(matchTarget(target, facts(after, { before })).refs.length, 0)
    const options = { before, targets: [target] }
    const removed = facts(after, options)
    const [ref] = matchTarget(target, removed).refs
    assert.equal(proofOf(removed.get(ref!)!).removed, true)
    assert.equal(matchTarget({ ...target, intent: "present" }, removed).refs.length, 0)
    assert.equal(matchTarget(target, facts(after, { ...options, before: after })).refs.length, 0)
    assert.equal(matchTarget(target, facts(before, options)).refs.length, 0)
    assert.equal(matchTarget(target, facts(after, { ...options, selected: "other" })).refs.length, 0)
    const rebound = makeTable({ controls: [{ ...control, id: "replacement" }] })
    assert.equal(matchTarget(target, facts(rebound, options)).refs.length, 0)
    const bound = { ...target, queryId: query.id }
    const retained = facts(after, { before, targets: [bound] })
    assert.equal(matchTarget(bound, retained).refs.length, 1)
    assert.equal(matchTarget({ ...bound, queryId: "wrong" }, retained).refs.length, 0)
    const replaced = workspaceDocumentSchema.parse({ ...before, queries: [{ ...query, id: "other" }],
        components: [{ ...table, queryId: "other", controls: [control] }] })
    assert.equal(matchTarget(bound, facts(after, { before: replaced, targets: [bound] })).refs.length, 0)
    const changed = workspaceDocumentSchema.parse({ ...after, queries: [{ ...query, id: "other" }],
        components: [{ ...table, queryId: "other" }] })
    assert.equal(matchTarget(bound, facts(changed, { before, targets: [bound] })).refs.length, 0)
})

test("restored page filters cannot prove a selected edit", () => {
    const before = makeTable()
    const after = makeTable({ pageFilters: [{ ...control, id: "private-page-control" }] })
    const selected = facts(after, { before, selected: table.id })
    assert.equal(matchTarget({ ...base, kind: "control", scope: "page", field: "code" }, selected).refs.length, 0)
})

test("borrowing a layout only proves the receiving component when the verified change took effect", () => {
    const view = { kind: "cards", titleField: "name" }
    const destination = { ...table, id: "dst" }
    const before = workspaceDocumentSchema.parse({ ...makeTable(), components: [{ ...table, recordView: view }, destination] })
    const after = workspaceDocumentSchema.parse({ ...before, components: [
        before.components[0], { ...destination, recordView: { ...view, titleField: "code" } },
    ] })
    const reuse = { kind: "borrow" as const, sourceId: table.id, targetId: "dst", fields: [{ from: "name", to: "code" }] }
    const target = { ...base, kind: "borrow", componentId: "dst", sourceId: table.id } as const
    assert.equal(matchTarget(target, facts(after, { before, reuse })).refs.length, 1)
    assert.equal(matchTarget(target, facts(after, { before: after, reuse })).refs.length, 0)
    assert.equal(matchTarget(target, facts(after, { before, reuse, selected: "dst" })).refs.length, 0)
})

test("a copy requires a server-verified source and target and cannot leak a sibling from a selected edit", () => {
    const before = makeTable()
    const after = workspaceDocumentSchema.parse({ ...before, queries: [query, { ...query, id: "q2" }],
        components: [table, { ...table, id: "new", queryId: "q2" }] })
    const reuse = { kind: "copy", sourceId: table.id, targetId: "new" } as const
    const target = { ...base, kind: "copy", componentId: "new", sourceId: table.id } as const
    const map = facts(after, { before, reuse })
    assert.equal(matchTarget(target, map).refs.length, 1)
    assert.equal(matchTarget({ ...target, sourceId: "other" }, map).refs.length, 0)
    assert.equal(matchTarget({ ...target, componentId: table.id }, map).refs.length, 0)
    assert.equal(matchTarget(target, facts(after, { before })).refs.length, 0)
    assert.equal(matchTarget(target, facts(after, { before: after, reuse })).refs.length, 0)
    const selected = facts(after, { before, reuse, selected: "new" })
    assert.equal(matchTarget(target, selected).refs.length, 0)
    assert.doesNotMatch(JSON.stringify([...selected.values()]), /catalog/)
})

test("chart axes, series and metric bindings stay distinct", () => {
    const document = workspaceDocumentSchema.parse({ ...makeTable(), components: [
        { ...table, type: "chart", chartType: "bar", xField: "name", yField: "amount", series: [{ field: "units" }] },
        { ...table, id: "summary", type: "metric", field: "units" },
    ] })
    const map = facts(document)
    const target = { ...base, kind: "chart", field: "amount", role: "y", chartType: "bar" } as const
    assert.equal(matchTarget(target, map).refs.length, 1)
    assert.equal(matchTarget({ ...target, role: "x" }, map).issue, "review_role_mismatch")
    assert.equal(matchTarget({ ...target, chartType: "pie" }, map).issue, "review_role_mismatch")
    assert.equal(matchTarget({ ...target, field: "units", role: "series" }, map).refs.length, 1)
    assert.equal(matchTarget({ ...base, kind: "metric", field: "units", componentId: "summary" }, map).refs.length, 1)
    assert.equal(matchTarget({ ...base, kind: "metric", field: "amount", componentId: "summary" }, map).refs.length, 0)
})
