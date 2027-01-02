import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { buildSchema, graphqlSync } from "graphql"
import { importGraphql } from "../../server/datasources/api/graphql.js"
import { ApiService } from "../../server/datasources/api/service.js"
import { ApiStore } from "../../server/datasources/api/store.js"
import { MetadataStore } from "../../server/datasources/metadata-store.js"
import type { ApiReadParams, ApiSource } from "../../shared/schemas/api-source.js"
import { queryOperation, type WorkspaceQuery } from "../../shared/schemas/workspace-query.js"
import { apiFixture, operation } from "../fixtures/api-origin.js"

const signal = new AbortController().signal

async function setup(t: TestContext, respond: Parameters<typeof apiFixture>[1]) {
    const { calls, source, storage, save } = await apiFixture(t, respond)
    const api = new ApiService(new ApiStore(storage, new MetadataStore(storage)))
    t.after(() => api.close())
    async function bind(input: ApiSource = source, fields = ["name"]): Promise<WorkspaceQuery> {
        const { id, revisions } = await save(input)
        const table = input.operations[0]!.id
        return { operation: queryOperation, id: "records", datasourceId: id, table, api: { revision: revisions[table]! },
            sql: "SELECT " + fields.join(", ") + " FROM " + table, fields, limit: 2, filters: [], offset: 0 }
    }
    return { api, source, bind, calls }
}

test("REST projections select only declared fields and reject invalid bindings before any outbound call", async t => {
    const { api, source, bind, calls } = await setup(t, () => ({
        items: [1, 2, 3].map(id => ({ profile: { name: "name" + id, private: "user-visible" }, extra: "hidden" })),
    }))
    source.operations = [
        operation({ fields: [...operation().fields, { key: "private", type: "string", path: ["profile", "private"], ai: false }] }),
        operation({ id: "paused", enabled: false }),
        operation({ id: "apply", method: "POST", kind: "write" }),
    ]
    const query = await bind(source, ["name", "private"])
    const { revisions } = api.settings(query.datasourceId)
    const params = { inputs: {} }
    for (const table of ["paused", "apply"]) {
        await assert.rejects(api.read({ ...query, table, api: { revision: revisions[table]! } }, params, false, "a", signal),
            { code: "forbidden" })
    }
    await assert.rejects(api.read(query, params, true, "a", signal), { code: "forbidden" })
    await assert.rejects(api.read({ ...query, api: { revision: "a".repeat(64) } }, params, false, "a", signal), { code: "conflict" })
    for (const patch of [{ fields: ["extra"] }, { fields: ["name", "name"] }, { sql: "SELECT 1" }, { api: undefined }]) {
        await assert.rejects(api.read({ ...query, ...patch }, params, false, "a", signal), { code: "invalid_input" })
    }
    await assert.rejects(api.read(query, { inputs: { limit: 200 } }, false, "a", signal))
    await assert.rejects(api.read(query, { ...params, page: 2 }, false, "a", signal))
    assert.equal(calls.length, 0)
    const page = await api.read(query, { ...params, size: 200 }, false, "a", signal)
    assert.deepEqual(page.rows, [{ name: "name1", private: "user-visible" }, { name: "name2", private: "user-visible" }])
    assert.ok(page.truncated)
    assert.doesNotMatch(JSON.stringify(page), /hidden/)
    assert.equal(calls.length, 1)
})

test("page and offset sort and send only declared parameters while preserving proven totals", async t => {
    const { api, source, bind, calls } = await setup(t, url => {
        const u = new URL(url, "http://localhost")
        const n = Number(u.searchParams.get("from"))
        const start = u.pathname === "/offset" ? n : (n - 1) * 2
        const items = [1, 2, 3, 4, 5].slice(start, start + 2).map(id => ({ profile: { name: String(id) } }))
        return { items, total: 5 }
    })
    for (const kind of ["page", "offset"] as const) {
        source.operations = [operation({ path: "/" + kind, automatic: true,
            inputs: [{ key: "size", type: "integer" }, { key: "from", type: "integer" },
                { key: "sort", type: "string" }, { key: "direction", type: "string" }],
            order: { field: "sort", direction: "direction", allowed: ["name"] },
            page: { kind, position: "from", size: "size", total: ["total"] } })]
        const q = await bind()
        const sort = { field: "name", direction: "asc" as const }
        await assert.rejects(api.read(q, { inputs: { from: 4 } }, false, "a", signal))
        await assert.rejects(api.read(q, { inputs: {}, sort: { ...sort, field: "other" } }, false, "a", signal))
        for (const page of [1, 2, 3]) {
            const result = await api.read(q, { inputs: {}, size: 25, page, sort }, true, "a", signal)
            assert.equal(result.total, 5)
            assert.equal(result.more, page < 3)
            assert.equal(result.rows.length, page < 3 ? 2 : 1)
            assert.equal(result.rows[0]?.name, String(2 * page - 1))
            assert.equal(calls.at(-1), "/" + kind + "?size=2&from=" + (kind === "page" ? page : (page - 1) * 2) +
                "&sort=name&direction=asc")
        }
    }
    assert.equal(calls.length, 6)
})

