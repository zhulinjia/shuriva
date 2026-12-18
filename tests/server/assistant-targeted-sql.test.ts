import assert from "node:assert/strict"
import { test } from "node:test"
import Database from "better-sqlite3"
import { prepareSources, savedSqlKey } from "../../server/ai/generation-sources.js"
import { resolveBindingTable } from "../../server/workspaces/runtime-validation.js"
import { assistantResponseSchema } from "../../shared/schemas/assistant-turn.js"
import { TRANSFORM_HEADER, TRANSFORM_PROTOCOL } from "../../shared/schemas/browser-transform.js"
import { datasourceSchemaResponse } from "../../shared/schemas/datasource-metadata.js"
import { workspaceDocumentSchema, type WorkspaceQuery } from "../../shared/schemas/workspace.js"
import { assistantInput, toolCall } from "../fixtures/assistant-input.js"
import { chatToolReply } from "../fixtures/chat-tool-reply.js"
import { seedModelService } from "../fixtures/model-service.js"
import { createFixture, WRITE_HEADERS } from "./fixture.js"

const sql = `WITH private_totals AS (
    SELECT r.private_label AS area, SUM(s.amount) AS total
    FROM sales s INNER JOIN regions r ON s.region_id = r.id
    WHERE s.amount >= 83910472 GROUP BY r.private_label
) SELECT area, total FROM private_totals ORDER BY total DESC`

async function checkDirectory(query: WorkspaceQuery, schema: unknown) {
    const sourceId = query.datasourceId
    const scope = await prepareSources({
        getPublic: () => ({ id: sourceId, name: "销售库", engine: "sqlite" }),
        describe: async () => datasourceSchemaResponse.parse(schema),
        isScopeCurrent: () => true,
    }, new Set([sourceId]), new AbortController().signal, { sourceId, tableName: query.table, sqlKey: savedSqlKey(query) })
    const source = scope.bindings.get(sourceId)!
    assert.deepEqual(source.tables.map(table => table.name), ["sales"])
    assert.deepEqual(source.relations, [])
    assert.equal(scope.getDataset(sourceId, "regions"), undefined)
    assert.deepEqual(scope.toolSources()[0]?.tables.map(table => table.name), ["sales"])
    assert.doesNotMatch(JSON.stringify([scope.toolSources(), scope.getDataset(sourceId, "sales")]), /regions|private_label/)
    assert.ok(resolveBindingTable(query, source).dataset)
    assert.throws(() => resolveBindingTable({ ...query, sql: sql.replace("83910472", "1") }, source))
    assert.throws(() => resolveBindingTable({ ...query, id: "copy" }, source))
}

test("targeted SQL rename revalidates a stored JOIN without expanding the tool directory or disclosing SQL", async t => {
    const { app, storage, login, createSqliteFile, createSource } = await createFixture(t)
    const cookie = await login()
    const headers = { ...WRITE_HEADERS, cookie, [TRANSFORM_HEADER]: TRANSFORM_PROTOCOL }
    const path = createSqliteFile("irrelevant", [])
    const database = new Database(path)
    try {
        database.exec(`CREATE TABLE regions (id INTEGER PRIMARY KEY, private_label TEXT);
            CREATE TABLE sales (id INTEGER PRIMARY KEY, region_id INTEGER REFERENCES regions(id), amount INTEGER);
            INSERT INTO regions VALUES (1, 'private-business-record');
            INSERT INTO sales VALUES (1, 1, 83910473);`)
    } finally { database.close() }
    const datasourceId = await createSource(cookie, "销售库", path)
    const current = workspaceDocumentSchema.parse({
        version: 2, title: "销售分析",
        queries: [{ id: "q", datasourceId, table: "sales", fields: ["area", "total"], sql,
            filters: [{ field: "area", operator: "eq", value: "private-filter" }] }],
        components: [{ type: "table", id: "table", queryId: "q", title: "销售列表" }],
    })
    const created = await app.inject({ method: "POST", url: "/api/workspaces", headers, payload: current })
    assert.equal(created.statusCode, 201, created.body)
    const { id: workspaceId, revision } = created.json()
    const source = "/api/datasources/" + datasourceId
    const schema = await app.inject({ method: "GET", url: source + "/schema", headers })
    assert.equal(schema.statusCode, 200)
    await checkDirectory(current.queries[0]!, schema.json())
    const input = assistantInput({ instruction: "修改当前表格标题为销售额", datasourceIds: [datasourceId], current, targetComponentId: "table" })
    seedModelService(storage, { provider: "custom", baseUrl: "https://example.test", apiKey: "fixture", model: input.aiModel.modelId })
    const messages: string[] = []
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
        messages.push(String(init.body))
        return Response.json(chatToolReply(toolCall("plan_workspace", { actions: [
            { kind: "rename", targetId: "table", title: "销售额" },
        ] }), "assistant_step"))
    })
    function ask(query = current.queries[0]!) {
        const editor = { ...input.editor, kind: "saved", workspaceId, revision, document: { ...current, queries: [query] } }
        return app.inject({ method: "POST", url: "/api/assistant/turns", headers, payload: { ...input, editor } })
    }
    const result = await ask()
    assert.equal(result.statusCode, 200, result.body)
    const [block] = assistantResponseSchema.parse(result.json()).blocks
    assert.ok(block?.kind === "draft", result.body)
    assert.deepEqual(block.document, { ...current, components: [{ ...current.components[0], title: "销售额" }] })
    assert.equal(messages.length, 1)
    assert.doesNotMatch(messages[0]!, /private[_-]|83910472|regions|FROM sales|INNER JOIN/i)
    const forged = await ask({ ...current.queries[0]!, sql: sql.replace("83910472", "1") })
    assert.equal(forged.statusCode, 400, forged.body)
    assert.equal(forged.json().code, "ai_binding_unavailable")
    const revoked = await app.inject({ method: "PUT", url: source + "/metadata", headers,
        payload: { revision: 0, tables: [], relations: [], aiScope: { mode: "selected", tables: [
            { name: "sales", columns: ["id", "amount", "region_id"] }, { name: "regions", columns: ["id"] },
        ] } } })
    assert.equal(revoked.statusCode, 200, revoked.body)
    const denied = await ask()
    assert.equal(denied.statusCode, 400, denied.body)
    assert.equal(denied.json().code, "ai_binding_unavailable")
    assert.equal(messages.length, 1)
})
