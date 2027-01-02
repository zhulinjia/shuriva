import { workspaceRequest,materializeRequest } from "../../server/ai/schemas/workspace-request.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { bindReadInputs } from "../../server/ai/proposal-queries.js"
import { proposalSchema } from "../../server/ai/schemas/workspace-tool-input.js"
import { draftTracePath, traceEventSchema } from "../../shared/schemas/assistant-trace.js"
import { assertDraft, fixtureSchema, readProposal, scriptedReads, toolCall } from "../fixtures/assistant-input.js"

const source = randomUUID()
const inspect = toolCall("describe_dataset", { sourceId: source, tableName: "events" })
const sql = "SELECT id AS key_code, state AS stage_label FROM events"
const table = {
    id: "list", title: "记录", type: "table", queryId: "q",
    controls: [{ field: "key_code", operator: "eq" }, { field: "stage_label", operator: "contains" }],
}
const proposal = (inputs: string[]) => readProposal(source, sql, [table], { inputs })
const rejected = proposal(["key_code", "amount", "stage_label"])
const path = (i: number) => ["candidate", "queries", 0, "inputs", i]
const remove = (i: number) => ({ op: "remove", path: path(i) })
const repair = (...edits: object[]) => toolCall("repair_proposal", { revision: 1, edits })
const issue = { stage: "binding", code: "query_input_alias", tool: "propose_workspace",
    path: path(0), constraint: { outputField: "key_code" } }

test("aliases are filterable outputs, and only the rejected inputs may be removed in either order", async () => {
    for (const next of [repair(remove(0), remove(2)), repair(remove(2), remove(0)), proposal(["amount"])]) {
        const trial = scriptedReads(source, [inspect, rejected, next])
        const doc = assertDraft(await trial.run())
        assert.equal(trial.prepared.length, 1)
        assert.deepEqual(doc.queries[0]?.inputs, ["amount"])
        assert.equal(doc.queries[0]?.sql, sql)
        assert.partialDeepStrictEqual(doc.components[0], { controls: table.controls })
        assert.partialDeepStrictEqual(trial.requests[2], { editable: [path(0), path(2)], validation: [
            issue, { ...issue, path: path(2), constraint: { outputField: "stage_label" } },
        ] })
    }
    assert.deepEqual(draftTracePath(path(0).slice(1)), path(0).slice(1))
    traceEventSchema.parse({ kind: "decision", tool: issue.tool, issue: issue.code, stage: issue.stage, reason: "correction" })
})

test("patches cannot remove valid physical inputs or replace rejected entries with new dependencies", async () => {
    for (const invalid of [repair(remove(1)), repair(remove(0), remove(0)),
        repair({ op: "set", path: path(0), value: "state" }), repair({ op: "remove", path: path(0).slice(0, -1) })]) {
        const trial = scriptedReads(source, [inspect, rejected, invalid, repair(remove(2), remove(0))])
        const doc = assertDraft(await trial.run())
        assert.deepEqual(doc.queries[0]?.inputs, ["amount"])
        assert.equal(trial.prepared.length, 1)
        assert.partialDeepStrictEqual(trial.requests[3], { validation: [{ code: "edit_path" }, issue] })
    }
})

test("unknown input names do not leak or get repaired as output aliases, even without a control", async () => {
    const bad = readProposal(source, sql, [{ ...table, controls: [] }], { inputs: ["unverified_name"] })
    const trial = scriptedReads(source, [inspect, bad, proposal(["state"])])
    assertDraft(await trial.run())
    assert.partialDeepStrictEqual(trial.requests[2], { editable: [], validation: [{ code: "query_input_unavailable", path: path(0) }] })
    assert.doesNotMatch(JSON.stringify(trial.requests), /unverified_name/)
    assert.equal(trial.prepared.length, 1)
})

