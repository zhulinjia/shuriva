import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { ProposalStore } from "../../server/ai/proposal-store.js"
import type { Call, Turn } from "../../server/ai/turn-state.js"
import type { Feedback } from "../../server/ai/validation-feedback.js"
import { assertDraft, scriptedReads, toolCall, proposalDocument } from "../fixtures/assistant-input.js"

const sourceId = randomUUID()
const read = toolCall("describe_dataset", { sourceId, tableName: "events" })
const id = "private_table"
const missing = "private_total"
const table = { type: "table", id, title: "private_title", queryId: "q" }
const count = { type: "count", id, title: "private_count", queryId: "q" }
const layout = { type: "container", id: "private_root", direction: "vertical",
    children: [id, missing].map(componentId => ({ type: "component", componentId, weight: 3 })) }
const query = { id: "q", datasourceId: sourceId, sql: "SELECT id, state FROM events" }
const candidate = { title: "测试", version: 3, queries: [query], components: [table, count] }
const proposal = (document: object, extra = {}) => toolCall("propose_workspace", { create: proposalDocument(document), ...extra })
const rename = { op: "rename_component", option: 0 }
const repair = { revision: 1, edits: [rename] }
const local = toolCall("repair_proposal", repair)
const issue: Feedback = { code: "custom", stage: "contract", path: ["candidate", "components", 1, "id"], reason: "",
    constraint: { layout: { kind: "duplicate_component", componentIndex: 1, relatedPath: ["components", 0, "id"] } } }

test("the rejected duplicate identifies both positions and allows an explicit rename of an unreferenced new component", async () => {
    const trial = scriptedReads(sourceId, [read, proposal(candidate), local])
    const doc = assertDraft(await trial.run())
    assert.equal(doc.components[0]?.id, id)
    assert.notEqual(doc.components[1]?.id, id)
    assert.equal(doc.components[1]?.type, "count")
    assert.partialDeepStrictEqual(trial.requests[2], {
        validation: [{ path: issue.path, constraint: issue.constraint }],
        componentConflicts: [{ componentIndices: [0, 1], references: [], totalReferences: 0 }],
        componentRenames: [{ option: 0, componentIndex: 1 }], suggestedRepair: repair, repairImpact: { localAreas: ["components"] },
    })
    assert.doesNotMatch(JSON.stringify(trial.requests[2]), /private_/)
    for (const name of ["repair_proposal", "inspect_proposal", "propose_workspace", "list_workspace_capabilities"])
        assert.ok(trial.contracts[2]?.includes(name))
})

const resolved = { ...candidate, layout, components: [table, { ...count, id: missing }] }

test("a layout reference requires explicit resolution before a duplicate can use the missing id", async () => {
    const trial = scriptedReads(sourceId, [read, proposal({ ...candidate, layout }), local, proposal(resolved)])
    const doc = assertDraft(await trial.run())
    assert.deepEqual(doc.components.map(c => c.id), [id, missing])
    assert.deepEqual(doc.layout, layout)
    assert.partialDeepStrictEqual(trial.requests[2], { componentConflicts: [{ componentIndices: [0, 1], totalReferences: 2,
        references: [["candidate", "layout", "children", 0, "componentId"], ["candidate", "layout", "children", 1, "componentId"]] }] })
    assert.ok(!trial.contracts[2]?.includes("repair_proposal"))
    assert.ok(!Object.hasOwn(trial.requests[2]!, "componentRenames"))
    assert.partialDeepStrictEqual(trial.requests[3], { validation: [
        { code: "unavailable_tool", path: ["tool"] },
        { path: issue.path, constraint: issue.constraint },
    ] })
    assert.doesNotMatch(JSON.stringify(trial.requests.slice(2)), /private_/)
})

