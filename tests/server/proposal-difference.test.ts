import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { CorrectionMemory } from "../../server/ai/correction-memory.js"
import { ProposalStore } from "../../server/ai/proposal-store.js"
import { bindingFailureKey, compareProposals } from "../../server/ai/proposal-difference.js"
import { rejectedProposalInput } from "../../server/ai/turn-repair.js"
import type { BindingFeedback } from "../../server/ai/binding-feedback.js"
import type { Feedback } from "../../server/ai/validation-feedback.js"
import { assertDraft, scriptedReads, toolCall } from "../fixtures/assistant-input.js"

const id = randomUUID()
const read = toolCall("describe_dataset", { sourceId: id, tableName: "events" })
const components = [{ type: "table", id: "private_table", queryId: "q", title: "private_label" }]
const queries = [{ id: "q", datasourceId: id, sql: "SELECT state FROM events" }]
const call = (candidate: object) => ({ kind: "call" as const, tool: "propose_workspace", args: { mode: "create", candidate } })
const create = (width: number, title = "private_label") => toolCall("propose_workspace",{ create: {
    title, queries, components: [{ ...components[0], columns: [{ field: "state", width }] }],
} })
const path = ["candidate", "components", 0, "columns", 0, "width"]
const inspect = (revision: number) => toolCall("inspect_proposal", { items: [{ section: "changes" }], revision })
const fix = toolCall("repair_proposal", { revision: 3, edits: [{ op: "set", path, value: 120 }] })

test("the comparison distinguishes irrelevant changes from changes to a failing property, without claiming a pass", async () => {
    const trial = scriptedReads(id, [read, create(5), create(5, "private_title"), create(10, "private_title"), inspect(3), fix])
    const doc = assertDraft(await trial.run())
    assert.partialDeepStrictEqual(doc.components[0], { columns: [{ width: 120 }] })
    assert.partialDeepStrictEqual(trial.requests[3], { proposalDiff: {
        fromRevision: 1, sameDiagnostics: true, total: 1, overlapping: 0, changes: [{ path: ["candidate", "title"], change: "changed" }],
    } })
    assert.partialDeepStrictEqual(trial.requests[4], { proposalDiff: {
        fromRevision: 2, sameDiagnostics: true, total: 1, overlapping: 1, changes: [{ path, change: "changed" }],
    } })
    assert.partialDeepStrictEqual(trial.requests[3], { correctionMemory: [{ method: "resubmit",
        delta: { fromRevision: 1, areas: ["other"], stillReported: 1 } }] })
    assert.partialDeepStrictEqual(trial.requests[4], { correctionMemory: [{ method: "resubmit",
        delta: { fromRevision: 2, areas: ["components"], stillReported: 1 } }] })
    assert.partialDeepStrictEqual(trial.requests[5], { proposalInspection: { pages: [{ section: "changes", details: [{ path, change: "changed" }] }] } })
    assert.doesNotMatch(JSON.stringify(trial.requests), /private_/)
})

test("even a large change list only returns structural paths and no private payload or arbitrary record keys", () => {
    const raw = (tag: string) => call({ components: Array.from({ length: 20 }, (_, i) => ({
        title: tag + i, script: { source: tag }, [tag]: { label: tag }, defaultValue: tag,
        controls: [{ field: tag, label: tag }],
    })), queries: [{ sql: tag, parameters: { [tag]: tag, title: tag } }] })
    const diff = compareProposals({ original: raw("sensitive_before"), revision: 1, validation: [] }, raw("sensitive_after"), [])!
    assert.ok(diff.summary.more && diff.summary.total === diff.entries.length)
    assert.ok(diff.entries.length > diff.summary.changes.length)
    assert.deepEqual(diff.comparison, { fromRevision: 1, areas: ["components", "queries"] })
    assert.doesNotMatch(JSON.stringify(diff), /sensitive|parameters|source|defaultValue|script/)
    const next = raw("sensitive_after")
    const same = compareProposals({ original: next, revision: 2, validation: [] }, structuredClone(next), [])!
    assert.equal(same.summary.total, 0)
    assert.deepEqual(same.comparison.areas, [])
})

