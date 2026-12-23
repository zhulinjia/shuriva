import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { test } from "node:test"
import Database from "better-sqlite3"
import { seedModelService } from "../fixtures/model-service.js"
import { DatasourceService } from "../../server/datasources/service.js"
import { redactFilters, restoreFilters } from "../../server/ai/workspace-filter-values.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { assistantResponseSchema } from "../../shared/schemas/assistant-turn.js"
import { assertClarification, assistantInput, finishDraft, toolCall, turnOptions, type MockContext } from "../fixtures/assistant-input.js"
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
            aiScope: { mode: "selected", tables: [{ name: "flow", columns }] },
        },
    })
    assert.equal((await saveScope(0, ["person", "stage"])).statusCode, 200)
    const post = (path: string, payload: object, session = cookie) => app.inject({
        method: "POST", url: "/api/" + path, headers: { ...WRITE_HEADERS, cookie: session, "x-shuriva-page-info": "1" }, payload,
    })
    const target = { sourceId: id, tableName: "flow" }
    const describe = toolCall("describe_dataset", target)
    const show = { kind: "finish", blocks: [{ kind: "evidence", ref: "r1" }] }
    const candidate = {
        version: 2, title: "入账用户",
        queries: [{ id: "people", datasourceId: id, table: "flow", fields: ["person"], distinct: true,
            filters: [{ field: "stage", operator: "eq", value: "posted" }], limit: 1 }],
        components: [{ id: "list", type: "table", title: "名单", queryId: "people" }],
    }
    const proposal = toolCall("propose_workspace", { mode: "create", presentation: "live", candidate })
    const steps = [describe, show, toolCall("list_datasets", {}), describe,
        toolCall("list_workspace_capabilities", { category: "component" }), proposal, finishDraft("r4"), describe, show]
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
    assert.equal(draft.document.queries[0]?.distinct, true)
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
    assert.equal(sent.length, 7)
    const created = await post("workspaces", draft.document)
    assert.equal(created.statusCode, 201, created.body)
    const { id: workspaceId, revision } = created.json()
    const reopened = await post("workspaces/" + workspaceId + "/query", { revision, componentId: "list" })
    assert.deepEqual(reopened.json(), firstPage.json())
    assert.equal(sent.length, 7)
    assert.equal((await post("assistant/turns", { ...input, requestId: randomUUID() })).statusCode, 200)
    assert.equal(sent.length, 9)
    assert.doesNotMatch(sent.join(""), /query_records|internal_note|personal-|restricted-private/)
    assert.equal((await saveScope(1, ["stage"])).statusCode, 200)
    for (const offset of [0, 1]) {
        const denied = await page(offset)
        assert.equal(denied.statusCode, 400)
        assert.doesNotMatch(denied.body, /personal-|restricted-private/)
    }
})

function scenario(engine: "mysql" | "sqlite" = "sqlite", type = "TEXT", instruction = "列出符合条件的对象", field = "key_" + randomUUID()) {
    const sourceId = randomUUID()
    const tableName = "events_" + randomUUID()
    const target = { sourceId, tableName }
    const plan = { id: "q", datasourceId: sourceId, table: tableName, fields: [field], limit: 1 }
    const input = assistantInput({ instruction, datasourceIds: [sourceId] })
    const state = { queries: 0, schemaChanged: false }
    const columns = [field, ...Array.from({ length: 40 }, (_, index) => "extra_" + index)]
    const sources = {
        getPublic: () => ({ id: sourceId, engine, name: "测试" }),
        describe: async () => ({
            tables: [{ name: tableName, columns: [...columns, "hidden"].map((name) => ({ name, type: state.schemaChanged ? "INT" : type })) }],
            preferences: {
                ...emptyDatasourcePreferences(),
                aiScope: { mode: "selected" as const, tables: [{ name: tableName, columns }] },
            },
            warnings: [],
        }),
        isScopeCurrent: () => true,
        async execute() {
            state.queries++
            throw new Error("Model turns cannot execute queries")
        },
    }
    function run(args: object, options: { skipDescribe?: boolean; changeSchema?: boolean; layout?: boolean; defaultValue?: string } = {}) {
        const assistant = new WorkspaceAssistant(sources, () => ({
            async request(context) {
                if ((context as MockContext).results.at(-1)?.tool === "propose_workspace") return finishDraft("r2")
                if (!options.skipDescribe && !(context as MockContext).results.length) return toolCall("describe_dataset", target)
                if (options.changeSchema) state.schemaChanged = true
                return toolCall("propose_workspace", { mode: "create", presentation: options.layout ? undefined : "live", candidate: {
                    version: 2, title: "示例", queries: [{ ...plan, ...args }],
                    components: [{ type: "table", id: "list", title: "表", queryId: "q",
                        controls: options.defaultValue && [{ id: "c", label: "状态", operator: "eq", field, valueType: "text", defaultValue: options.defaultValue }],
                    }],
                } })
            },
        }))
        return { response: assistant.turn(input, turnOptions) }
    }
    return { run, state, field }
}

