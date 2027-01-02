import { nativeQuery, testAccess } from "../fixtures/native-query.js"
import { queryOperation } from "../../shared/schemas/workspace-query.js"
import assert from "node:assert/strict"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import Database from "better-sqlite3"
import { ReadActionCatalog } from "../../server/actions/read-catalog.js"
import { MetadataStore } from "../../server/datasources/metadata-store.js"
import { createDatasourceModule } from "../../server/datasources/module.js"
import { ApiTransfers } from "../../server/workspaces/api-transfer.js"
import { WorkspaceStore } from "../../server/workspaces/store.js"
import type { ApiPrepare, ApiRecordRequest } from "../../shared/schemas/api-action.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { canTransferFrom } from "../../shared/workspace-api-transfer.js"
import { apiFixture, operation } from "../fixtures/api-origin.js"

const signal = new AbortController().signal
const session = "session-A"
const write = operation({
    id: "send", name: "提交", path: "/submit", method: "POST", kind: "write", fields: [],
    inputs: [{ key: "key", type: "integer" }, { key: "text", type: "string" }, { key: "reason", type: "string" },
        { key: "constant", type: "integer" }, { key: "many", type: "integer", list: true }],
    constants: { constant: 9 },
})

function choose(request: ApiRecordRequest, rowRef: string): ApiPrepare {
    const { workspaceId, revision, actionId, componentId, params } = request
    return { workspaceId, revision, actionId, inputs: { reason: "人工输入" },
        transfer: { componentId, params, allowed: true, rowRef, mappings: [
            { field: "id", input: "key" }, { field: "name", input: "text" },
        ] } }
}

async function setup(t: TestContext, batch?: number) {
    const records = [{ id: 1, name: "A", secret: "restricted" }]
    const { storage, calls, source, save } = await apiFixture(t, () => ({ items: records }))
    const target = await save({ ...source, operations: [write] })
    const store = new WorkspaceStore(storage)
    const { sources } = createDatasourceModule(storage, store)
    const transfer = new ApiTransfers(storage, sources, store.requireWorkspace.bind(store), new ReadActionCatalog())
    function bind(query: object, type: "table" | "detail" = "table", rest = {}) {
        const document = workspaceDocumentSchema.parse({ version: 3, title: "工作台", queries: [{ id: "q", operation: queryOperation, ...query }],
            components: [{ id: "list", type, title: "名单", queryId: "q", ...rest }],
            apiActions: [{ id: "action", operationId: "send", datasourceId: target.id, revision: target.revisions.send }],
        })
        const { id, revision } = store.create(document)
        return { workspaceId: id, revision, componentId: "list", actionId: "action" }
    }
    const read = operation({
        ai: false, identity: "id", inputs: [{ key: "term", type: "string", required: true }],
        fields: [
            { key: "id", path: ["id"], type: "integer" }, { key: "name", path: ["name"], type: "string" },
            { key: "secret", path: ["secret"], type: "string", ai: false },
            { key: "created", path: ["created"], type: "string", format: "date", nullable: true },
        ],
    })
    if (batch) {
        read.inputs.push({ key: "page", type: "integer" }, { key: "size", type: "integer", choices: [String(batch)] })
        read.page = { kind: "page", position: "page", size: "size" }
    }
    const rest = await save({ ...source, operations: [read] })
    const query = { datasourceId: rest.id, fields: ["id", "name"], table: "directory", sql: "SELECT id, name FROM directory",
        api: { revision: rest.revisions.directory } }
    const request = { ...bind(query), params: { inputs: { term: "A" }, size: 2 } }
    return { transfer, bind, request, calls, records, store, sources, storage, query }
}

