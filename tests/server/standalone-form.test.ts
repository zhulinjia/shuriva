import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { VERSION_READ_HEADER } from "../../shared/schemas/workspace-versions.js"
import { canTransferFrom } from "../../shared/workspace-api-transfer.js"
import { versionLayout } from "../../server/workspaces/version-preview.js"
import { manageComponent } from "../../src/app/community/workspaces/component-management.js"
import { createFixture, documentFor, WRITE_HEADERS } from "./fixture.js"

for (const standalone of ["button", "form"] as const) test(standalone + " requests insert only and never exposes table rows", async t => {
    const { app, login, createSource, createSqliteFile } = await createFixture(t)
    const cookie = await login()
    const headers = { ...WRITE_HEADERS, cookie }
    const datasourceId = await createSource(cookie, "名单", createSqliteFile("test", ["private-row"]))
    const base = workspaceDocumentSchema.parse(documentFor(datasourceId))
    const document = manageComponent(base, "table", {
        action: "insert", form: { standalone, keyField: "id", fields: [{ field: "name", label: "姓名" }], operations: ["insert", "delete"] },
    })
    const block = document.components[1]!
    assert.ok(block.type === "table" && block.form)
    assert.deepEqual(block.form.operations, ["insert"])
    assert.deepEqual(document.queries[1]?.fields, base.queries[0]?.fields)
    assert.equal(document.queries[1]?.sql, base.queries[0]?.sql)
    assert.deepEqual(block.form.fields.map(field => field.field), ["name"])
    assert.equal(canTransferFrom(document, block.id), false)
    assert.equal(canTransferFrom(document, "table"), true)
    assert.ok(JSON.stringify(versionLayout(document)).includes('"standalone":"' + standalone + '"'))
    const post = (url: string, payload: object) => app.inject({ method: "POST", url: "/api/" + url, headers, payload })
    const saved = await post("workspaces", document)
    assert.equal(saved.statusCode, 201, saved.body)
    const { id, revision } = saved.json()
    const input = { componentId: block.id, revision }
    const history = (componentId: string) => app.inject({
        method: "POST", url: "/api/workspaces/" + id + "/versions/query",
        headers: { ...headers, [VERSION_READ_HEADER]: randomUUID() }, payload: { componentId, revision, targetRevision: 1 },
    })
    assert.equal((await history("table")).statusCode, 200)
    const rejected = await history(block.id)
    assert.equal(rejected.statusCode, 400, rejected.body)
    assert.match(rejected.body, /独立新增表单不提供列表查询/)
    for (const request of [
        post("workspaces/" + id + "/query", input),
        post("workspaces/" + id + "/export-options", input),
        post("workspaces/preview", { componentId: block.id, document }),
        post("database/prepare", { datasourceId, workspace: { id, revision }, componentId: block.id,
            operation: "delete", keys: [1], values: {} }),
    ]) {
        const result = await request
        assert.ok([400, 403, 409].includes(result.statusCode), result.body)
        assert.doesNotMatch(result.body, /private-row/)
    }
    const read = await post("workspaces/" + id + "/query", { ...input, componentId: "table" })
    assert.equal(read.statusCode, 200, read.body)
    assert.match(read.body, /private-row/)
    for (const change of [
        { queryId: "records" }, { form: { ...block.form, operations: ["update"] } },
        { columns: [{ field: "name", label: "不应渲染" }] },
    ]) assert.equal(workspaceDocumentSchema.safeParse({ ...document, components: [base.components[0], { ...block, ...change }] }).success, false)
})