test("only observed authorized projections and typed filters can reach the database", async () => {
    const { run, state, field } = scenario()
    const filter = (field: string) => ({ filters: [{ field, operator: "eq", value: "unknown" }] })
    for (const args of [
        { datasourceId: randomUUID() }, { fields: ["hidden"] }, filter("hidden"), { fields: ["extra_39"] },
        { fields: [field, field] }, { limit: 201 }, { sql: "raw" }, { lookup: {} }, { offset: -1 }, { aggregates: [{ fn: "count", as: "n", field: "hidden" }], fields: ["n"] },
    ]) {
        assertClarification(await run(args).response)
    }
    const [draft] = await run(filter(field)).response
    assert.ok(draft?.kind === "draft")
    assert.deepEqual(draft.document.queries[0]?.filters, filter(field).filters)
    assertClarification(await run({}, { skipDescribe: true }).response)
    await assert.rejects(run({}, { changeSchema: true }).response, { reason: "ai_source_scope_changed" })
    assert.equal(state.queries, 0)
})

test("record filters respect the same field types and exact integer limits as saved queries", async () => {
    for (const [type, value] of [["TEXT", 0], ["BIGINT", "18446744073709551616"], ["BIGINT", Number.MAX_SAFE_INTEGER + 1]] as const) {
        const { run, state, field } = scenario("mysql", type, "查值为 " + value + " 的记录")
        assertClarification(await run({ filters: [{ field, operator: "eq", value }] }).response)
        assert.equal(state.queries, 0)
    }
    const value = "9007199254740993"
    const { run, field } = scenario("mysql", "BIGINT", "查值为 " + value + " 的记录")
    const [draft] = await run({ filters: [{ field, operator: "eq", value }] }).response
    assert.ok(draft?.kind === "draft" && draft.document.queries[0]?.filters[0]?.value === value)
})

test("fixed literals are validated without comparing a substring against the instruction", async () => {
    const { run, state, field } = scenario("sqlite", "TEXT", "我想查查有哪些「充值」的人")
    const filter = (value: string) => ({ filters: [{ field, operator: "eq", value }] })
    for (const value of ["充", "充值", "另一个值"]) {
        const [draft] = await run(filter(value)).response
        assert.ok(draft?.kind === "draft")
        assert.deepEqual(draft.document.queries[0]?.filters, filter(value).filters)
    }
    assert.equal(state.queries, 0)
})

test("revoking a session during the shared preview prevents delivery even after the database responds", async (t) => {
    const { app, createSqliteFile, createSource, login } = await createFixture(t)
    const cookie = await login()
    const headers = { ...WRITE_HEADERS, cookie }
    const datasourceId = await createSource(cookie, "临时", createSqliteFile("ok", ["private-row"]))
    const document = {
        version: 2, title: "示例", queries: [{ id: "q", datasourceId, table: "records", fields: ["name"] }],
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

test("aggregate filter tokens stay on their original measure and cannot be moved or silently removed", () => {
    const doc = workspaceDocumentSchema.parse({
        version: 2, title: "汇总", components: [{ type: "table", id: "view", queryId: "q", title: "汇总" }],
        queries: [{ id: "q", table: "ledger", datasourceId: randomUUID(), fields: ["total"],
            aggregates: [{ fn: "sum", field: "net", as: "total" }], having: [{ field: "total", operator: "gt", value: 876543 }] }],
    })
    const { current, values } = redactFilters(doc)
    assert.ok(current && !JSON.stringify(current).includes("876543"))
    assert.deepEqual(restoreFilters(current, values), doc)
    const other = structuredClone(current)
    other.queries[0]!.aggregates![0]!.field = "tax"
    assert.throws(() => restoreFilters(other, values))
    other.queries[0]!.having = []
    assert.throws(() => restoreFilters(other, values))
})

test("the submitted constants survive layout, grouped and default-value compilation", async () => {
    const { run, state, field } = scenario()
    for (const instruction of ["使用默认值", "默认状态不要设为已审核", "do not default to PAID"]) {
        const source = scenario("sqlite", "TEXT", instruction, "stage")
        const [reply] = await source.run({}, { defaultValue: "PAID" }).response
        assert.ok(reply?.kind === "draft")
        const table = reply.document.components[0]
        assert.ok(table?.type === "table" && table.controls?.[0]?.defaultValue === "PAID")
    }
    const grouped = { groupBy: [field], filters: [{ field, operator: "eq", value: "guess" }] }
    for (const item of [
        run({ filters: grouped.filters }, { layout: true }),
        run(grouped, { layout: true }),
    ]) {
        const [draft] = await item.response
        assert.ok(draft?.kind === "draft")
        assert.deepEqual(draft.document.queries[0]?.filters, grouped.filters)
    }
    assert.equal(state.queries, 0)
})

test("reusing a grouped alias cannot rebind a protected threshold to another physical dimension", () => {
    const doc = workspaceDocumentSchema.parse({
        version: 2, title: "汇总", components: [{ type: "table", id: "view", queryId: "q", title: "汇总" }],
        queries: [{ id: "q", table: "ledger", datasourceId: randomUUID(), fields: ["dimension", "total"],
            lookup: { relationId: randomUUID(), fields: [{ field: "city", as: "dimension" }] },
            groupBy: ["dimension"], aggregates: [{ fn: "sum", field: "net", as: "total" }],
            having: [{ field: "total", operator: "gt", value: 33 }] }],
    })
    const { current, values } = redactFilters(doc)
    assert.ok(current)
    const changed = structuredClone(current)
    changed.queries[0]!.lookup!.fields[0]!.field = "region"
    assert.throws(() => restoreFilters(changed, values))
    const swapped = structuredClone(current)
    swapped.queries[0]!.lookup!.relationId = randomUUID()
    assert.throws(() => restoreFilters(swapped, values))
})
