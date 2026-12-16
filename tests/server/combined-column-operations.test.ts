import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { checkDraft } from "../../server/ai/draft-validation.js"
import { matchesPlan } from "../../server/ai/edit-result.js"
import { prepareWorkspaceEdit } from "../../server/ai/workspace-edit.js"
import { redactFilters } from "../../server/ai/workspace-filter-values.js"
import { applyOperations, matchesEdit } from "../../server/workspaces/editing/operations.js"
import { workspaceOperationsSchema } from "../../server/workspaces/editing/schemas/operations.js"
import { workspaceV2DocumentSchema } from "../../shared/schemas/workspace.js"

const datasourceId = randomUUID()
const query = { id: "q", datasourceId, table: "orders", fields: ["id", "state", "name"] }
const displayPlan = { version: 1, rules: [{
    id: "flag", when: { op: "text.eq", input: { op: "cell" }, expected: "private-match" },
    then: { op: "literal", value: "private-label" },
}] }
const list = {
    id: "list", title: "订单", type: "table", queryId: query.id, columns: [
        { field: "id", hidden: true }, { field: "state", label: "状态", hint: "private-hint", displayPlan },
        { field: "name", width: 180 },
    ],
}
const card = { id: "total", type: "count", queryId: query.id, title: "笔数" }
const before = workspaceV2DocumentSchema.parse({ version: 2, title: "订单", queries: [query], components: [list, card] })
const columns = [{ field: "state", width: 200 }, { field: "id", label: "编号" }]
const control = { id: "status", label: "状态", field: "state", valueType: "text", operator: "eq" }
const recordView = { kind: "cards", titleField: "name" }
const patch = { type: "table.columns" as const, componentId: list.id, columns }
const update = (changes: object, componentId = list.id) => ({ type: "component.update", componentId, changes })
const sources = (filter = true) => new Map([[datasourceId, {
    engine: "sqlite" as const, primaryKeyTables: [],
    tables: [{ name: query.table, columns: query.fields.map(name => ({ name, type: name === "id" ? "INTEGER" : "TEXT" })) }],
    access: { tables: [{ name: query.table, columns: [{ name: "state", filter }] }] },
}]])

test("column edits compose with structural updates and replay exactly, preserving private presentation and hidden fields", () => {
    const changes = { controls: [control], recordView }
    const baseline = structuredClone(before)
    const expected = workspaceV2DocumentSchema.parse({
        ...before, components: [{ ...list, ...changes, columns: [
            { ...list.columns[0], label: "编号" }, { ...list.columns[1], width: 200 }, list.columns[2],
        ] }, card],
    })
    for (const operations of [[patch, update(changes)], [update(changes), patch], [update({ ...changes, columns })]]) {
        const edit = prepareWorkspaceEdit(before, { operations })
        assert.ok(edit?.target.type === "structure")
        assert.deepEqual(edit.document, expected)
        assert.ok(matchesEdit(before, expected, edit.target))
        assert.ok(matchesPlan(before, expected, { actions: [
            { kind: "update", targetId: "list", aspect: "columns" },
            { kind: "update", targetId: "list", aspect: "controls" },
            { kind: "update", targetId: "list", aspect: "recordView" },
        ] }))
        assert.ok(!matchesPlan(before, expected, { actions: [{ kind: "update", targetId: "list", aspect: "columns" }] }))
        const forged = structuredClone(expected)
        forged.queries[0]!.fields.push("extra")
        assert.equal(matchesEdit(before, forged, edit.target), false)
        assert.equal(edit.document.version, 2)
        const edited = edit.document.components[0]!
        assert.equal(edited.type, "table")
        edited.controls![0]!.field = "name"
        assert.equal(matchesEdit(before, edit.document, edit.target), false, "the replay target cannot alias a changed control")
        assert.equal(prepareWorkspaceEdit(before, { operations }, true), undefined)
    }
    assert.deepEqual(before, baseline)
})

test("single column target survives, private display plans cannot be introduced or replaced in either syntax", () => {
    const single = prepareWorkspaceEdit(before, { operations: [patch] })
    assert.equal(single?.target.type, "table.columns")
    assert.ok(single && matchesEdit(before, single.document, single.target))
    const forged = workspaceV2DocumentSchema.parse(single.document)
    const table = forged.components[0]!
    assert.equal(table.type, "table")
    table.columns![1]!.displayPlan!.rules[0]!.id = "other"
    assert.equal(matchesEdit(before, forged, single.target), false)
    for (const extra of [{ displayPlan }, { style: "color:red" }, { transforms: [] }]) {
        const injected = [{ field: "name", width: 220, ...extra }]
        for (const operation of [{ ...patch, columns: injected }, update({ columns: injected })]) {
            assert.equal(workspaceOperationsSchema.safeParse({ operations: [update({ recordView }), operation] }).success, false)
        }
    }
})

