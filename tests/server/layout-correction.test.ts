import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { ProposalStore } from "../../server/ai/proposal-store.js"
import { layoutFailureInput } from "../../server/ai/layout-correction.js"
import { layoutDiagnosis } from "../../shared/workspace-layout.js"
import { submittedLayoutSchema } from "../../server/ai/schemas/proposal-correction.js"
import { assertDraft, scriptedReads, toolCall } from "../fixtures/assistant-input.js"

const id = randomUUID()
const read = toolCall("describe_dataset", { sourceId: id, tableName: "events" })
const components = ["private_a", "private_b", "private_c"].map(id => ({ type: "table", id, queryId: "q", title: id }))
const queries = [{ id: "q", datasourceId: id, sql: "SELECT id, state FROM events" }]
const box = (...children: object[]) => ({ type: "container", id: "private_root", direction: "horizontal", children })
const leaf = (index: number) => ({ type: "component", componentId: components[index]?.id ?? "private_unknown" })
const a = leaf(0), b = leaf(1), c = leaf(2)
const proposal = (layout: object, items: object[] = components) => toolCall("propose_workspace", { create: { title: "测试", layout, components: items, queries } })
const repair = (revision: number, ...edits: object[]) => toolCall("repair_proposal", { revision, edits })
const children = ["candidate", "layout", "children"]
const remove = (index: number) => ({ op: "remove", path: [...children, index] })
const place = (componentIndex: number, index?: number) => ({ op: "place_component", componentIndex,
    path: index === undefined ? children : [...children, index, "componentId"] })
const inspect = (section: string, revision: number) => toolCall("inspect_proposal", { revision, items: [{ section }] })

test("a shared control conflict names both submitted positions without exposing labels or default values", async () => {
    const filter = { id: "shared", field: "state", label: "never_echo_name", operator: "eq" }
    const one = { ...components[0], pageFilters: [filter] }
    const two = { ...components[1], pageFilters: [{ ...filter, label: "never_echo_other", operator: "contains" }] }
    const trial = scriptedReads(id, [read, proposal(box(a, b), [one, two]),
        proposal(box(a, b), [one, { ...components[1], pageFilters: [{ ref: "shared", field: "state" }] }])])
    const blocks = await trial.run()
    assert.partialDeepStrictEqual(trial.requests[2], { validation: [{
        path: ["candidate", "components", 1, "pageFilters", 0, "id"],
        constraint: { pageFilter: { kind: "conflict", relatedPath: ["candidate", "components", 0, "pageFilters", 0],
            properties: ["label", "operator"] } },
    }] })
    assert.doesNotMatch(JSON.stringify(trial.requests[2]), /never_echo/)
    assert.equal(assertDraft(blocks).components.length, 2)
})

test("dependent detail reports one group, and layout plus filter correction preserves the table's actual controls", async () => {
    const pageFilters = [{ id: "stateFilter", field: "state", operator: "eq", label: "状态" },
        { id: "idFilter", field: "id", operator: "eq", label: "标识" }]
    const detail = { type: "detail", id: "row", queryId: "q", title: "详情", rowFrom: { componentId: "private_a", keyField: "id" },
        pageFilters: pageFilters.map(({ id, field }) => ({ ref: id, field })) }
    const bad = toolCall("propose_workspace", { create: { title: "查看记录",
        layout: box(a, { type: "component", componentId: "row" }), queries, components: [{ ...components[0], pageFilters }, detail] } })
    const path = ["candidate", "components", 1, "pageFilters"]
    const trial = scriptedReads(id, [read, bad, repair(1, remove(1), { op: "remove", path })])
    const blocks = await trial.run()
    assert.partialDeepStrictEqual(trial.requests[2], { editable: [path], validation: [
        { constraint: { layout: { kind: "non_independent" } } },
        { path, constraint: { pageFilter: { kind: "dependent", indices: [0, 1] } } },
    ] })
    const doc = assertDraft(blocks)
    assert.partialDeepStrictEqual(doc.components[0], { pageFilters })
    assert.partialDeepStrictEqual(doc.components[1], { rowFrom: detail.rowFrom })
    const row = doc.components[1]
    assert.ok(row?.type === "detail" && !row.pageFilters)
})