test("external references bind exact read inputs, workspace, session, row and mapping, without sending any write", async t => {
    const { transfer, bind, request, calls, records, query, sources } = await setup(t)
    try {
        const checked = await transfer.rows({ ...request, params: undefined, checkOnly: true }, session, signal)
        assert.deepEqual(checked.rows, [])
        assert.deepEqual(checked.fields, [])
        await assert.rejects(transfer.rows({ ...request, checkOnly: true }, session, signal), { code: "forbidden" })
        assert.equal(calls.length, 0)
        const result = await transfer.rows(request, session, signal)
        assert.deepEqual(result.fields, ["id", "name"])
        assert.deepEqual(result.types, { id: "integer", name: "string" })
        assert.deepEqual(result.rows[0]?.values, { id: 1, name: "A" })
        assert.doesNotMatch(JSON.stringify(result), /restricted|secret/)
        const input = choose(request, result.rows[0]!.rowRef)
        const other = bind(query)
        await assert.rejects(transfer.resolve(input, "B", signal))
        await assert.rejects(transfer.resolve({ ...input, workspaceId: other.workspaceId }, session, signal))
        await assert.rejects(transfer.resolve({ ...input, transfer: { ...input.transfer!,
            params: { inputs: { term: "changed" } } } }, session, signal))
        const expires = Number(input.transfer!.rowRef.split(".")[0])
        const clock = t.mock.method(Date, "now", () => expires)
        await assert.rejects(transfer.resolve(input, session, signal))
        clock.mock.restore()
        assert.deepEqual(calls, ["/list?term=A"])
        const resolved = await transfer.resolve(input, session, signal)
        assert.deepEqual(resolved.inputs, { key: 1, text: "A", reason: "人工输入" })
        assert.doesNotThrow(resolved.assertCurrent)
        const otherMap = await transfer.resolve({ ...input, transfer: { ...input.transfer!,
            mappings: [{ field: "id", input: "key" }] } }, session, signal)
        assert.notEqual(otherMap.proof, resolved.proof)
        for (const mapping of [{ field: "secret", input: "text" },
            { field: "id", input: "text" }, { field: "id", input: "many" }, { field: "id", input: "constant" },
            { field: "name", input: "reason" }]) {
            await assert.rejects(transfer.resolve({ ...input, transfer: { ...input.transfer!, mappings: [mapping] } }, session, signal))
        }
        records[0]!.name = "new"
        await assert.rejects(transfer.resolve(input, session, signal), { code: "conflict" })
        records.push({ ...records[0]! })
        await assert.rejects(transfer.rows(request, session, signal))
        records[1]!.id = 2
        assert.equal((await transfer.rows(request, session, signal)).rows.length, 2)
        const ambiguous = { ...bind(query, "detail"), params: request.params }
        await assert.rejects(transfer.rows(ambiguous, session, signal), { code: "forbidden" })
        records.push({ ...records[0]!, id: 3 })
        await assert.rejects(transfer.rows(request, session, signal))
        assert.ok(calls.every(url => url === "/list?term=A"))
    } finally { await sources.close() }
})

test("action candidates validate the whole configured API batch and only return the component limit", async t => {
    const { transfer, bind, calls, records, query, sources } = await setup(t, 20)
    try {
        for (let id = 2; id <= 20; id++) records.push({ id, name: "item-" + id, secret: "restricted" })
        const request = { ...bind({ ...query, limit: 10 }), params: { inputs: { term: "A" } } }
        const period = { field: "created", range: { type: "rolling", unit: "day", count: 7 } }
        for (const type of ["table", "detail"] as const) {
            const filtered = { ...bind(query, type, { period }), params: request.params }
            await assert.rejects(transfer.rows({ ...filtered, params: undefined, checkOnly: true }, session, signal), { code: "forbidden" })
            await assert.rejects(transfer.rows(filtered, session, signal), { code: "forbidden" })
        }
        assert.deepEqual(calls, [])
        const result = await transfer.rows(request, session, signal)
        assert.equal(result.rows.length, 10)
        assert.doesNotMatch(JSON.stringify(result), /item-11|restricted|secret/)
        assert.equal(calls.length, 1)
        const input = choose(request, result.rows[9]!.rowRef)
        const resolved = await transfer.resolve(input, session, signal)
        assert.deepEqual(resolved.inputs, { key: 10, text: "item-10", reason: "人工输入" })
        assert.equal(calls.length, 2)
        records[9]!.name = "changed"
        await assert.rejects(transfer.resolve(input, session, signal), { code: "conflict" })
        const smaller = { ...request, params: { ...request.params, size: 3 } }
        assert.equal((await transfer.rows(smaller, session, signal)).rows.length, 3)
        records[19]!.id = 1
        await assert.rejects(transfer.rows(request, session, signal), { code: "forbidden" })
        records[19]!.id = 20
        records.push({ id: 21, name: "excess", secret: "restricted" })
        await assert.rejects(transfer.rows(request, session, signal), { code: "forbidden" })
        assert.ok(calls.every(url => url === "/list?term=A&page=1&size=20"))
    } finally { await sources.close() }
})