test("a local correction can expose a different failure and a resubmission can return to an old one across a probe", async () => {
    const local = toolCall("repair_proposal", { revision: 1, edits: [{ op: "set", path, value: 900 }] })
    const probe = toolCall("validate_query", { sourceId: id, sql: "SELECT COUNT(*) FROM events" })
    const trial = scriptedReads(id, [read, create(5), local, probe, create(5), fix])
    assertDraft(await trial.run())
    const latest = { method: "local", status: "failed", code: "too_big",
        delta: { fromRevision: 1, areas: ["components"], newlyReported: 1, notReported: 1 } }
    assert.partialDeepStrictEqual(trial.requests[3], { correctionMemory: [latest, { code: "too_small", status: "unverified" }] })
    assert.partialDeepStrictEqual(trial.requests[4], { correctionMemory: [latest, { tool: "validate_query", probe: true }] })
    assert.partialDeepStrictEqual(trial.requests[5], { correctionMemory: [
        { method: "resubmit", code: "too_small", status: "failed", attempts: 2, cached: 1, repeated: 1,
            delta: { fromRevision: 2, areas: ["components"], returned: 1, notReported: 1 } },
        { tool: "validate_query", probe: true }, { code: "too_big", status: "unverified" },
    ] })
    assert.doesNotMatch(JSON.stringify(trial.requests), /private_|fixed|resolved/)
})

test("a repeat of an unchanged rejected proposal reports the same check with no edits", async () => {
    const local = toolCall("repair_proposal", { ...fix.args, revision: 2 })
    const trial = scriptedReads(id, [read, create(5), create(5), local])
    assertDraft(await trial.run())
    assert.partialDeepStrictEqual(trial.requests[3], { correctionMemory: [
        { method: "resubmit", attempts: 2, cached: 1, repeated: 1, delta: { areas: [], stillReported: 1 } },
    ] })
})

test("layout diagnoses at one slot remain distinct and only the latest comparable rejection projects changes", () => {
    const memory = new CorrectionMemory()
    const store = new ProposalStore()
    const shared: Feedback = { code: "too_small", stage: "contract", path, reason: "private_label" }
    const reject = (kind: "duplicate" | "unknown", mode = "create") => {
        const leaf = { type: "component", componentId: "private_" + kind }
        const step = call({ layout: { children: [leaf] }, private_key: kind })
        step.args.mode = mode
        const issues: Feedback[] = [{ code: "custom", stage: "contract",
            path: ["candidate", "layout", "children", 0, "componentId"], reason: "private_message",
            constraint: { layout: { kind } } }, shared]
        store.reject(step, issues)
        const { revision, difference } = store.active!
        memory.reject(step.tool, issues, { proposal: { revision, comparison: difference?.comparison } })
        return memory.context()!
    }
    assert.equal(reject("duplicate")[0]!.delta, undefined)
    const changed = reject("unknown")
    assert.deepEqual(changed[0]?.delta, { fromRevision: 1, areas: ["layout", "other"], newlyReported: 1, stillReported: 1, notReported: 1 })
    assert.equal(changed[0]?.layoutKind, "unknown")
    assert.equal(changed.find(item => item.status === "unverified")?.layoutKind, "duplicate")
    assert.ok(changed.some(item => item.code === shared.code && item.status === "failed"))
    const current = reject("duplicate")
    assert.deepEqual(current[0]?.delta, { fromRevision: 2, areas: ["layout", "other"], returned: 1, stillReported: 1, notReported: 1 })
    assert.ok(current.slice(1).every(item => !item.delta))
    assert.equal(current.find(item => item.layoutKind === "unknown")?.status, "unverified")
    assert.doesNotMatch(JSON.stringify(current), /private_/)
    current[0]!.delta!.areas.pop()
    assert.deepEqual(memory.context()![0]!.delta!.areas, ["layout", "other"])
    delete current[0]!.delta
    assert.deepEqual(memory.context(Buffer.byteLength(JSON.stringify([current[0]]))), [current[0]])
    assert.equal(reject("unknown", "replace")[0]?.delta, undefined)
    assert.equal(reject("duplicate", "replace")[0]?.delta?.newlyReported, 1)
    memory.passed("propose_workspace")
    store.clear()
    assert.ok(memory.context()!.every(item => !item.delta))
    assert.equal(reject("unknown", "replace")[0]?.delta, undefined)
    assert.equal(reject("duplicate", "replace")[0]?.delta?.newlyReported, 1)
    memory.passed("propose_workspace")
    assert.ok(memory.context()!.every(item => !item.delta))
})