test("the model can repair one misplaced reference preserving weight and sibling configuration, or replace the proposal", async () => {
    for (const ref of [a, leaf(9)]) {
        const wrong = proposal(box(a, { ...ref, weight: 3 }, c))
        const correct = box(a, { ...b, weight: 3 }, c)
        for (const actions of [[repair(1, place(1, 1))], [inspect("layout", 1), repair(1, place(1, 1))], [proposal(correct)]]) {
            const trial = scriptedReads(id, [read, wrong, ...actions])
            const doc = assertDraft(await trial.run())
            assert.deepEqual(doc.layout, correct)
            assert.equal(doc.components.length, 3)
            assert.partialDeepStrictEqual(trial.requests[2], { layoutEdits: [remove(1), place(1, 1)] })
            const suggestedRepair = { revision: 1, edits: [place(1, 1)] }
            assert.partialDeepStrictEqual(trial.requests[2], { suggestedRepair,
                repairImpact: { submitted: { components: 3, queries: 1 }, localAreas: ["layout"], layoutCheck: "clear",
                    site: { group: { direction: "horizontal" }, childCount: 3 } } })
            if (actions.length > 1) assert.partialDeepStrictEqual(trial.requests[3], { suggestedRepair })
            for (const name of ["inspect_proposal", "repair_proposal", "list_workspace_capabilities", "propose_workspace"])
                assert.ok(trial.contracts[2]?.includes(name), name)
            assert.doesNotMatch(JSON.stringify(trial.requests), /private_/)
        }
    }
})

test("missing leaves can be appended in model-selected order, duplicate or empty elements removed and container IDs corrected", async () => {
    const valid = box(a, b, c)
    for (const [wrong, patch] of [
        [box(a), repair(1, place(1), place(2))],
        [box(a, b, b, c), repair(1, remove(2))],
        [box(a, b, { ...box(), id: "private_empty" }, c), repair(1, remove(2))],
        [{ ...valid, id: a.componentId }, repair(1, { op: "set", path: ["candidate", "layout", "id"], value: valid.id })],
    ] as const) {
        const trial = scriptedReads(id, [read, proposal(wrong), patch])
        assert.deepEqual(assertDraft(await trial.run()).layout, valid)
        assert.doesNotMatch(JSON.stringify(trial.requests), /private_/)
    }
})

test("a repair cannot redirect a valid node or use an unoffered position, path, revision or component", async () => {
    const wrong = proposal(box(a, { ...a }, c))
    for (const patch of [repair(1, remove(0)), repair(1, place(2, 1)), repair(1, place(1, 0)), repair(1, place(1)),
        repair(1, remove(1), place(1, 1)), repair(1, place(1, 1), place(1, 1)), repair(2, place(1, 1)),
        repair(1, { op: "set", path: [...children, 1, "componentId"], value: b.componentId }),
        repair(1, { op: "remove", path: ["candidate", "components", 1] }),
        repair(1, { op: "place_component", path: ["candidate", "__proto__"], componentIndex: 1 })]) {
        const trial = scriptedReads(id, [read, wrong, patch, repair(1, place(1, 1))])
        assert.deepEqual(assertDraft(await trial.run()).layout, box(a, b, c))
        assert.partialDeepStrictEqual(trial.requests[3], { revision: 1 })
        assert.equal(trial.prepared.length, 1)
    }
})

