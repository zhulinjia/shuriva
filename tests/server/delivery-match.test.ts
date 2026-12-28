import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import type { CandidateBlock } from "../../server/ai/candidate-validation.js"
import { deliveryFacts, hasProof, proofOf, type DeliveryFact } from "../../server/ai/delivery-facts.js"
import { matchTarget } from "../../server/ai/delivery-match.js"
import { reviewDraft } from "../../server/ai/delivery-review.js"
import { TurnBudget } from "../../server/ai/model-budget.js"
import { deliveryTargetSchema, type DeliveryTarget } from "../../server/ai/schemas/delivery-target.js"
import { deliveredProgress } from "../../server/ai/task-delivery.js"
import { TurnFailures } from "../../server/ai/turn-failures.js"
import type { Call, Turn } from "../../server/ai/turn-state.js"
import { queryOperation, workspaceDocumentSchema, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { tableCurrencies } from "../../shared/schemas/workspace-blocks/table-format.js"
import { formatCellText } from "../../src/components/workspace-blocks/table/cells/format-value.js"

const fields = ["code", "state", "name", "amount", "units"]
const query = { id: "dataset", table: "inventory", datasourceId: randomUUID(), operation: queryOperation, fields,
    sql: "SELECT code, state, name, amount, units FROM inventory" }
const table = { id: "catalog", type: "table", queryId: query.id, title: "private-title" }
const control = { id: "local", label: "private-label", field: "code", operator: "contains", valueType: "text" }
const dictionary = [{ value: "private-1", label: "private-first", color: "gold" },
    { value: "private-2", label: "private-second", color: "blue" }]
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

test("only actual displayed layout slots and effective mappings can prove field targets", () => {
    const recordView = { kind: "cards", titleField: "name", statusField: "state", emphasis: ["amount"],
        sections: [{ columns: 2, title: "private-section", fields: ["units"] }] }
    const map = facts(makeTable({ recordView, columns: [{ field: "state", dictionary }, { field: "code", dictionary }] }))
    const title = { ...base, kind: "column", field: "name", role: "title" } as const
    assert.equal(matchTarget(title, map).refs.length, 1)
    assert.equal(matchTarget({ ...title, role: "status" }, map).issue, "review_role_mismatch")
    assert.equal(matchTarget({ ...title, role: "section", field: "units" }, map).refs.length, 1)
    assert.equal(matchTarget({ ...title, field: "code" }, map).issue, "review_field_mismatch")
    assert.equal(matchTarget({ ...base, kind: "recordSections", minEntries: 2 }, map).issue, "review_incomplete")
    assert.equal(matchTarget({ ...state, kind: "dictionary", role: "status", minEntries: 2 }, map).refs.length, 1)
    assert.equal(matchTarget({ ...state, kind: "color", colors: "distinct" }, map).refs.length, 1)
    const composite = matchTarget({ ...state, kind: "dictionary", colors: "distinct" }, map)
    assert.deepEqual(composite.refs.map(ref => map.get(ref)?.kind), ["dictionary", "color"])
    const masked = facts(makeTable({ recordView, columns: [{ field: "state", dictionary, format: "maskedPhone" }] }))
    assert.equal(matchTarget({ ...state, kind: "dictionary" }, masked).refs.length, 0)
    assert.equal(matchTarget({ ...state, kind: "color" }, masked).refs.length, 0)
})

test("column review uses only active format options and distinguishes layout changes from display changes", () => {
    const before = makeTable({ columns: [
        { field: "code", format: "datetimeMinute", timeZone: "local" },
        { field: "amount", format: "currency", scale: "cents" },
    ] })
    const after = makeTable({ columns: [
        { field: "code", format: "datetimeMinute", timeZone: "Asia/Shanghai", currency: "USD", precision: 4, hint: "private-hint" },
        { field: "state", format: "date" },
        { field: "name", format: "currency", currency: "JPY" },
        { field: "amount", format: "currency", currency: "CNY", scale: "cents", precision: 2, width: 205, label: "private-header" },
        { field: "units", format: "number", scale: "wan", precision: 0, timeZone: "UTC", group: "private-group" },
    ] })
    const columns = [...facts(after, { before }).values()].filter(f => f.kind === "column")
    const column = (field: string) => columns.find(f => f.field === field)!
    assert.deepEqual(column("code").display, { format: "datetimeMinute", timeZone: "Asia/Shanghai" })
    assert.equal(column("code").displayChanged, true)
    assert.deepEqual(column("state").display, { format: "date", timeZone: "UTC" })
    assert.deepEqual(column("name").display, { format: "currency", currency: "JPY", scale: "unit", precision: 0 })
    assert.deepEqual(column("amount").display, { format: "currency", currency: "CNY", scale: "cents", precision: 2 })
    assert.equal(column("amount").change, "changed")
    assert.equal(column("amount").displayChanged, false)
    assert.deepEqual(column("units").display, { format: "number", scale: "wan", precision: 0 })
    assert.doesNotMatch(JSON.stringify(columns), /local|USD|width/)
    assert.deepEqual(proofOf(column("code")), { kind: "column", componentId: table.id, field: "code" })
})

test("currency evidence agrees with rendered precision without exposing renderer metadata", () => {
    for (const currency of tableCurrencies) {
        for (const precision of [undefined, 0, 3]) {
            const display = { format: "currency", currency, precision } as const
            const after = makeTable({ columns: [{ field: "amount", ...display }] })
            const column = [...facts(after).values()].find(f => f.kind === "column" && f.field === "amount")
            const digits = /\.(\d+)$/.exec(formatCellText("1", display))?.[1]?.length ?? 0
            if (precision !== undefined) assert.equal(digits, precision)
            assert.deepEqual(column?.display, { format: "currency", currency, scale: "unit", precision: digits })
        }
    }
})

test("a display check only accepts visible columns with verifiable format evidence for the declared intent", () => {
    const target = { ...state, kind: "column", check: "display" } as const
    assert.ok(deliveryTargetSchema.safeParse(target).success)
    for (const patch of [{ kind: "query" }, { intent: "removed" }, { check: "width" }]) {
        const parsed = deliveryTargetSchema.safeParse({ ...target, ...patch })
        assert.deepEqual(parsed.error?.issues[0]?.path, ["check"])
    }
    const before = makeTable({ columns: [{ field: "state", dictionary }] })
    assert.equal(matchTarget(target, facts(before)).issue, "review_incomplete")
    const after = makeTable({ columns: [{ field: "state", format: "date" }] })
    assert.equal(matchTarget({ ...target, intent: "added" }, facts(after)).refs.length, 1)
    assert.equal(matchTarget({ ...target, intent: "preserved" }, facts(after, { before: after })).refs.length, 1)
    // The previous value was mapped. Only the current format is verifiable.
    const map = facts(after, { before })
    assert.equal(matchTarget(target, map).refs.length, 1)
    assert.equal(matchTarget({ ...target, intent: "changed" }, map).issue, "review_incomplete")
})

test("a single display edit checks the effective change even when a reviewer claims the width alone is sufficient", async () => {
    const width = { field: "state", width: 205, label: "private-header" }
    const target = { ...state, kind: "column", intent: "changed", check: "display" } as const
    const draft: CandidateBlock = { kind: "draft", mode: "edit", document: makeTable({ columns: [width] }) }
    const map = facts(draft.document, { before: makeTable() })
    const { check: _check, ...layoutTarget } = target
    const [ref] = matchTarget(layoutTarget, map).refs
    assert.ok(ref)
    assert.equal(matchTarget(target, map).issue, "review_incomplete")
    let reviews = 0
    const turn = {
        delivery: { goal: "edit", requirements: [{ id: "t1", requirement: "调整展示", proof: "column" }] },
        targets: [target], context: { surface: "edit", instruction: "调整展示" },
        candidates: { reportTargets: () => new Set([table.id]), recordForm: () => ({}), reviewBaseline: () => makeTable() },
        tools: { withinInput: () => true, resolve: (call: Call) => call },
        check() {}, scope: { assertStructureCurrent() {} }, options: {},
        signal: new AbortController().signal, budget: new TurnBudget(), failures: new TurnFailures(),
        model: { async request() {
            reviews++
            return { kind: "call", tool: "review_delivery", args: { decision: "deliver",
                items: [{ taskId: "t1", status: "completed", refs: [ref] }] } }
        } },
    } as unknown as Turn
    await reviewDraft(turn, { ...draft, document: makeTable({ columns: [{ ...width, format: "datetimeMinute" }] }) })
    assert.equal(reviews, 0)
    await reviewDraft(turn, draft)
    assert.equal(reviews, 2)
    assert.equal(deliveredProgress(turn, [draft])?.items[0]?.status, "in_progress")
})

test("replaced, masked, mapped and hidden columns cannot disclose or prove their fallback display", () => {
    const before = makeTable({ columns: fields.map(field => ({ field, format: "datetime", timeZone: "local" })) })
    const after = makeTable({
        transforms: [{ id: randomUUID(), version: 1, kind: "browser-js", target: "code", scope: "value", output: "text",
            digest: "x".repeat(43), bindingFingerprint: "y".repeat(43) }],
        columns: [
            { field: "code", format: "datetime", timeZone: "Asia/Shanghai" },
            { field: "state", format: "datetime", dictionary },
            { field: "name", format: "maskedPhone" },
            { field: "amount", format: "currency", hidden: true },
            { field: "units", format: "number", displayPlan: { version: 1, rules: [{ id: "check",
                when: { op: "text.eq", input: { op: "cell" }, expected: "private-match" },
                then: { op: "literal", value: "private-label" } }] } },
        ],
    })
    const target = { ...base, kind: "column", field: "amount", intent: "removed" } as const
    const map = facts(after, { before, targets: [target], selected: table.id })
    assert.equal(matchTarget(target, map).refs.length, 1)
    assert.doesNotMatch(JSON.stringify([...map.values()]), /display|timeZone|format|bindingFingerprint|digest|browser-js/)
})

test("restoration rechecks only the reviewed field settings without widening progress or diagnostics", async () => {
    const targets = [{ ...state, kind: "column" }, { ...base, taskId: "t2", kind: "column", field: "amount" }]
    const columns = [{ field: "state", format: "datetime", timeZone: "Asia/Shanghai" },
        { field: "amount", format: "currency", currency: "HKD", scale: "cents", precision: 1 }]
    const draft: CandidateBlock = { kind: "draft", mode: "edit", document: makeTable({ columns }) }
    const events: unknown[] = []
    const turn = {
        delivery: { goal: "edit", requirements: [{ id: "t1", requirement: "时间", proof: "column" },
            { id: "t2", requirement: "金额", proof: "column" }] },
        targets, context: { surface: "edit", instruction: "修改时间和金额格式" },
        candidates: { reportTargets: () => new Set([table.id]), recordForm: () => ({}), reviewBaseline: () => makeTable() },
        tools: { withinInput: () => true, resolve: (call: Call) => call },
        check() {}, scope: { assertStructureCurrent() {} }, options: { record: (event: unknown) => events.push(event) },
        signal: new AbortController().signal, budget: new TurnBudget(), failures: new TurnFailures(),
        model: { async request(context: unknown) {
            const { facts } = context as { facts: DeliveryFact[] }
            const items = targets.map(({ taskId, field }, index) => {
                const fact = facts.find(f => f.kind === "column" && f.field === field)!
                const { field: _field, ...settings } = columns[index]!
                assert.deepEqual(fact.display, settings)
                return { taskId, status: "completed", refs: [fact.ref] }
            })
            return { kind: "call", tool: "review_delivery", args: { decision: "deliver", items } }
        } },
    } as unknown as Turn
    await reviewDraft(turn, draft)
    const initial = deliveredProgress(turn, [draft])
    assert.deepEqual(initial?.items.map(i => i.status), ["completed", "completed"])
    draft.document = makeTable({ columns: [
        { ...columns[0], timeZone: "UTC" }, { ...columns[1], width: 250 }, { field: "code", hidden: true },
    ] })
    const restored = deliveredProgress(turn, [draft])
    assert.deepEqual(restored?.items.map(i => i.status), ["in_progress", "completed"])
    assert.equal(restored?.interrupted, true)
    assert.match(JSON.stringify(events), /review_stale/)
    assert.doesNotMatch(JSON.stringify({ events, initial, restored }), /display|timeZone|Asia|HKD|precision|cents/)
})

test("duplicate or missing dictionary colours cannot be made distinct by unrelated rules", () => {
    for (const color of ["gold", undefined]) {
        const map = facts(makeTable({ columns: [{ field: "state", dictionary: [dictionary[0], { ...dictionary[1], color }],
            rules: [{ when: [{ operator: "eq", value: "private-match" }], color: "red" }] }] }))
        assert.equal(matchTarget({ ...state, kind: "color", colors: "distinct" }, map).issue, "review_incomplete")
        assert.equal(matchTarget({ ...state, kind: "dictionary", minDistinct: 2 }, map).issue, "review_incomplete")
    }
    const plain = facts(makeTable({ columns: [{ field: "state", dictionary: dictionary.map(({ value, label }) => ({ value, label })) }] }))
    assert.equal(matchTarget({ ...state, kind: "dictionary", colors: "none" }, plain).refs.length, 1)
})

test("added, preserved and changed are checked per capability, including equally sized changed dictionaries", () => {
    const before = makeTable({ columns: [{ field: "state", dictionary }] })
    const after = makeTable({ columns: [{ field: "state", dictionary: dictionary.map(item => ({ ...item, label: item.label + "!" })) }],
        controls: [control] })
    const map = facts(after, { before })
    assert.equal(matchTarget({ ...state, kind: "dictionary", intent: "changed" }, map).refs.length, 1)
    assert.equal(matchTarget({ ...state, kind: "dictionary", intent: "preserved" }, map).issue, "review_intent_mismatch")
    assert.equal(matchTarget({ ...state, kind: "color", intent: "preserved" }, map).refs.length, 1)
    assert.equal(matchTarget({ ...state, kind: "color", intent: "added" }, map).issue, "review_intent_mismatch")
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

test("restored page filters and masked dictionaries cannot prove a selected edit or a removal", () => {
    const before = makeTable({ columns: [{ field: "state", dictionary }] })
    const after = makeTable({ pageFilters: [{ ...control, id: "private-page-control" }],
        columns: [{ field: "state", dictionary, format: "maskedPhone" }] })
    const removal = { ...state, kind: "dictionary", intent: "removed" } as const
    const selected = facts(after, { before, selected: table.id, targets: [removal] })
    assert.equal(matchTarget(removal, selected).refs.length, 0)
    assert.equal(matchTarget({ ...base, kind: "control", scope: "page", field: "code" }, selected).refs.length, 0)
    const stripped = makeTable()
    const target = { ...removal, queryId: query.id }
    assert.equal(matchTarget(target, facts(stripped, { before, targets: [target] })).refs.length, 1)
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