test("field appends require the standalone evidence path even if the combined batch would otherwise be valid", () => {
    const standalone = workspaceV2DocumentSchema.parse({ ...before, components: [list] })
    const append = { ...patch, columns: [{ field: "extra", width: 200 }], appendFields: ["extra"] }
    const combined = [append, update({ recordView })]
    const single = prepareWorkspaceEdit(standalone, { operations: [append] })
    assert.deepEqual(single?.target, { type: "table.columns", componentId: list.id, appendFields: ["extra"] })
    const shared = prepareWorkspaceEdit(before, { operations: [append] })
    assert.ok(shared && matchesEdit(before, shared.document, shared.target))
    const [table, count] = workspaceV2DocumentSchema.parse(shared.document).components
    assert.ok(table?.type === "table" && count?.type === "count")
    assert.equal(table.queryId, query.id)
    assert.deepEqual(table.columns?.find(c => c.field === "state")?.displayPlan, displayPlan)
    assert.deepEqual(shared.document.queries.find(q => q.id === count.queryId)?.fields, query.fields)
    assert.deepEqual(shared.document.queries.find(q => q.id === table.queryId)?.fields, [...query.fields, "extra"])
    for (const operations of [combined, [...combined].reverse(), [patch, append], [update({ appendFields: ["extra"] })]]) {
        assert.equal(workspaceOperationsSchema.safeParse({ operations }).success, false)
        assert.equal(prepareWorkspaceEdit(standalone, { operations }), undefined)
    }
    assert.equal(applyOperations(standalone, [append, patch]), undefined)
    assert.deepEqual(standalone.queries[0]!.fields, query.fields)
})

test("mixed edits stay on projected table fields and cannot hide the final visible column", () => {
    const missing = [{ field: "extra", label: "扩展列" }]
    for (const invalid of [
        { ...patch, columns: missing }, update({ columns: missing }), update({ columns }, card.id),
        update({ controls: [control] }, card.id), { ...patch, columns: [columns[0], columns[0]] },
    ]) assert.equal(prepareWorkspaceEdit(before, { operations: [update({ recordView }), invalid] }), undefined)
    const hidden = update({ columns: [{ field: "name", hidden: true }, { field: "state", hidden: true }] })
    const draft = prepareWorkspaceEdit(before, { operations: [patch, hidden] })
    assert.equal(workspaceV2DocumentSchema.safeParse(draft?.document).success, false)
})

test("combined controls undergo live binding checks and retain protected default ownership", () => {
    const request = { instruction: "修改列宽和筛选控件" }
    const redacted = redactFilters(before)
    const edit = prepareWorkspaceEdit(redacted.current, { operations: [patch, update({ controls: [control] })] })
    assert.ok(edit)
    const validate = (filter: boolean) => checkDraft(edit.document, redacted, sources(filter), request, undefined, undefined, edit.target)
    const allowed = validate(true)
    assert.ok("document" in allowed, JSON.stringify(allowed))
    const denied = validate(false)
    assert.ok("issues" in denied && denied.issues[0]?.code === "invalid_binding")
    const protectedTable = { ...list, controls: [{ ...control, defaultValue: "private-default" }] }
    const protectedDraft = redactFilters(workspaceV2DocumentSchema.parse({ ...before, components: [protectedTable, card] }))
    const table = protectedDraft.current?.components[0]
    assert.ok(table?.type === "table" && "controls" in table && table.controls?.length)
    const masked = table.controls[0]!
    assert.notEqual(masked.defaultValue, "private-default")
    for (const controls of [null, [], [{ ...masked, field: "name" }]]) {
        const changed = prepareWorkspaceEdit(protectedDraft.current, { operations: [patch, update({ controls })] })
        assert.ok(changed)
        assert.ok("issues" in checkDraft(changed.document, protectedDraft, sources(), request, undefined, undefined, changed.target))
    }
})

test("clearing ordinary controls never silently detaches a dependent count", () => {
    const table = { ...list, controls: [control] }
    const count = { ...card, filtersFrom: { tableId: list.id, controlIds: [control.id] } }
    for (const controls of [[], null]) {
        const operations = [patch, update({ controls })]
        const current = workspaceV2DocumentSchema.parse({ ...before, components: [table, card] })
        const changed = prepareWorkspaceEdit(current, { operations })
        const cleared = workspaceV2DocumentSchema.parse(changed?.document)
        assert.equal("controls" in cleared.components[0]!, false)
        const linked = workspaceV2DocumentSchema.parse({ ...before, components: [table, count] })
        const broken = prepareWorkspaceEdit(linked, { operations })
        assert.equal(workspaceV2DocumentSchema.safeParse(broken?.document).success, false)
    }
})
