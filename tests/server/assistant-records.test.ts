import { queryOperation } from "../../shared/schemas/workspace-query.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { test } from "node:test"
import Database from "better-sqlite3"
import { seedModelService } from "../fixtures/model-service.js"
import { DatasourceService } from "../../server/datasources/service.js"
import { redactFilters, restoreFilters } from "../../server/ai/workspace-filter-values.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { assistantResponseSchema } from "../../shared/schemas/assistant-turn.js"
import { fixtureAccess, assistantInput, toolCall } from "../fixtures/assistant-input.js"
import { chatToolReply } from "../fixtures/chat-tool-reply.js"
import { createFixture, WRITE_HEADERS } from "./fixture.js"

test("HTTP schema then people: records are filtered, distinct, private and paged in both directions without model calls", async (t) => {
    const { app, storage, directory, login, createSource } = await createFixture(t)
    const cookie = await login()
    const path = join(directory, "ledger.sqlite")
    const db = new Database(path)
    db.exec(`CREATE TABLE flow (person TEXT NOT NULL, stage TEXT, internal_note TEXT);
      INSERT INTO flow VALUES ('personal-A','posted','restricted-private'),
        ('personal-A','posted','restricted-private'),('personal-B','failed','restricted-private'),
        ('personal-C','posted','restricted-private');`)
    db.close()
    const id = await createSource(cookie, "账本", path)
    const input = assistantInput({ instruction: "查下数据表结构", datasourceIds: [id] })
    seedModelService(storage, { provider: "custom", baseUrl: "https://example.test", apiKey: "fixture", model: input.aiModel.modelId })
    const saveScope = (revision: number, columns: string[]) => app.inject({
        method: "PUT", url: "/api/datasources/" + id + "/metadata", headers: { ...WRITE_HEADERS, cookie },
        payload: {
            ...emptyDatasourcePreferences(), revision,
            tables: [{ name: "flow", description: "充值流水", columns: [{ name: "stage", description: "posted 表示成功入账，failed 失败。" }] }],
            access: fixtureAccess({ flow: columns }),
        },
    })
    assert.equal((await saveScope(1, ["person", "stage"])).statusCode, 200)
    const post = (path: string, payload: object, session = cookie) => app.inject({
        method: "POST", url: "/api/" + path, headers: { ...WRITE_HEADERS, cookie: session, "x-shuriva-page-info": "1" }, payload,
    })
    const target = { sourceId: id, tableName: "flow" }
    const describe = toolCall("describe_dataset", target)
    const show = { kind: "finish", blocks: [{ kind: "evidence", ref: "r1" }] }
    const candidate = {
        version: 2, title: "入账用户",
        queries: [{ id: "people", datasourceId: id, sql: "SELECT DISTINCT person FROM flow WHERE stage = :stage ORDER BY person", parameters: { stage: "posted" }, limit: 1 }],
        components: [{ id: "list", type: "table", title: "名单", queryId: "people" }],
    }
    const proposal = toolCall("propose_workspace", { mode: "create", presentation: "live", candidate })
    const schema = toolCall("describe_dataset", { ...target, delivery: { goal: "answer", requirements: [{ requirement: input.instruction }] } })
    const steps = [schema, show, toolCall("list_datasets", { delivery: { goal: "create", requirements: [{ requirement: "有哪些充值的人" }] } }), describe,
        toolCall("list_workspace_capabilities", { category: "component" }), proposal, schema, show]
    const sent: string[] = []
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
        sent.push(String(init.body))
        return Response.json(chatToolReply(steps.shift(), "assistant_step"))
    })
    const first = await post("assistant/turns", input)
    assert.equal(first.statusCode, 200, first.body)
    const evidence = assistantResponseSchema.parse(first.json()).blocks[0]
    assert.ok(evidence?.kind === "evidence" && evidence.rows.some(({ cells }) => cells[0] === "person"))
    const next = await post("assistant/turns", { ...input, requestId: randomUUID(), instruction: "有哪些充值的人" })
    assert.equal(next.statusCode, 200, next.body)
    const response = assistantResponseSchema.parse(next.json())
    const [draft] = response.blocks
    assert.ok(draft?.kind === "draft" && draft.presentation === "live")
    assert.match(draft.document.queries[0]?.sql ?? "", /SELECT DISTINCT/)
    assert.doesNotMatch(next.body, /personal-|restricted-private/)
    const page = (offset: number, session = cookie) => post("workspaces/preview", {
        document: draft.document, componentId: "list", params: { offset },
    }, session)
    const firstPage = await page(0)
    assert.equal(firstPage.statusCode, 200, firstPage.body)
    assert.deepEqual(firstPage.json(), { rows: [{ person: "personal-A" }], hasMore: true })
    assert.deepEqual((await page(1)).json(), { rows: [{ person: "personal-C" }], hasMore: false })
    assert.deepEqual((await page(0)).json(), firstPage.json())
    assert.equal((await page(0, "")).statusCode, 401)
    assert.equal((await page(1_000_001)).statusCode, 400)
    assert.equal((await post("assistant/records-page", { requestId: randomUUID(), pageRef: "expired" })).statusCode, 404)
    assert.equal(sent.length, 6)
    const created = await post("workspaces", draft.document)
    assert.equal(created.statusCode, 201, created.body)
    const { id: workspaceId, revision } = created.json()
    const reopened = await post("workspaces/" + workspaceId + "/query", { revision, componentId: "list" })
    assert.deepEqual(reopened.json(), firstPage.json())
    assert.equal(sent.length, 6)
    assert.equal((await post("assistant/turns", { ...input, requestId: randomUUID() })).statusCode, 200)
    assert.equal(sent.length, 8)
    assert.doesNotMatch(sent.join(""), /query_records|internal_note|personal-|restricted-private/)
    assert.equal((await saveScope(2, ["stage"])).statusCode, 200)
    for (const offset of [0, 1]) {
        const denied = await page(offset)
        assert.equal(denied.statusCode, 400)
        assert.doesNotMatch(denied.body, /personal-|restricted-private/)
    }
})

