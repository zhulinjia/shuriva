import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { matchesPlan } from "../../server/ai/edit-result.js"
import { editPlanSchema } from "../../server/workspaces/editing/schemas/edit-plan.js"
import { queryOperation } from "../../shared/schemas/workspace-query.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"

const datasourceId = randomUUID()
const query = {
    id: "q", datasourceId, operation: queryOperation, table: "visits", fields: ["region", "n"],
    sql: "SELECT region, COUNT(member) AS n FROM visits WHERE state = :state GROUP BY region",
    parameters: { state: "private-state" },
}
const current = workspaceDocumentSchema.parse({
    version: 2, title: "访问统计", queries: [query],
    components: [{ id: "t", type: "table", queryId: "q", title: "访问统计" }],
})
const action = { kind: "update", aspect: "query", targetId: "t" } as const
const revised = { ...query, sql: query.sql.replace("COUNT(member)", "COUNT(DISTINCT member)") }
const next = workspaceDocumentSchema.parse({ ...current, queries: [revised] })

test("the model controls the whole statement only when a query rewrite is planned", () => {
    assert.equal(matchesPlan(current, next, { actions: [action] }), true)
    assert.equal(matchesPlan(current, next, { actions: [{ ...action, aspect: "columns" }] }), false)
    assert.equal(matchesPlan(current, current, { actions: [action] }), false)
    const other = workspaceDocumentSchema.parse({ ...next, queries: [{ ...revised, datasourceId: randomUUID() }] })
    assert.equal(matchesPlan(current, other, { actions: [action] }), false)
})

test("the planning contract cannot carry SQL, constants or a second executable query model", () => {
    assert.ok(editPlanSchema.safeParse({ actions: [action] }).success)
    for (const additions of [{ sql: query.sql }, { queryChanges: { sql: true } }, { filters: [] }, { parameters: query.parameters }]) {
        assert.equal(editPlanSchema.safeParse({ actions: [{ ...action, ...additions }] }).success, false)
    }
})

test("all query consumers and all changed component properties must be explicitly targeted", () => {
    const components = [...current.components, { ...current.components[0]!, id: "also" }]
    assert.equal(matchesPlan({ ...current, components }, { ...next, components }, { actions: [action] }), false)
    assert.equal(matchesPlan({ ...current, components }, { ...next, components }, { actions: [action, { ...action, targetId: "also" }] }), true)
    const columns = [{ field: "n", label: "人数" }]
    const result = workspaceDocumentSchema.parse({ ...next, components: [{ ...current.components[0], columns }] })
    assert.equal(matchesPlan(current, result, { actions: [action] }), false)
    assert.equal(matchesPlan(current, result, { actions: [action, { ...action, aspect: "columns" }] }), true)
})