test("differences belong to adjacent failures of the same proposal scope only", () => {
    const store = new ProposalStore()
    const proposed = call({title:"private_label",queries, components:[{ ...components[0],columns:[{field:"state",width:10}]}]})
    const step = { ...proposed, stage: { index: 2, groups: [["a"], ["b"], ["c"]] } }
    store.reject(proposed, [])
    store.reject(call({title:"private_label",queries, components:[{ ...components[0],columns:[{field:"state",width:11}]}]}), [])
    assert.ok(store.active?.difference)
    store.clear()
    store.reject(proposed, [])
    assert.equal(store.active?.difference, undefined)
    store.reject(step, [])
    assert.equal(store.active?.difference, undefined)
    store.reject({ ...step, args: { ...step.args, mode: "replace" } }, [])
    assert.equal(store.active?.difference, undefined)
    store.clear()
    assert.equal(store.active, undefined)
})

function binding(binding: BindingFeedback, path: Feedback["path"] = ["candidate", "components", 0, "queryId"]): Feedback {
    return { path, code: "invalid_binding", stage: "binding", reason: "private_reason", constraint: { binding } }
}

test("binding memory compares public rules and original positions without retaining query details", () => {
    const memory = new CorrectionMemory()
    let revision = 0
    function reject(kind: BindingFeedback["kind"], componentIndex: number, queryIndex: number) {
        const failure = binding({ kind, componentIndex, queryIndex, consumers: [0, 1, 2],
            query: { index: 1, shape: "rows", consumers: [0, 1, 2], outputs: [{ field: "private_alias" }] } })
        const comparison = revision ? { fromRevision: revision, areas: [] } : undefined
        memory.reject("propose_workspace", [failure], { proposal: { revision: ++revision, comparison } })
        return memory.context()!
    }
    reject("count_aggregate", 0, 1)
    const second = reject("unknown_query", 0, 1)
    assert.partialDeepStrictEqual(second, [
        { bindingKind: "unknown_query", componentIndex: 0, queryIndex: 1, attempts: 1, delta: { newlyReported: 1, notReported: 1 } },
        { bindingKind: "count_aggregate", status: "unverified" },
    ])
    assert.equal(reject("unknown_query", 1, 1)[0]?.delta?.newlyReported, 1)
    assert.equal(reject("unknown_query", 1, 0)[0]?.delta?.newlyReported, 1)
    const again = reject("count_aggregate", 0, 1)
    assert.equal(again[0]?.delta?.returned, 1)
    assert.doesNotMatch(JSON.stringify(again), /private_|outputs|consumers|shape/)
    const invalid = reject("private_kind" as BindingFeedback["kind"], 2, 3)[0]!
    assert.ok(!invalid.bindingKind && invalid.componentIndex === undefined && invalid.queryIndex === undefined)
    const unsafe = reject("output_field", -1, Infinity)[0]!
    assert.ok(unsafe.componentIndex === undefined && unsafe.queryIndex === undefined)
})

test("a repeated count binding follows the actual SQL across resubmissions without treating labels as progress", async () => {
    const count = (sql: string, title = "记录") => toolCall("propose_workspace",{create:{ title, queries: [{ id: "q", datasourceId: id, sql }],
        components: [{ id: "n", type: "count", title, queryId: "q" }] }})
    const initial = "SELECT COUNT(id) AS n FROM events"
    const trial = scriptedReads(id, [read, count(initial), count(initial, "总数"), count("SELECT SUM(amount) AS n FROM events"),
        count("SELECT id FROM events")])
    assertDraft(await trial.run())
    assert.partialDeepStrictEqual(trial.requests[3], {
        correctionMemory: [{ bindingKind: "count_aggregate", componentIndex: 0, queryIndex: 0, repeated: 1, attempts: 2 }],
        proposalDiff: { overlapping: 0, total: 2 },
    })
    assert.partialDeepStrictEqual(trial.requests[4], {
        correctionMemory: [{ bindingKind: "count_aggregate", attempts: 3, repeated: 1, changed: 1, delta: { stillReported: 1 } }],
        proposalDiff: { overlapping: 0, related: 1, changes: [{ path: ["candidate", "queries", 0, "sql"] }] },
    })
})