test("revoking a session during the shared preview prevents delivery even after the database responds", async (t) => {
    const { app, createSqliteFile, createSource, login } = await createFixture(t)
    const cookie = await login()
    const headers = { ...WRITE_HEADERS, cookie }
    const datasourceId = await createSource(cookie, "临时", createSqliteFile("ok", ["private-row"]))
    const document = {
        version: 2, title: "示例", queries: [{ id: "q", operation: queryOperation, datasourceId, table: "records", fields: ["name"], sql: "SELECT name FROM records" }],
        components: [{ id: "c", type: "table", queryId: "q", title: "列表" }],
    }
    const execute = DatasourceService.prototype.execute
    t.mock.method(DatasourceService.prototype, "execute", async function (this: DatasourceService, ...args: Parameters<typeof execute>) {
        const rows = await execute.apply(this, args)
        const logout = await app.inject({ method: "POST", url: "/api/auth/logout", headers })
        assert.ok(logout.statusCode < 300)
        return rows
    })
    const result = await app.inject({ method: "POST", url: "/api/workspaces/preview", headers, payload: { document, componentId: "c" } })
    assert.equal(result.statusCode, 401, result.body)
    assert.doesNotMatch(result.body, /private-row/)
})

test("SQL and named bindings are passed intact without allocating private control tokens", () => {
    const query = { id: "row", operation: queryOperation, datasourceId: randomUUID(), table: "flow", fields: ["person"],
        sql: "SELECT person FROM flow WHERE stage = :stage", parameters: { stage: "private-state" } }
    const doc = workspaceDocumentSchema.parse({ version: 2, title: "查询", queries: [query],
        components: [{ type: "table", id: "list", title: "明细", queryId: "row" }] })
    const { current, values } = redactFilters(doc)
    assert.ok(current)
    assert.deepEqual(current.queries, doc.queries)
    assert.equal(values.size, 0)
    assert.deepEqual(restoreFilters(current, values), doc)
    const changed = { ...current, queries: [{ ...current.queries[0]!, parameters: { stage: "next" } }] }
    assert.deepEqual(restoreFilters(changed, values), changed)
})