test("a capped diagnostic list and an earlier SQL failure cannot reflect unverified inputs", async () => {
    const aliases = Array.from({ length: 6 }, (_, i) => "alias" + i)
    for (const statement of ["SELECT " + aliases.map(k => "id AS " + k).join(", ") + " FROM events",
        "SELECT unsupported_column FROM events"]) {
        const bad = readProposal(source, statement, [table], { inputs: [...aliases, "unverified_name"] })
        const trial = scriptedReads(source, [inspect, bad, proposal([])])
        assertDraft(await trial.run())
        assert.doesNotMatch(JSON.stringify(trial.requests), /unverified_name/)
        assert.equal(trial.prepared.length, 1)
    }
})

test("an output with a matching real input keeps its explicit pre-aggregation meaning", async () => {
    const valid = readProposal(source, "SELECT state, SUM(amount) AS amount FROM events GROUP BY state",
        [{ ...table, controls: [{ field: "amount", operator: "eq" }] }], { inputs: ["amount", "observed_at"] })
    const trial = scriptedReads(source, [inspect, valid])
    const doc = assertDraft(await trial.run())
    assert.deepEqual(doc.queries[0]?.inputs, ["amount", "observed_at"])
    assert.equal(trial.requests.length, 2)
})

test("binding errors refer to the submitted query in create, replace, query.add and query.replace", () => {
    const { tables, preferences } = fixtureSchema({ warnings: [], tables: [{ name: "events", columns: [
        { name: "id", type: "INTEGER" }, { name: "state", type: "TEXT" }, { name: "amount", type: "INTEGER" },
    ] }] })
    const known = new Map([[source, { tables, primaryKeyTables: tables, access: preferences.access, engine: "sqlite" as const }]])
    const query = { id: "q", datasourceId: source, sql, inputs: ["amount", "stage_label"] }
    for (const type of ["create", "replace", "query.add", "query.replace"]) {
        const op = type.startsWith("query.")
        const candidate = op ? { operations: [{ type, query }] } : { version: 3, title: "记录", queries: [query], components: [table] }
        const input = proposalSchema.parse({ mode: op ? "operations" : type, candidate })
        const { issues } = bindReadInputs(input, known)
        assert.equal(issues.length, 1)
        assert.deepEqual(issues[0]?.path, [...(op ? ["operations", 0, "query"] : ["queries", 0]), "inputs", 1])
        assert.equal(issues[0]?.diagnostic?.code, "query_input_alias")
    }
    const partial = new Map([[source, { ...known.get(source)!, tables: tables.map(t => ({
        ...t, columns: t.columns.filter(c => c.name !== "amount"),
    })) }]])
    const collision = readProposal(source, "SELECT id AS amount FROM events", [table], { inputs: ["amount"] })
    assert.equal(bindReadInputs(proposalSchema.parse(materializeRequest(workspaceRequest.parse(collision.args)).args), partial).issues[0]?.diagnostic?.code, "query_input_unavailable")
    preferences.access.tables[0]!.columns = preferences.access.tables[0]!.columns.filter(c => c.name !== "amount")
    const denied = bindReadInputs(proposalSchema.parse(materializeRequest(workspaceRequest.parse(proposal(["amount"]).args)).args), known)
    assert.equal(denied.issues[0]?.diagnostic?.code, "query_input_unavailable")
    assert.doesNotMatch(JSON.stringify(denied.issues), /amount/)
})

test("original alias diagnosis survives a progress report and a subsequent unrelated rejection", async () => {
    const pending = { id: "one", requirement: "明细", status: "in_progress" }
    const plan = toolCall("update_task_progress", { items: [pending] })
    const report = { items: [] }
    const broken = readProposal(source, sql, [{ ...table, controls: [{ field: "missing", operator: "eq" }] }])
    const fixed = toolCall("propose_workspace", { ...proposal([]).args, taskProgress: report })
    const trial = scriptedReads(source, [inspect, rejected, rejected, rejected, plan, broken, fixed])
    assertDraft(await trial.run())
    for (const i of [4, 5]) {
        assert.partialDeepStrictEqual(trial.requests[i], { recovery: { tool: "propose_workspace" }, validation: [issue] })
    }
    assert.partialDeepStrictEqual(trial.requests[6], { validation: [{ code: "control_field" }], originalValidation: [issue] })
    assert.equal(trial.prepared.length, 1)
})