test("a corrected query can expose a duplicate on the next revision and both fixes survive full validation", async () => {
    const broken = { ...candidate, layout, queries: [{ ...query, sql: "SELECT nonexistent FROM events" }] }
    const sql = toolCall("repair_proposal", { revision: 1, edits: [
        { op: "set", path: ["candidate", "queries", 0, "sql"], value: query.sql },
    ] })
    const trial = scriptedReads(sourceId, [read, proposal(broken), sql, proposal(resolved)])
    const doc = assertDraft(await trial.run())
    assert.equal(doc.queries[0]?.sql, query.sql)
    assert.deepEqual(doc.components.map(c => c.id), [id, missing])
    assert.deepEqual(doc.layout, layout)
    assert.partialDeepStrictEqual(trial.requests[2], { revision: 1, validation: [{ path: ["candidate", "queries", 0, "sql"] }] })
    assert.partialDeepStrictEqual(trial.requests[3], { revision: 2, validation: [{ path: issue.path, constraint: issue.constraint }],
        componentConflicts: [{ componentIndices: [0, 1], totalReferences: 2 }] })
    assert.ok(!Object.hasOwn(trial.requests[3]!, "componentRenames"))
})

test("ambiguous ownership provides indexed diagnostics and permits complete resubmission without rerouting", async () => {
    const ambiguous = { ...candidate, layout, components: [table, { ...table }] }
    const fixed = { ...ambiguous, components: [table, { ...table, id: missing }] }
    const trial = scriptedReads(sourceId, [read, proposal(ambiguous), proposal(fixed)])
    assert.deepEqual(assertDraft(await trial.run()).layout, layout)
    assert.partialDeepStrictEqual(trial.requests[2], { componentConflicts: [{ totalReferences: 2 }] })
    assert.ok(!trial.contracts[2]?.includes("repair_proposal"))
    assert.ok(trial.contracts[2]?.includes("propose_workspace"))
    assert.doesNotMatch(JSON.stringify(trial.requests[2]), /private_/)
})

test("private, staged, protected and non-current revisions cannot be renamed or supply a raw id", () => {
    const store = new ProposalStore()
    const original: Call = { kind: "call", tool: "propose_workspace", args: { mode: "create", candidate } }
    const input = structuredClone(original)
    store.reject(original, [issue])
    for (const edits of [[rename, rename], [{ ...rename, option: 1 }], [{ ...rename, value: "other" }],
        [{ op: "set", path: issue.path, value: "other" }]]) assert.throws(() => store.apply({ revision: 1, edits }))
    assert.throws(() => store.apply({ ...repair, revision: 0 }))
    for (const turn of [{ privateContext: true }, { privateTask: true }, { targetId: id },
        { pendingTransforms: [{ componentId: id, field: "state" }] }])
        assert.throws(() => store.apply(repair, [], turn as Turn))
    assert.deepEqual(original, input)
    assert.ok(!Object.hasOwn(store.context(true, false)!, "componentRenames"))
    assert.ok(!Object.hasOwn(store.context(false)!, "componentConflicts"))
    assert.doesNotThrow(() => store.apply(repair))
    for (const other of [
        { ...original, stage: { index: 0 } },
        { ...original, args: { ...original.args, pendingTransforms: [{ componentId: id, field: "state" }] } },
        { ...original, args: { ...original.args, mode: "replace" } },
        { ...original, args: { mode: "create", candidate: { ...candidate, actions: [{ trigger: { componentId: id } }] } } },
        { ...original, args: { mode: "create", candidate: { ...candidate, components: [table, { ...count, transforms: [] }] } } },
    ]) {
        store.reject(other, [issue])
        assert.deepEqual(store.active?.renames, [])
        assert.throws(() => store.apply(repair))
    }
    store.reject(original, [issue], false, false)
    assert.ok(!Object.hasOwn(store.context()!, "componentConflicts"))
    store.reject(original, [{ ...issue, path: ["candidate", "components", 0, "id"] }])
    assert.deepEqual(store.active?.renames, [])
    store.clear()
    assert.throws(() => store.apply(repair))
})
