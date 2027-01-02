import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { prepareWorkspaceEdit } from "../../server/workspaces/editing/workspace-edit.js"
import { matchesEdit } from "../../server/workspaces/editing/operations.js"
import { workspaceRequest } from "../../server/ai/schemas/workspace-request.js"
import { queryOperation } from "../../shared/schemas/workspace-query.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"

const datasourceId = randomUUID()
const query = {
    id: "q", datasourceId, operation: queryOperation, table: "visits", fields: ["region", "n"],
    sql: "SELECT region, COUNT(member) AS n FROM visits WHERE state = :state GROUP BY region",
    parameters: { state: "private-state" },
}
const current = workspaceDocumentSchema.parse({
    version: 3, title: "访问统计", queries: [query],
    components: [{ id: "t", type: "table", queryId: "q", title: "访问统计" }],
})
const action = { kind: "update", aspect: "query", targetId: "t" } as const
const revised = { ...query, sql: query.sql.replace("COUNT(member)", "COUNT(DISTINCT member)") }
const next = workspaceDocumentSchema.parse({ ...current, queries: [revised] })

const rewrite = { type: "query.replace", query: revised }

test("query.replace uses the submitted SQL and the authorized source without a planning hint", () => {
        const edit = prepareWorkspaceEdit(current, { operations: [rewrite] })
        assert.ok(edit && matchesEdit(current, next, edit.target))
        assert.equal(matchesEdit(current, current, edit.target), false)
    const other = { ...rewrite, query: { ...revised, datasourceId: randomUUID() } }
    assert.equal(prepareWorkspaceEdit(current, { operations: [other] }), undefined)
})

test("the planning contract cannot carry SQL, constants or a second executable query model", () => {
    assert.equal(workspaceRequest.safeParse({ actions: [action] }).success, false)
    for (const additions of [{ sql: query.sql }, { queryChanges: { sql: true } }, { filters: [] }, { parameters: query.parameters }]) {
        assert.equal(workspaceRequest.safeParse({ actions: [{ ...action, ...additions }] }).success, false)
    }
})

test("replaying a shared query rewrite alone cannot change a consumer's columns", () => {
    const components = [...current.components, { ...current.components[0]!, id: "also" }]
    const before = { ...current, components }
    const edit = prepareWorkspaceEdit(before, { operations: [rewrite] })
    assert.ok(edit && matchesEdit(before, { ...next, components }, edit.target))
    const columns = [{ field: "n", label: "人数" }]
    const result = workspaceDocumentSchema.parse({ ...next, components: [{ ...components[0], columns }, components[1]] })
    assert.equal(matchesEdit(before, result, edit.target), false)
    const combined = prepareWorkspaceEdit(before, { operations: [rewrite, { type: "component.update", componentId: "t", changes: { columns } }] })
    assert.ok(combined && matchesEdit(before, result, combined.target))
})
