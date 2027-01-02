import assert from "node:assert/strict"
import test from "node:test"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { applyLayout, findNode, layoutRoot } from "../../shared/workspace-layout.js"
import { hiddenComponentIds, manageComponent } from "../../src/app/community/workspaces/component-management.js"
import { createFixture, documentFor, WRITE_HEADERS } from "./fixture.js"

function source(id = "0a427c89-469e-4b44-a818-05d14cdb8b39") {
    const base = documentFor(id)
    return workspaceDocumentSchema.parse({
        ...base,
        queries: [...base.queries, { ...base.queries[0], id: "members" }, {
            id: "groups",
            datasourceId: id,
            table: "records",
            fields: ["status", "total"],
            operation: { id: "data.query", version: 2 } as const,
            sql: "SELECT status, COUNT(id) AS total FROM records GROUP BY status",
            annotations: { measures: [{ field: "id", fn: "count", as: "total" }], dimensions: ["status"] },
        }],
        components: [
            ...base.components,
            { id: "detail", queryId: "members", type: "detail", title: "详情", rowFrom: { componentId: "members", keyField: "id" } },
            { id: "members", type: "table", title: "明细", queryId: "members",
                subview: { ownerId: "chart", mode: "drawer", title: "状态明细", event: "point" } },
            { id: "chart", type: "chart", title: "统计", queryId: "groups", chartType: "bar", xField: "status", yField: "total" },
        ],
    })
}

test("copies receive isolated queries and row selection while saved siblings stay intact", async t => {
    const { app, login, createSqliteFile, createSource } = await createFixture(t)
    const cookie = await login()
    const headers = { ...WRITE_HEADERS, cookie }
    const document = source(await createSource(cookie, "test", createSqliteFile("test", ["A", "B"])))
    const first = await app.inject({ method: "POST", url: "/api/workspaces", headers, payload: document })
    assert.equal(first.statusCode, 201, first.body)
    const copy = manageComponent(document, "chart", { action: "duplicate" })
    assert.deepEqual(copy.components.slice(0, 4), document.components)
    assert.equal(copy.queries.length, 5)
    const [detail, table, chart] = copy.components.slice(4)
    assert.ok(detail?.type === "detail" && table?.type === "table" && chart?.type === "chart")
    assert.equal(detail.rowFrom?.componentId, table.id)
    assert.equal(table.subview?.ownerId, chart.id)
    assert.equal(detail.queryId, table.queryId)
    assert.notEqual(table.queryId, "members")
    assert.deepEqual(manageComponent(copy, chart.id, { action: "remove" }), document)
    const update = await app.inject({ method: "PUT", url: "/api/workspaces/" + first.json().id,
        headers, payload: { revision: 1, document: copy } })
    assert.equal(update.statusCode, 200, update.body)
})

test("visibility follows ownership in either order, preserves independent hidden states and survives resizing", () => {
    const original = source()
    const hidden = manageComponent(original, "detail", { action: "visibility", hidden: true })
    const group = manageComponent(hidden, "chart", { action: "visibility", hidden: true })
    const chart = group.components[3]!
    group.layout = applyLayout(layoutRoot(group), { type: "layout.patch", nodeId: chart.id, changes: { weight: 2 } })
    assert.deepEqual(chart.layout, { hidden: true })
    assert.equal(findNode(group.layout, chart.id)?.weight, 2)
    assert.deepEqual(hiddenComponentIds(group), new Set(["chart", "members", "detail"]))
    assert.deepEqual(manageComponent(group, "chart", { action: "visibility", hidden: false }), { ...hidden, layout: group.layout })
    assert.deepEqual(hiddenComponentIds(original), new Set())
})

test("a shared query survives its first removal, a private detail cannot be duplicated without the table", () => {
    const document = source()
    document.components.push({ ...document.components[0]!, id: "other" })
    const next = manageComponent(document, "table", { action: "remove" })
    assert.deepEqual(next.queries, document.queries)
    assert.throws(() => manageComponent(next, "detail", { action: "duplicate" }), /所属表格/)
    const list = manageComponent(next, "chart", { action: "remove" })
    assert.deepEqual(list.queries.map(query => query.id), ["records"])
    assert.throws(() => manageComponent(list, "other", { action: "remove" }), /保留/)
    assert.throws(() => manageComponent(list, "other", { action: "rename", title: "    " }), /名称/)
})
