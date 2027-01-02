import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { scriptedReads, assertDraft, toolCall } from "../fixtures/assistant-input.js"
import { ProposalStore } from "../../server/ai/proposal-store.js"
import { bindingIssues, fitBindingFeedback } from "../../server/ai/binding-feedback.js"
import { candidateIssues } from "../../server/ai/candidate-paths.js"
import { queryOperation, workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { bindReadInputs } from "../../server/ai/proposal-queries.js"
import { draftFeedback } from "../../server/ai/validation-feedback.js"
import type { Proposal } from "../../server/ai/schemas/workspace-tool-input.js"

const id = randomUUID()
const read = toolCall("describe_dataset", { sourceId: id, tableName: "events" })
const base = { id: "rows", datasourceId: id, sql: "SELECT id, state FROM events" }
const count = { id: "totals", datasourceId: id, sql: "SELECT COUNT(*) AS qty FROM events" }
const group = { id: "groups", datasourceId: id, sql: "SELECT state, COUNT(*) AS qty FROM events GROUP BY state" }
const card = { id: "private_card", title: "private_title", type: "count", queryId: "totals" }
const bar = { id: "private_chart", title: "private_bar", type: "chart", chartType: "bar", queryId: "groups", xField: "state", yField: "qty" }
const table = { id: "tbl", type: "table", title: "private_table", queryId: "rows" }
const draft = (components: object[], queries: object[]) => toolCall("propose_workspace", { create: { title: "test", components, queries } })
const select = (option = 0) => ({ op: "apply_binding", option })
const repair = (...edits: object[]) => toolCall("repair_proposal", { revision: 1, edits })

test("binding feedback reports hidden grouping without suggesting the first group as a total", async () => {
    const grouped = { ...count, sql: count.sql + " GROUP BY state" }
    const wrong = { ...table, queryId: grouped.id, columns: [{ field: "wrong", label: "组内数量" }] }
    const trial = scriptedReads(id, [read, draft([wrong, card], [grouped]), repair(select())])
    assert.partialDeepStrictEqual(assertDraft(await trial.run()).components, [{ columns: [{ field: "qty" }] }, card])
    assert.partialDeepStrictEqual(trial.requests[2], {
        validation: [{ constraint: { binding: { query: { shape: "grouped", unprojectedGrouping: true,
            outputs: [{ field: "qty", aggregate: "countRows" }] } } } }],
        bindingOptions: [{ change: "field", field: "qty" }],
    })
    const view = trial.requests[2] as { validation: unknown; bindingOptions: unknown }
    assert.doesNotMatch(JSON.stringify([view.validation, view.bindingOptions]), /state|metric/)
})

test("a generic aggregate, different scope or clipped scalar is not a row-count substitution", async () => {
    for (const sql of ["SELECT SUM(amount) AS qty FROM events", "SELECT COUNT(state) AS qty FROM events",
        count.sql + " WHERE id > 1", count.sql + " LIMIT 0", "SELECT COUNT(*) AS qty FROM (SELECT id FROM events) e"]) {
        const trial = scriptedReads(id, [read, draft([card], [{ ...count, sql }]), draft([{ ...card, queryId: "rows" }], [base])])
        assertDraft(await trial.run())
        assert.partialDeepStrictEqual(trial.requests[2], {
            validation: [{ constraint: { binding: { kind: "count_aggregate", query: { shape: "aggregate" } } } }],
        })
        assert.equal((trial.requests[2] as { bindingOptions?: object }).bindingOptions, undefined)
    }
})

test("an aggregate count can use a metric without changing shared query consumers, or choose a new proposal", async () => {
    const metric = { ...card, type: "metric", field: "qty" }
    const sibling = { ...metric, id: "other" }
    const wrong = draft([card, sibling], [count])
    for (const steps of [[repair(select())], [toolCall("list_workspace_capabilities", { contract: "component.metric" }), repair(select())],
        [draft([metric, sibling], [count])]]) {
        const trial = scriptedReads(id, [read, wrong, ...steps])
        const doc = assertDraft(await trial.run())
        assert.partialDeepStrictEqual(doc.components, [metric, sibling])
        assert.partialDeepStrictEqual(trial.requests[2], {
            validation: [{ constraint: { binding: { kind: "count_aggregate", componentIndex: 0, queryIndex: 0,
                consumers: [0, 1], query: { shape: "aggregate", outputs: [{ field: "qty", aggregate: "countRows" }] } } } }],
            bindingOptions: [{ change: "metric", field: "qty", option: 0 }], suggestedRepair: { revision: 1, edits: [select()] },
        })
        assert.doesNotMatch(JSON.stringify(trial.requests), /private_/)
        for (const name of ["repair_proposal", "propose_workspace", "list_workspace_capabilities"])
            assert.ok(trial.contracts[2]?.includes(name))
    }
})

test("an invalid reference can bind the only submitted candidate without dropping its query or controls", async () => {
    for (const controls of [undefined, [{ field: "state", operator: "eq" }]]) {
        const trial = scriptedReads(id, [read, draft([{ ...table, queryId: "private_missing", controls }], [base]), repair(select())])
        const doc = assertDraft(await trial.run())
        assert.equal(doc.queries.length, 1)
        assert.partialDeepStrictEqual(doc.components[0], { ...table, ...(controls && { controls }) })
        assert.partialDeepStrictEqual(trial.requests[2], { bindingOptions: [{ change: "query", queryIndex: 0 }] })
        assert.doesNotMatch(JSON.stringify(trial.requests), /private_missing/)
    }
})

test("a declared filter input can establish compatibility without being projected as an output", async () => {
    const query = { ...base, sql: "SELECT id FROM events", inputs: ["state"] }
    const controls = [{ field: "state", operator: "eq" }]
    const trial = scriptedReads(id, [read, draft([{ ...table, queryId: "missing", controls }], [query]), repair(select())])
    assert.partialDeepStrictEqual(assertDraft(await trial.run()).components[0], { ...table, controls })
    assert.partialDeepStrictEqual(trial.requests[2], { bindingOptions: [{ change: "query", queryIndex: 0 }] })
})

test("broken references take precedence over apparent orphans across the diagnostic window", async () => {
    const queries = Array.from({ length: 7 }, (_, i) => ({ ...base, id: "q" + i }))
    const tables = queries.map((q, i) => ({ ...table, id: "t" + i, queryId: q.id }))
    const invalid = tables.map(t => ({ ...t, queryId: "bad" }))
    const trial = scriptedReads(id, [read, draft(invalid, queries), draft(tables, queries)])
    assertDraft(await trial.run())
    const response = trial.requests[2] as { bindingOptions: { change: string }[] }
    assert.ok(response.bindingOptions.length && response.bindingOptions.every(o => o.change === "query"))
    assert.ok(!Object.hasOwn(response, "suggestedRepair"))
})

test("a replacement keeps submitted positions and cannot infer a move from the prior source", () => {
    const previous = workspaceDocumentSchema.parse({ version: 3, title: "test", components: [table],
        queries: [{ ...base, table: "events", operation: queryOperation, fields: ["id", "state"] }] })
    const foreign = randomUUID()
    const sources = new Map([[foreign, { engine: "sqlite" as const, primaryKeyTables: [],
        tables: [{ name: "events", kind: "table" as const, columns: [{ name: "id", type: "INTEGER" }, { name: "state", type: "TEXT" }] }] }]])
    const input: Proposal = { mode: "replace", candidate: { components: [table], queries: [{ ...base, id: "other", datasourceId: foreign }] } }
    const reads = bindReadInputs(input, sources)
    const issues = candidateIssues(input, { components: [{ id: "hidden" }, table] }, undefined, [0, 1].map(i => ({
        path: ["components", i, "queryId"], code: "invalid_document", message: "",
        diagnostic: { reason: "", code: "custom", stage: "contract", constraint: { binding: { kind: "unknown_query" } } },
    })))
    assert.deepEqual(issues.map(issue => issue.path), [["components"], ["components", 0, "queryId"]])
    const result = bindingIssues(input, reads.proposal, issues, sources, previous)
    assert.equal(result[0]?.diagnostic?.constraint?.binding?.componentIndex, undefined)
    assert.equal(result[1]?.diagnostic?.constraint?.binding?.ambiguousSource, true)
    assert.equal(result[1]?.diagnostic?.constraint?.binding?.alternatives, undefined)
    const added: Proposal = { ...input, candidate: { ...input.candidate, components: [{ ...table, id: "other_table" }] } }
    const addedIssues = bindingIssues(added, bindReadInputs(added, sources).proposal, issues, sources, previous)
    assert.equal(addedIssues[1]?.diagnostic?.constraint?.binding?.ambiguousSource, true)
    const open = bindingIssues({ ...input, mode: "create" }, reads.proposal, issues, sources)
    assert.equal(open[1]?.diagnostic?.constraint?.binding?.alternatives?.length, 1)
    const compact = fitBindingFeedback(open, Buffer.byteLength(JSON.stringify(open)) - 1)
    assert.deepEqual(compact[1]?.diagnostic?.constraint?.binding,
        { componentIndex: 0, kind: "unknown_query", moreAlternatives: true })
})

test("column and detail corrections preserve labels and omit fields used by sibling entries", async () => {
    const columns = [{ field: "id", label: "编号" }, { field: "wrong", label: "状态" }]
    const detail = { ...table, id: "detail", type: "detail", sections: [{ title: "概况", fields: columns }] }
    const trial = scriptedReads(id, [read, draft([{ ...table, columns }, detail], [base]), repair(select(), select(1))])
    const corrected = [columns[0], { field: "state", label: "状态" }]
    assert.partialDeepStrictEqual(assertDraft(await trial.run()).components,
        [{ columns: corrected }, { sections: [{ title: "概况", fields: corrected }] }])
})

test("one atomic revision can fix distinct chart and metric output aliases", async () => {
    const metric = { ...card, type: "metric", field: "private_wrong" }
    const trial = scriptedReads(id, [read, draft([{ ...bar, yField: "bad" }, metric], [group, count]), repair(select(), select(1))])
    const doc = assertDraft(await trial.run())
    assert.partialDeepStrictEqual(doc.components, [bar, { ...metric, field: "qty" }])
    assert.partialDeepStrictEqual(trial.requests[2], { bindingOptions: [
        { change: "field", path: ["candidate", "components", 0, "yField"], field: "qty" },
        { change: "field", path: ["candidate", "components", 1, "field"], field: "qty" },
    ] })
    assert.doesNotMatch(JSON.stringify(trial.requests), /private_wrong/)
})

test("numeric chart diagnostics follow the incompatible role and never guess the y axis", async () => {
    const rows = { ...base, sql: "SELECT id, amount, state FROM events" }
    for (const chart of [
        { ...bar, queryId: "rows", chartType: "scatter", xField: "state", yField: "amount" },
        { ...bar, queryId: "rows", xField: "id", yField: "state" },
    ]) {
        const role = chart.chartType === "scatter" ? "xField" : "yField"
        const trial = scriptedReads(id, [read, draft([chart], [rows]), repair(select())])
        assert.partialDeepStrictEqual(assertDraft(await trial.run()).components[0], { ...chart, xField: "id", yField: "amount" })
        assert.partialDeepStrictEqual(trial.requests[2], {
            bindingOptions: [{ path: ["candidate", "components", 0, role], change: "field" }],
        })
    }
    const trial = scriptedReads(id, [read, draft([{ ...bar, xField: "qty" }], [group]), draft([bar], [group])])
    assertDraft(await trial.run())
    assert.ok(!trial.contracts[2]?.includes("repair_proposal"))
})

test("the model can choose a row query instead of a metric, but cannot combine both on one card", async () => {
    const trial = scriptedReads(id, [read, draft([card, table], [count, base]), repair(select(), select(1)), repair(select(1))])
    const doc = assertDraft(await trial.run())
    assert.deepEqual(doc.queries.map(q => q.id), ["rows"])
    assert.partialDeepStrictEqual(doc.components, [{ ...card, queryId: "rows" }, table])
    assert.partialDeepStrictEqual(trial.requests[2], { bindingOptions: [
        { change: "metric", option: 0 }, { change: "query", option: 1, queryIndex: 1, removeQueryIndex: 0 },
    ] })
    assert.partialDeepStrictEqual(trial.requests[3], { validation: [{ code: "edit_path" }] })
})

test("operation positions refer only to a submitted addition and its earlier query", () => {
    const sources = new Map([[id, { engine: "sqlite" as const, primaryKeyTables: [],
        tables: [{ name: "events", kind: "table" as const, columns: [{ name: "id", type: "INTEGER" }] }] }]])
    const add = { type: "component.add", component: card }
    const create = { type: "query.add", query: count }
    for (const operations of [[create, add], [add, create], [add]]) {
        const input: Proposal = { mode: "operations", candidate: { operations } }
        const reads = bindReadInputs(input, sources)
        const problems = bindingIssues(input, reads.proposal, [{ path: ["operations", operations.indexOf(add), "component", "queryId"],
            code: "invalid_binding", message: "", diagnostic: { reason: "", code: "invalid_binding", stage: "binding",
                constraint: { binding: { kind: "count_aggregate" } } } }], sources)
        const store = new ProposalStore()
        store.reject({ kind: "call", tool: "propose_workspace", args: input },
            draftFeedback(problems).map(issue => ({ ...issue, path: ["candidate", ...issue.path] })))
        if (operations[0] === add) {
            assert.deepEqual(store.active?.bindings, [])
            continue
        }
        assert.deepEqual(store.apply({ revision: 1, edits: [select()] }).args.candidate, {
            operations: [create, { ...add, component: { ...card, type: "metric", field: "qty" } }],
        })
        assert.equal(card.type, "count")
    }
})

test("an orphan can be retired explicitly, and a change of source is not inferred", async () => {
    const trial = scriptedReads(id, [read, draft([table], [base, count]), repair(select())])
    const doc = assertDraft(await trial.run())
    assert.deepEqual(doc.queries.map(q => q.id), ["rows"])
    assert.partialDeepStrictEqual(trial.requests[2], { bindingOptions: [{ change: "drop_unused", queryIndex: 1 }] })
    const second = randomUUID()
    const sources = new Map([id, second].map(source => [source, { engine: "sqlite" as const, primaryKeyTables: [],
        tables: [{ name: "events", kind: "table" as const, columns: [{ name: "id", type: "INTEGER" }, { name: "state", type: "TEXT" }] }] }]))
    const input: Proposal = { mode: "create", candidate: { components: [{ ...table, queryId: "gone" }],
        queries: [base, { ...base, id: "foreign", datasourceId: second }] } }
    const reads = bindReadInputs(input, sources)
    assert.deepEqual(reads.issues, [])
    const [issue] = draftFeedback(bindingIssues(input, reads.proposal, [{ path: ["components", 0, "queryId"],
        code: "invalid_document", message: "", diagnostic: { reason: "", code: "custom", stage: "contract",
            constraint: { binding: { kind: "unknown_query" } } } }], sources))
    assert.ok(issue?.constraint?.binding?.ambiguousSource)
    const store = new ProposalStore()
    store.reject({ kind: "call", tool: "propose_workspace", args: input }, [{ ...issue, path: ["candidate", ...issue.path] }])
    assert.deepEqual(store.active?.bindings, [])
    assert.throws(() => store.apply({ revision: 1, edits: [select()] }))
})

test("a binding patch cannot redirect a valid ID, drop count conditions, mix choices for one slot, or reuse revisions", async () => {
    const wrong = draft([card], [count])
    for (const bad of [repair(select(9)), repair(select(), select()), toolCall("repair_proposal", { revision: 0, edits: [select()] }),
        repair({ op: "set", path: ["candidate", "components", 0, "queryId"], value: "other" }),
        repair({ ...select(), field: "other" })]) {
        const trial = scriptedReads(id, [read, wrong, bad, repair(select())])
        assert.partialDeepStrictEqual(assertDraft(await trial.run()).components[0], { type: "metric", field: "qty" })
        assert.equal(trial.prepared.length, 1)
    }
    const trial = scriptedReads(id, [read, draft([{ ...card, filters: [{ field: "id", operator: "eq", value: 4 }] }], [count]),
        draft([{ ...card, queryId: "rows" }], [base])])
    assertDraft(await trial.run())
    assert.ok(!trial.contracts[2]?.includes("repair_proposal"))
})
