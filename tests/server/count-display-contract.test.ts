import { strict as assert } from "node:assert"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { redactFilters, restoreFilters } from "../../server/ai/workspace-filter-values.js"
import { workspaceDocumentSchema } from "../../src/shared/workspace-schema.js"
import { createFixture, documentFor, WRITE_HEADERS } from "./fixture.js"

const fixedStatus = "sample-fixed-status"
const initialStatus = "sample-initial-status"

function countDocument(datasourceId: string, type: string, props: Record<string, unknown>) {
    const base = documentFor(datasourceId)
    const table = {
        ...base.components[0]!,
        controls: [{ id: "status", label: "状态", field: "status", operator: "eq", valueType: "text", defaultValue: initialStatus }],
    }
    return {
        ...base,
        version: 2,
        queries: [{ ...base.queries[0]!, filters: [{ field: "status", operator: "ne", value: fixedStatus }] }],
        components: [table, {
            id: "total", type: "count", title: "记录数", queryId: table.queryId,
            filtersFrom: { tableId: table.id, controlIds: ["status"] }, display: { type, props },
        }],
    }
}

test("workspace writes validate display props and preserve saved configuration when its extension is missing", async (t) => {
    const { app, storage, login, createSqliteFile, createSource } = await createFixture(t)
    const headers = { cookie: await login(), ...WRITE_HEADERS }
    const sourceId = await createSource(headers.cookie, "记录", createSqliteFile("待处理", ["样例"]))
    const post = (payload: object) => app.inject({ method: "POST", url: "/api/workspaces", headers, payload })
    const installed = countDocument(sourceId, "threshold-alert", { threshold: 10 })
    const saved = await post(installed)
    assert.equal(saved.statusCode, 201, saved.body)
    for (const props of [{ threshold: -1 }, { threshold: 1.5 }, { threshold: "10" }, { threshold: 10, unexpected: true }]) {
        assert.equal((await post(countDocument(sourceId, "threshold-alert", props))).statusCode, 400)
    }
    const missing = countDocument(sourceId, "retired-counter", { label: "原配置", levels: [2, 3] })
    assert.equal((await post(missing)).statusCode, 400)

    // Simulate a workspace saved by a build that included the now-uninstalled display.
    const { id, revision } = saved.json()
    storage.db.prepare("UPDATE workspaces SET document = ? WHERE id = ?").run(JSON.stringify(missing), id)
    const url = `/api/workspaces/${id}`
    const get = () => app.inject({ method: "GET", url, headers })
    const snapshot = await get()
    assert.equal(snapshot.statusCode, 200, snapshot.body)
    assert.deepEqual(snapshot.json().document.components, missing.components)
    const update = await app.inject({ method: "PUT", url, headers, payload: { revision, document: installed } })
    assert.equal(update.statusCode, 409)
    assert.equal(update.json().code, "workspace_missing_display")
    assert.deepEqual((await get()).json(), snapshot.json())
})

test("default and fixed filter values are hidden from AI and restored only on their original bindings", () => {
    const document = workspaceDocumentSchema.parse(countDocument(randomUUID(), "threshold-alert", { threshold: 10 }))
    const { current, values } = redactFilters(document)
    assert.ok(current && current.version === 2)
    assert.equal(values.size, 2)
    assert.ok(!JSON.stringify(current).includes(fixedStatus))
    assert.ok(!JSON.stringify(current).includes(initialStatus))
    assert.deepEqual(restoreFilters(current, values), document)

    const table = current.components.find((component) => component.type === "table")
    assert.ok(table?.controls?.[0])
    table.controls[0].id = "different-control"
    assert.throws(() => restoreFilters(current, values), /Invalid protected value/)
})