test("compound faults get non-mutating options and a structural preview for each revision", () => {
    const store = new ProposalStore()
    const layout = { ...box(a, { ...a, weight: 3 }, { ...box(), id: "group_1" }, c), id: components[0]!.id }
    let call: Parameters<typeof store.reject>[0] = { kind: "call", tool: "propose_workspace",
        args: { mode: "create", candidate: { layout, components, queries } } }
    const input = structuredClone(layout)
    for (const [revision, kind, next, op] of [
        [1, "id_conflict", "duplicate", "set"], [2, "duplicate", "empty", "place_component"], [3, "empty", "clear", "remove"],
    ] as const) {
        const d = layoutDiagnosis(submittedLayoutSchema.parse(call.args.candidate))!
        assert.equal(d.layout.kind, kind)
        const prior = store.active?.suggestion?.suggestedRepair
        store.reject(call, [{ stage: "contract", code: "custom", path: ["candidate", ...d.path],
            reason: d.message, constraint: { layout: d.layout } }])
        if (prior) assert.throws(() => store.apply(prior))
        const current = store.active!
        assert.deepEqual(current.original, call)
        assert.partialDeepStrictEqual(current.suggestion, { layoutCheck: next, suggestedRepair: { revision, edits: [{ op }] } })
        assert.doesNotMatch(JSON.stringify(current.suggestion), /private_/)
        call = store.apply(current.suggestion!.suggestedRepair)
    }
    assert.deepEqual(layout, input)
    assert.deepEqual(submittedLayoutSchema.parse(call.args.candidate).layout, {
        ...box(a, { ...b, weight: 3 }, c), id: "group_2",
    })
})

test("ambiguous placements leave the choice open, while a misplaced tab can be removed in isolation", async () => {
    const trial = scriptedReads(id, [read, proposal(box(leaf(9), c)), proposal(box(a, b, c))])
    assertDraft(await trial.run())
    assert.equal(Object.hasOwn(trial.requests[2] as object, "suggestedRepair"), false)
    assert.partialDeepStrictEqual(trial.requests[2], { layoutEdits: [remove(0), place(0, 0), place(1, 0)],
        repairImpact: { site: { components: [{ index: 0, contract: "component.table" }, { index: 1, contract: "component.table" }] } } })
    const edit = { op: "remove", path: [...children, 1, "tab"] }
    const tabs = scriptedReads(id, [read, proposal(box(a, { ...b, tab: "private_tab" }, c)), repair(1, edit)])
    assert.deepEqual(assertDraft(await tabs.run()).layout, box(a, b, c))
    assert.partialDeepStrictEqual(tabs.requests[2], { suggestedRepair: { revision: 1, edits: [edit] },
        repairImpact: { layoutCheck: "clear", site: { kind: "tab_group" } } })
    assert.doesNotMatch(JSON.stringify(tabs.requests), /private_/)
})

test("root and tab order failures show their own group without guessing a tab label", async () => {
    const root = scriptedReads(id, [read, proposal({ ...box(a, b, c), tab: "private_tab" }), proposal(box(a, b, c))])
    assertDraft(await root.run())
    assert.partialDeepStrictEqual(root.requests[2], { repairImpact: { site: { kind: "root_tab", childCount: 3,
        group: { direction: "horizontal" } } }, suggestedRepair: { revision: 1, edits: [{ op: "remove", path: ["candidate", "layout", "tab"] }] } })
    const panel = { type: "panel", id: "private_group", mode: "group", title: "private_title",
        children: [a, b, c].map((leaf, i) => ({ ...leaf, tab: i === 1 ? "private_y" : "private_x" })) }
    const tabs = scriptedReads(id, [read, proposal(box(panel)), proposal(box(a, b, c))])
    assertDraft(await tabs.run())
    assert.partialDeepStrictEqual(tabs.requests[2], { repairImpact: { site: { kind: "tab_order", childCount: 3,
        group: { type: "panel" } } } })
    assert.doesNotMatch(JSON.stringify(tabs.requests[2]), /suggestedRepair|private_/)
})