test("cursor handles bind the scope, operation, input and size, expire and break cycles", async t => {
    const { api, source, bind, calls } = await setup(t, url => ({
        items: [{ profile: { name: "A" } }], next: url.includes("after=privateA") ? "privateB" : "privateA",
    }))
    source.operations = [operation({ inputs: [{ key: "filter", type: "string" }, { key: "after", type: "string" },
        { key: "size", type: "integer" }], page: { kind: "cursor", next: ["next"], position: "after", size: "size" } })]
    const query = await bind()
    const inputs = { filter: "abc" }
    const first = await api.read(query, { inputs }, false, "a", signal)
    assert.ok(first.more && first.cursor)
    assert.doesNotMatch(JSON.stringify(first), /private/)
    const params = { inputs, cursor: first.cursor }
    await assert.rejects(api.read(query, params, false, "b", signal))
    await assert.rejects(api.read({ ...query, id: "other" }, params, false, "a", signal))
    const changes: Partial<ApiReadParams>[] = [
        { inputs: { filter: "other" } }, { size: 1 }, { cursor: "privateA" }, { inputs: { after: "forged" } },
    ]
    for (const change of changes) {
        await assert.rejects(api.read(query, { ...params, ...change }, false, "a", signal))
    }
    assert.equal(calls.length, 1)
    const second = await api.read(query, params, false, "a", signal)
    assert.ok(second.more && second.cursor)
    assert.equal(calls.at(-1), "/list?filter=abc&after=privateA&size=2")
    await assert.rejects(api.read(query, { inputs, cursor: second.cursor }, false, "a", signal), { code: "upstream_failure" })
    const expired = Date.now() + 301_000
    t.mock.method(Date, "now", () => expired)
    await assert.rejects(api.read(query, params, false, "a", signal), { code: "invalid_input" })
    assert.equal(calls.length, 3)
})

test("GraphQL uses only selected fields, returns partial status and keeps upstream diagnostics private", async t => {
    const sdl = "type Query { members: [Member!]! } type Member { name: String!, note: String, extra: String }"
    const schema = buildSchema(sdl)
    let query = ""
    const { api, source, bind } = await setup(t, (_url, raw) => {
        query = JSON.parse(raw).query
        return graphqlSync({ schema, source: query, rootValue: {
            members: [{ name: "A", extra: "private", note() { throw Error("private") } }],
        } })
    })
    const discovered = importGraphql(sdl)
    const op = discovered.operations[0]!
    const q = await bind({ ...source, engine: "graphql", schema: discovered.schema, operations: [{ ...op, enabled: true }] },
        ["name", "note"])
    const result = await api.read(q, { inputs: {} }, false, "a", signal)
    assert.deepEqual(result.rows, [{ name: "A", note: null }])
    assert.equal(result.partial, true)
    assert.doesNotMatch(query, /extra/)
    assert.doesNotMatch(JSON.stringify(result), /private|errors|locations/)
})

test("GraphQL date scalars keep their wire type, validate the declared format and invalidate a changed binding", async t => {
    const sdl = "scalar DateTime type Query { items: [Item!]! } type Item { sentAt: DateTime!, note: String! }"
    const schema = buildSchema(sdl)
    let sentAt = "2024-02-29T05:02:01+08:00"
    const { api, source, bind, calls } = await setup(t, (_url, raw) => graphqlSync({
        schema, source: JSON.parse(raw).query, rootValue: { items: [{ sentAt, note: "original" }] },
    }))
    const discovered = importGraphql(sdl)
    const op = discovered.operations[0]!
    const field = op.fields.find(f => f.key === "sentAt")!
    assert.equal(field.type, "string")
    assert.equal(field.format, undefined)
    field.format = "datetime"
    const q = await bind({ ...source, engine: "graphql", schema: discovered.schema,
        operations: [{ ...op, enabled: true }] }, ["sentAt"])
    const columns = api.describe(q.datasourceId).tables[0]!.columns
    assert.deepEqual(columns.map(c => [c.name, c.type]), [["sentAt", "DATETIME"], ["note", "TEXT"]])
    const read = () => api.read(q, { inputs: {} }, false, "a", signal)
    assert.deepEqual((await read()).rows, [{ sentAt }])
    sentAt = "invalid"
    await assert.rejects(read(), { code: "upstream_failure" })
    const saved = api.settings(q.datasourceId)
    saved.source.operations[0]!.fields[0]!.format = "date"
    api.save({ source: saved.source, revision: saved.revision }, q.datasourceId)
    assert.equal(api.describe(q.datasourceId).tables[0]!.columns[0]!.type, "DATE")
    await assert.rejects(read(), { code: "conflict" })
    assert.equal(calls.length, 2)
})

test("configuration changes during a request block the response", async t => {
    let revoke = () => {}
    const { api, bind, calls } = await setup(t, () => {
        revoke()
        return { items: [{ profile: { name: "private" } }] }
    })
    const query = await bind()
    revoke = () => {
        const { source, revision } = api.settings(query.datasourceId)
        source.operations[0]!.enabled = false
        api.save({ source, revision }, query.datasourceId)
    }
    await assert.rejects(api.read(query, { inputs: {} }, false, "a", signal), { code: "conflict" })
    assert.equal(calls.length, 1)
})