test("a shared query's consumers contribute binding changes but unrelated SQL and presentation cannot renew the failure", () => {
    const issue = binding({ kind: "output_field", componentIndex: 0, queryIndex: 0, consumers: [0, 1] },
        ["candidate", "components", 0, "field"])
    const shared = (field: string, title: string, other: string, selected = "q", type = "metric") => call({ title,
        queries: [...queries, { id: "unrelated", sql: other }],
        components: [{ type, queryId: selected, field: "private_bad", title },
            { type: "detail", title, queryId: "q", sections: [{ fields: [{ field, label: title }] }] },
            { type: "table", queryId: "unrelated", columns: [{ field: title }] }] })
    const original = shared("state", "before", "first")
    const retitled = shared("state", "after", "second")
    const current = shared("private_changed", "after", "second")
    const key = bindingFailureKey(original, issue)
    assert.ok(key)
    assert.equal(key, bindingFailureKey(retitled, issue))
    assert.notEqual(key, bindingFailureKey(current, issue))
    assert.notEqual(key, bindingFailureKey(shared("state", "before", "first", "q", "count"), issue))
    assert.notEqual(key, bindingFailureKey(shared("state", "before", "first", "unrelated"), issue))
    const before = { original, revision: 1, validation: [issue] }
    assert.equal(compareProposals(before, retitled, [issue])?.summary.related, undefined)
    const difference = compareProposals(before, current, [issue])!
    assert.equal(difference.summary.related, 1)
    assert.deepEqual(difference.summary.changes[0]?.path, ["candidate", "components", 1, "sections", 0, "fields", 0, "field"])
    assert.doesNotMatch(JSON.stringify(difference), /private_|before|after|first|second/)
})

test("a control failure cannot hide another issue's SQL parameters or rejected field", () => {
    const issues: Feedback[] = [
        { code: "control_field", reason: "", path: ["candidate", "components", 0, "controls", 0, "field"] },
        { code: "invalid_type", reason: "", path: ["candidate", "components", 0, "columns", 0, "width"] },
        { code: "sql_invalid", stage: "analysis", reason: "", path: ["candidate", "queries", 1, "sql"] },
    ]
    function input(title = "sample", width = 2, parameter = 2, field = "x") {
        return rejectedProposalInput(call({ title, components: [{ ...components[0], title, controls: [{ field, operator: "eq" }],
            columns: [{ field: "state", width }] }], queries: [...queries,
                { id: "other", sql: "SELECT id FROM events WHERE id > :min", parameters: { min: parameter } },
                { id: "unrelated", sql: title }] }), issues)
    }
    assert.deepEqual(input(), input("retitled"))
    assert.notDeepEqual(input(), input("sample", 3))
    assert.notDeepEqual(input(), input("sample", 2, 4))
    assert.notDeepEqual(input(), input("sample", 2, 2, "z"))
})

test("missing and duplicate queries compare the other submitted IDs and operation positions remain local", () => {
    const query = (id: string) => ({ id, sql: "private_sql" })
    const candidate = (id: string) => call({ queries: [query(id), query("q")], components: [{ type: "metric", queryId: "missing" }] })
    const a = candidate("q"), b = candidate("another")
    for (const issue of [binding({ kind: "unknown_query" }), binding({ kind: "duplicate_query" }, ["candidate", "queries", 1, "id"])]) {
        assert.ok(bindingFailureKey(a, issue))
        assert.notEqual(bindingFailureKey(a, issue), bindingFailureKey(b, issue))
    }
    const edit = (operator: string, sql: string, other: string) => {
        const step = call({ operations: [
            { type: "query.add", query: { id: "q", sql } }, { type: "workspace.rename", title: other },
            { type: "component.add", component: { type: "table", queryId: "q", title: other,
                controls: [{ field: "private_bad", operator, label: other }, { field: other, operator: "eq" }] } },
        ] })
        step.args.mode = "operations"
        return step
    }
    const issue = binding({ kind: "control_field", queryIndex: 0, componentIndex: 2 },
        ["candidate", "operations", 2, "component", "controls", 0, "field"])
    const key = bindingFailureKey(edit("eq", "private_sql", "before"), issue)
    assert.ok(key)
    assert.equal(key, bindingFailureKey(edit("eq", "private_sql", "after"), issue))
    assert.notEqual(key, bindingFailureKey(edit("contains", "private_sql", "before"), issue))
    assert.notEqual(key, bindingFailureKey(edit("eq", "private_new", "before"), issue))
})