test("a local change still undergoes the entire layout check and the next decision sees exactly what changed", async () => {
    const wrong = proposal(box(a, a, c))
    const trial = scriptedReads(id, [read, wrong, repair(1, remove(1)), inspect("changes", 2), repair(2, place(1))])
    assert.deepEqual(assertDraft(await trial.run()).layout, box(a, c, b))
    assert.partialDeepStrictEqual(trial.requests[3], { revision: 2, layoutEdits: [place(1)],
        validation: [{ constraint: { layout: { kind: "missing", missingComponentIndices: [1] } } }],
        proposalDiff: { fromRevision: 1, sameDiagnostics: false, total: 2 },
    })
    assert.partialDeepStrictEqual(trial.requests[4], { revision: 2, proposalInspection: { pages: [{ section: "changes", total: 2 }] } })
    assert.doesNotMatch(JSON.stringify(trial.requests), /private_/)
})

test("structural failure comparison includes related nodes without letting style changes renew a failure", () => {
    const rejected = (layout: object) => {
        const args = { mode: "create", candidate: { components, layout } }
        const call = { kind: "call" as const, tool: "propose_workspace", args }
        const d = layoutDiagnosis(submittedLayoutSchema.parse(args.candidate))!
        const issue = { path: ["candidate", ...d.path], code: "custom", reason: d.message,
            constraint: { layout: d.layout }, stage: "contract" as const }
        return { call, issue, key: layoutFailureInput(call, issue) }
    }
    const { call, issue, key } = rejected(box(a, a, c))
    assert.ok(key)
    assert.deepEqual(key, rejected(box(a, { ...a, weight: 4 }, c)).key)
    assert.notDeepEqual(key, rejected(box(a, a, b)).key)
    const store = new ProposalStore()
    store.reject(call, [{ ...issue, path: issue.path.slice(0, -1) }])
    assert.equal(store.active?.layout, undefined)
    store.reject({ ...call, stage: { index: 1, from: "r1" } }, [issue])
    assert.equal(store.active?.layout, undefined)
    store.reject(call, [issue], false, false)
    assert.equal(store.active?.layout, undefined)
    assert.equal(store.active?.suggestion, undefined)
    assert.equal(store.active?.difference, undefined)
})

test("deep diagnostics do not offer an unusable path or grant an edit on the truncated parent", async () => {
    for (const depth of [7, 8]) {
        let node: object = { ...a, tab: "private_tab" }
        for (let level = 1; level < depth; level++) node = { ...box(node), id: "private_group" + level }
        const trial = scriptedReads(id, [read, proposal(box(node, b, c)), proposal(box(a, b, c))])
        assertDraft(await trial.run())
        const feedback = trial.requests[2] as { editable: unknown[]; validation: { path: unknown[] }[] }
        assert.deepEqual(feedback.editable, [])
        assert.partialDeepStrictEqual(feedback, { correctionMemory: [{ path: [...feedback.validation[0]!.path.slice(0, 15), "*"] }] })
        assert.equal(feedback.validation[0]?.path.at(-1), depth === 7 ? "tab" : "*")
        assert.ok(!Object.hasOwn(feedback.validation[0]!, "provided"))
        assert.ok(!trial.contracts[2]?.includes("repair_proposal"))
        assert.ok(trial.contracts[2]?.includes("propose_workspace"))
        assert.doesNotMatch(JSON.stringify(feedback), /private_/)
    }
})

test("two rejected replacements sharing a leaf still depend on their target region and violated rule", () => {
    function key(nodeId: string, kind: "duplicate" | "unknown", first: object) {
        const operation = { type: "layout.replace", nodeId, layout: box(first, a) }
        const args = { mode: "operations", candidate: { operations: [operation] } }
        return layoutFailureInput({ kind: "call", tool: "propose_workspace", args }, {
            code: "invalid_document", reason: "", constraint: { layout: { kind } },
            path: ["candidate", "operations", 0, "layout", "children", 1, "componentId"],
        })
    }
    const original = key("first", "duplicate", a)
    assert.ok(original)
    assert.deepEqual(original, key("first", "duplicate", { ...a, weight: 2 }))
    assert.notDeepEqual(original, key("second", "unknown", c))
    assert.notDeepEqual(original, key("second", "duplicate", a))
})