test("SQLite query predicates, read permissions, hidden fields and live record checks apply before transfer", async t => {
    const { storage, bind, transfer, sources, calls } = await setup(t)
    const path = join(storage.dataDir, "isolated-records.sqlite")
    const db = new Database(path)
    try {
        db.exec(`CREATE TABLE people(id INTEGER PRIMARY KEY NOT NULL, name TEXT, secret TEXT, private_note TEXT, hidden TEXT, long TEXT, tenant TEXT, status TEXT, created DATE);
            INSERT INTO people VALUES
            (1, 'A', 'restricted', 'restricted', 'restricted', 'text', 'mine', 'YES', '2026-01-31'),
            (2, 'other', '', '', '', '', 'other', 'YES', '2026-01-31'),
            (3, 'excluded', '', '', '', '', 'mine', 'NO', '2026-01-31')`)
        db.prepare("UPDATE people SET long=? WHERE id=1").run("x".repeat(4001))
        const { id } = await sources.create({ name: "隔离名单", engine: "sqlite", config: { path } })
        const metadata = new MetadataStore(storage)
        const schema = await sources.describe(id)
        const access = testAccess(schema.tables)
        access.tables[0]!.columns = access.tables[0]!.columns.filter(column => !["secret", "private_note"].includes(column.name))
        metadata.save(id, { ...metadata.read(id), access })
        const query = nativeQuery(id, "SELECT id, name, hidden, long FROM people WHERE tenant = :tenant AND status = :status",
            "people", ["id", "name", "hidden", "long"], { identity: "id", parameters: { tenant: "mine", status: "YES" } })
        const request = bind(query, "table", { columns: [{ field: "hidden", hidden: true }] })
        const result = await transfer.rows(request, session, signal)
        assert.deepEqual(result.fields, ["id", "name"])
        assert.deepEqual(result.rows.map(row => row.values), [{ id: 1, name: "A" }])
        const limited = bind(query, "table", { period: { field: "created", range: {
            type: "fixed", from: "2026-01-31", to: "2026-01-31",
        } } })
        const dated = await transfer.rows(limited, session, signal)
        assert.equal(dated.rows.length, 1)
        const selected = choose(limited, dated.rows[0]!.rowRef)
        db.prepare("UPDATE people SET created='2026-02-01' WHERE id=1").run()
        await assert.rejects(transfer.resolve(selected, session, signal))
        await assert.rejects(transfer.rows({ ...request, params: { inputs: {} } }, session, signal))
        await assert.rejects(transfer.rows(bind({ ...query, identity: undefined, sql: "SELECT name FROM people", fields: ["name"] }), session, signal))
        const input = choose(request, result.rows[0]!.rowRef)
        const snapshot = await transfer.resolve(input, session, signal)
        assert.deepEqual(snapshot.inputs, { key: 1, text: "A", reason: "人工输入" })
        db.prepare("UPDATE people SET name='changed' WHERE id=1").run()
        await assert.rejects(transfer.resolve(input, session, signal), { code: "conflict" })
        const detail = bind(query, "detail", { sections: [{ title: "姓名", fields: [{ field: "name" }, { field: "id" }] }] })
        assert.deepEqual((await transfer.rows(detail, session, signal)).fields, ["id", "name"])
        metadata.save(id, { ...metadata.read(id), access: { version: 3, tables: [] } })
        assert.throws(snapshot.assertCurrent)
        await assert.rejects(transfer.rows(request, session, signal))
        assert.deepEqual(calls, [])
    } finally { db.close(); await sources.close() }
})

test("unbound, non-independent and SQL components without a verified identity cannot supply action fields", () => {
    const query = nativeQuery("733a91c3-d1df-49c3-b200-992bb22d4b07", "SELECT id FROM people", "people", ["id"], { identity: "id" })
    const table = { id: "t", type: "table", queryId: "q", title: "表" }
    const doc = { version: 3, title: "表", components: [table], queries: [query] }
    assert.equal(canTransferFrom(workspaceDocumentSchema.parse(doc), "missing"), false)
    assert.equal(canTransferFrom(workspaceDocumentSchema.parse({ ...doc, queries: [{ ...query, identity: undefined }] }), "t"), false)
    const linked = workspaceDocumentSchema.parse({ ...doc, components: [table, { id: "d", type: "detail", title: "详情",
        queryId: "q", rowFrom: { componentId: "t", keyField: "id" } }] })
    assert.equal(canTransferFrom(linked, "t"), false)
    assert.equal(canTransferFrom(linked, "d"), false)
})
