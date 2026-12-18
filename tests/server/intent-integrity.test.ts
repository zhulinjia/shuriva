import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { matchesPlan } from "../../server/ai/edit-result.js"
import { editPlanSchema } from "../../server/ai/schemas/edit-plan.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { workspaceDocumentSchema, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { assistantInput, type MockContext, toolCall, turnOptions } from "../fixtures/assistant-input.js"

const datasourceId = randomUUID()
const count = { field: "member", fn: "count", as: "n" }
const unique = { ...count, fn: "countDistinct" }
const query = {
    id: "q", datasourceId, table: "visits", fields: ["region", "n"], groupBy: ["region"], aggregates: [count],
    filters: [{ field: "state", operator: "eq", value: "private-state" }],
}
const current = workspaceDocumentSchema.parse({
    version: 2, title: "访问统计", queries: [query],
    components: [{ id: "t", type: "table", queryId: "q", title: "访问统计" }],
})
const action = { kind: "update", aspect: "query", targetId: "t" } as const

function matches(patch: object, queryChanges?: object) {
    const plan = queryChanges ? editPlanSchema.parse({ actions: [{ ...action, queryChanges }] }) : { actions: [action] }
    return matchesPlan(current, workspaceDocumentSchema.parse({ ...current, queries: [{ ...query, ...patch }] }), plan)
}

test("query edits preserve undeclared predicates, groups and aggregations even with unchanged aliases", () => {
    const having = [{ field: "n", operator: "gt", value: 5 }]
    assert.ok(!matches({ having }))
    assert.ok(!matches({ filters: [] }, { orderBy: true }))
    assert.ok(matches({ having }, { having: true }))
    for (const patch of [
        { filters: [] }, { filters: [{ ...query.filters[0], operator: "ne" }] },
        { aggregates: [unique] }, { aggregates: [{ ...count, field: "region" }] },
        { fields: ["state", "n"], groupBy: ["state"] }, { offset: 10 }, { orderBy: { field: "n", direction: "desc" } },
    ]) {
        assert.ok(!matches({ having, ...patch }))
        assert.ok(!matches({ having, ...patch }, { having: true }))
    }
    assert.ok(!matches({ aggregates: [unique] }))
    assert.ok(!matches({ aggregates: [{ ...unique, field: "state" }] }, { aggregates: [unique] }))
    assert.ok(!matches({ fields: ["state", "n"], groupBy: ["state"] }, { fields: ["state", "n"], groupBy: ["region"] }))
    assert.ok(!matches({ aggregates: [unique] }, { aggregates: [count] }))
    assert.ok(matches({ aggregates: [unique] }, { aggregates: [unique] }))
    assert.ok(!matches({ having }, { having: true, aggregates: [unique] }))
    assert.ok(matches({ fields: ["state", "n"], groupBy: ["state"], aggregates: [unique] },
        { groupBy: ["state"], fields: ["state", "n"], aggregates: [unique] }))
})

test("the plan permits no executable query, filter constants or unscoped change flags", () => {
    assert.ok(!editPlanSchema.safeParse({ actions: [action] }).success)
    assert.ok(editPlanSchema.safeParse({ actions: [{ ...action, queryChanges: { aggregates: [], groupBy: [] } }] }).success)
    for (const queryChanges of [{}, { fields: true }, { filters: query.filters }, { aggregates: ["count"] }, { sql: "select 1" }]) {
        assert.ok(!editPlanSchema.safeParse({ actions: [{ ...action, queryChanges }] }).success)
    }
    assert.ok(!editPlanSchema.safeParse({ actions: [{ ...action, aspect: "presentation", queryChanges: { filters: true } }] }).success)
})

test("row distinct, SQL and API edits keep their own query boundaries", () => {
    const base = { id: "q", datasourceId, table: "visits", fields: ["member"] }
    const rows = (patch: object) => workspaceDocumentSchema.parse({ ...current, queries: [{ ...base, ...patch }] })
    const planned = (queryChanges: object) => editPlanSchema.parse({ actions: [{ ...action, queryChanges }] })
    const plain = rows({})
    const distinct = rows({ distinct: true })
    assert.ok(!matchesPlan(plain, distinct, { actions: [{ kind: "update", aspect: "query", targetId: "t" }] }))
    assert.ok(!matchesPlan(plain, rows({ distinct: false }), planned({ distinct: false })))
    assert.ok(matchesPlan(plain, distinct, planned({ distinct: true })))
    assert.ok(!matchesPlan(plain, distinct, planned({ distinct: false })))
    assert.ok(matchesPlan(distinct, plain, planned({ distinct: false })))
    const pair = rows({ fields: ["member", "region"] })
    const memberOnly = planned({ distinct: true, fields: ["member"] })
    assert.ok(matchesPlan(pair, distinct, memberOnly))
    assert.ok(!matchesPlan(pair, rows({ fields: ["region"], distinct: true }), memberOnly))
    const sql = { sql: "SELECT member FROM visits" }
    assert.ok(matchesPlan(plain, rows(sql), planned({ sql: true })))
    assert.ok(!matchesPlan(plain, rows({ ...sql, limit: 10 }), planned({ limit: true })))
    assert.ok(matchesPlan(rows(sql), rows({ ...sql, limit: 10 }), planned({ limit: true })))
    const api = { revision: "a".repeat(64) }
    const patch = { limit: 10, fields: ["region"] }
    const edit = planned({ limit: true, fields: patch.fields })
    assert.ok(matchesPlan(rows({ api }), rows({ api, ...patch }), edit))
    assert.ok(!matchesPlan(rows({ api }), rows({ api: { revision: "b".repeat(64) }, ...patch }), edit))
})

for (const distinct of [true, false]) test("repair preserves private filters and " +
    (distinct ? "the field to deduplicate" : "the original aggregation"), async () => {
    let proposals = 0
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id: datasourceId, name: "访问", engine: "sqlite" }),
        isScopeCurrent: () => true,
        describe: async () => ({
            preferences: emptyDatasourcePreferences(), warnings: [],
            tables: [{ name: "visits", columns: ["member", "region", "state"].map(name => ({ name, type: "TEXT" })) }],
        }),
    }, () => ({
        async planEdit(input) {
            assert.doesNotMatch(JSON.stringify(input), /private-state/)
            return toolCall("plan_workspace", { actions: [{ ...action, queryChanges: distinct ? { aggregates: [unique] } : { limit: true } }] })
        },
        async request(input) {
            assert.doesNotMatch(JSON.stringify(input), /private-state/)
            const { results } = input as MockContext
            if (!results.length) return toolCall("describe_workspace", {})
            const candidate = structuredClone(results[0]!.data) as WorkspaceDocument
            proposals++
            const output = candidate.queries[0]!
            if (!distinct) output.limit = 10
            if (distinct || proposals === 1) output.aggregates![0]!.fn = "countDistinct"
            if (distinct && proposals === 1) output.aggregates![0]!.field = "region"
            return toolCall("propose_workspace", { mode: "replace", candidate })
        },
    }))
    const [result] = await assistant.turn(assistantInput({ current, instruction: distinct ? "把 member 改为去重计数" : "只显示前 10 条", datasourceIds: [datasourceId] }), turnOptions)
    assert.equal(proposals, 2)
    assert.ok(result?.kind === "draft")
    assert.deepEqual(result.document.queries[0], { ...current.queries[0], ...distinct ? { aggregates: [unique] } : { limit: 10 } })
    assert.equal(current.queries[0]?.limit, 50)
})
