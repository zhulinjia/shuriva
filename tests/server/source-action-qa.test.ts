import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import test from "node:test"
import { parse } from "csv-parse/sync"
import { NotePolicy } from "../../server/actions/note-policy.js"
import { canUseOutput } from "../../server/datasources/access-policy.js"
import { ReadActionCatalog } from "../../server/actions/read-catalog.js"
import { WorkflowPolicy } from "../../server/actions/workflow-policy.js"
import { prepareSources } from "../../server/ai/generation-sources.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import type { SourceAccess } from "../../shared/schemas/source-access.js"
import { nativeQuery, testAccess, readableField } from "../fixtures/native-query.js"
import { workspaceResponseSchema } from "../../shared/schemas/workspace-response.js"
import { workflowFixture, workflowHttp } from "../fixtures/workflow-pilot.js"
import { createFixture, WRITE_HEADERS } from "./fixture.js"
import { NoteLedger } from "../../server/actions/note-ledger.js"
import { NoteService } from "../../server/actions/note-service.js"
import type { ActionProgress } from "../../server/actions/bindings.js"

const sourceId = randomUUID()
const table = "tickets"
const source = { id: sourceId, name: "test", engine: "postgresql" as const }
const tables = [{ name: table, kind: "table" as const, columns: [
    { name: "pk", type: "integer", nullable: false, primaryKeyPosition: 1 },
    { name: "revision", type: "integer", nullable: false }, { name: "memo", type: "text" }, { name: "stage", type: "text" },
] }]
const query = nativeQuery(sourceId, "SELECT pk, memo FROM tickets", table, ["pk", "memo"], { id: "tickets", identity: "pk" })
const page = { operation: "file.export", id: "download", version: 1, trigger: { event: "pageSubmit", componentId: "list" } } as const
const note = { operation: "support.note.update", id: "note", version: 1, trigger: { event: "rowSubmit", componentId: "list" } } as const
const refund = { ...note, operation: "refund.request", id: "refund" } as const

function catalogFixture() {
    const resourceId = randomUUID()
    const resolve = () => ({ ...source, config: {
        host: "127.0.0.1", port: 5432, database: "shuriva_note_" + resourceId.replaceAll("-", ""),
        schema: "public", user: "reader", password: "fixture-reader", ssl: false,
    } })
    const storage = { fingerprint: (input: string) => createHash("sha256").update(input).digest("hex") }
    const grant = { sourceId, table, enabled: true, revision: 1 }
    const notes = new NotePolicy({ reviewer: "local-operator", grants: () => [{
        ...grant, resourceId, keyField: "pk", versionField: "revision", noteField: "memo", canReadDiff: true, writer: { user: "writer", password: "fixture-writer" },
        verifier: { user: "verifier", password: "fixture-verifier" },
    }] }, resolve, storage)
    const workflows = new WorkflowPolicy({
        reviewer: "local-operator", exports: () => [{ ...grant, columns: ["pk", "memo"] }],
        refunds: {
            protocol: "idempotent-refund-status-v1", port: 12555, serviceId: randomUUID(), secret: "x".repeat(36),
            grants: () => [{ ...grant, resourceId, keyField: "pk" }],
        },
    }, resolve, storage)
    const catalog = new ReadActionCatalog(undefined, notes, workflows)
    const describe = (access?: SourceAccess) => catalog.describe({
        ...source, tables, primaryKeyTables: tables, warnings: [], relations: [], access,
    })
    return { catalog, describe, notes }
}

test("note actions preserve every provable SQL predicate and reject unverified target sets", () => {
    const { notes, catalog } = catalogFixture()
    const access = testAccess(tables)
    const saved = { ...query, sql: "SELECT pk, memo FROM tickets WHERE stage = :state AND pk = 7 ORDER BY pk",
        parameters: { state: "open" } }
    const binding = notes.bind(note, saved, tables, access)
    assert.deepEqual(notes.authorize(saved, binding, access).target.filters, [
        { field: "stage", operator: "eq", value: "open" }, { field: "pk", operator: "eq", value: 7 },
    ])
    for (const field of ["revision", "stage"]) {
        const revoked = testAccess(tables)
        revoked.tables[0]!.columns = revoked.tables[0]!.columns.filter(column => column.name !== field)
        assert.throws(() => catalog.bind(note, saved, tables, revoked))
        assert.throws(() => catalog.authorize(saved, binding, revoked))
    }
    for (const sql of [
        "SELECT pk, memo FROM tickets LIMIT 1",
        "SELECT pk, memo FROM tickets WHERE memo = 'old'",
        "SELECT pk, memo FROM tickets WHERE revision = 1",
        "SELECT pk, memo FROM tickets WHERE stage != 'blocked'",
        "SELECT pk, memo FROM tickets WHERE stage = :missing",
        "SELECT pk, memo FROM tickets WHERE stage = 'open' OR pk = 7",
        "SELECT pk, stage AS memo FROM tickets",
        "SELECT pk, upper(memo) AS memo FROM tickets",
        "SELECT t.pk, t.memo FROM tickets t JOIN tickets v ON t.pk = v.pk",
    ]) {
        assert.throws(() => notes.authorize({ ...query, sql }, binding, access), { reason: "note_unavailable" }, sql)
    }
    assert.throws(() => notes.authorize({ ...query, identity: "memo" }, binding, access))
})

test("note receipts recheck the saved target before inspection and grants after each async read", async t => {
    const { storage } = await createFixture(t)
    const { notes } = catalogFixture()
    const ledger = new NoteLedger(storage)
    const access = testAccess(tables)
    const workspace = workspaceResponseSchema.parse({
        id: randomUUID(), updatedAt: new Date().toISOString(), revision: 1,
        document: { version: 2, title: "Support", queries: [query],
            components: [{ type: "table", title: "Records", id: "list", queryId: query.id }],
            actions: [notes.bind(note, query, tables, access)] },
    })
    let available = true
    let revokeOnRead = false
    let inspections = 0
    let commits = 0
    const service = new NoteService({
        ledger, policy: notes, workspace: () => workspace, access: () => access,
        async assertTarget(id, revision, component, field, key) {
            assert.deepEqual([id, revision, component, field, key], [workspace.id, 1, "list", "pk", 1])
            if (!available) throw Error("missing")
        },
        driver: {
            async inspect() {
                inspections++
                if (revokeOnRead) access.tables[0]!.columns.shift()
                return { before: null, version: 1, fingerprint: "schema" }
            },
            async commit() { commits++; return "succeeded" },
            async verify() { return false },
            async close() {},
        },
    })
    const caller = { session: randomUUID(), assertCurrent() {} }
    const location = { id: workspace.id, actionId: note.id }
    const body = { revision: 1, note: "new", key: 1, idempotencyKey: randomUUID() }
    const { executionId, confirmation } = await service.prepare(location, body, caller)
    assert.equal((await service.execute(location, { ...body, confirmation }, caller)).state, "succeeded")
    assert.equal(inspections, 3)
    available = false
    await assert.rejects(service.status(executionId, caller), { reason: "note_unavailable" })
    await assert.rejects(service.execute(location, { ...body, confirmation }, caller), { reason: "note_unavailable" })
    assert.equal(inspections, 3)
    assert.equal(commits, 1)
    available = true
    revokeOnRead = true
    await assert.rejects(service.status(executionId, caller), { reason: "note_unavailable" })
    assert.equal(inspections, 4)
})

test("a note denied on its second read has no dispatch marker or write", async t => {
    const { storage } = await createFixture(t)
    const { notes } = catalogFixture()
    const ledger = new NoteLedger(storage)
    const workspace = workspaceResponseSchema.parse({
        id: randomUUID(), updatedAt: new Date().toISOString(), revision: 1,
        document: { version: 2, title: "Support", queries: [query],
            components: [{ type: "table", title: "Records", id: "list", queryId: query.id }],
            actions: [notes.bind(note, query, tables, testAccess(tables))] },
    })
    let reads = 0
    const progress: ActionProgress = {}
    const caller = { progress, session: randomUUID(), assertCurrent() { if (reads >= 2) throw Error("revoked") } }
    const service = new NoteService({
        ledger, policy: notes, workspace: () => workspace, access: () => testAccess(tables), assertTarget: async () => {},
        driver: {
            async inspect() { reads++; return { before: null, version: 1, fingerprint: "schema" } },
            async commit() { assert.fail("must not dispatch") },
            async verify() { return false },
            async close() {},
        },
    })
    const location = { id: workspace.id, actionId: note.id }
    const body = { revision: 1, note: "new", key: 1, idempotencyKey: randomUUID() }
    const { executionId, confirmation } = await service.prepare(location, body, caller)
    await assert.rejects(service.execute(location, { ...body, confirmation }, caller), /revoked/)
    assert.equal(progress.dispatched, undefined)
    assert.equal(ledger.get(executionId).status.state, "failed")
})

test("an action cannot reopen a column missing from the current catalog", async () => {
    const { catalog, describe } = catalogFixture()
    const none: SourceAccess = { version: 3, tables: [] }
    for (const reference of [note, refund, page]) {
        const binding = catalog.bind(reference, query, tables, testAccess(tables))
        for (const access of [undefined, none]) {
            assert.ok(!describe(access).some(item => item.id === reference.operation))
            assert.throws(() => catalog.bind(reference, query, tables, access))
            assert.throws(() => catalog.authorize(query, binding, access))
            assert.equal(canUseOutput(access, query, "memo"), false)
        }
    }
    const access: SourceAccess = { version: 3, tables: [{ name: table, columns: [readableField("pk")] }] }
    const action = describe(access).find(item => item.id === page.operation)
    assert.ok(action && "columns" in action.constraints)
    assert.deepEqual(action.constraints.columns, ["pk"])
    const scope = await prepareSources({
        getPublic: () => source, isScopeCurrent: () => true,
        describe: async () => ({ tables, warnings: [], preferences: { ...emptyDatasourcePreferences(), access } }),
    }, new Set([sourceId]), new AbortController().signal, undefined, catalog)
    const blocked = { ...query, fields: ["memo"], sql: "SELECT memo FROM tickets", identity: undefined }
    assert.throws(() => scope.actionBinding(page, blocked))
    const allowed = { ...query, fields: ["pk"], sql: "SELECT pk FROM tickets" }
    assert.equal(scope.actionBinding(page, allowed)?.operation, page.operation)
})

test("a saved page downloads only the intersection of granted and exportable columns", async (t) => {
    const fixture = await workflowFixture(t)
    const { app, post, base, session } = await workflowHttp(fixture)
    fixture.resources.defer(() => app.close())
    const url = base + "csv/export/"
    const headers = { ...WRITE_HEADERS, cookie: session }
    const enabled = async () => {
        const result = await app.inject({ method: "GET", url: "/api/workspaces/" + fixture.saved.id, headers })
        assert.equal(result.statusCode, 200, result.body)
        const saved = workspaceResponseSchema.parse(result.json())
        assert.equal(saved.revision, fixture.saved.revision)
        assert.deepEqual(saved.document, fixture.saved.document)
        return saved.enabledActionIds
    }
    const policy = async (revision: number, omitted: string[]) => {
        const columns = ["id", "buyer", "internal"].filter(name => !omitted.includes(name)).map(readableField)
        const access = { version: 3, tables: [{ name: "payments", columns }] }
        const result = await app.inject({
            method: "PUT", url: "/api/datasources/" + fixture.sourceId + "/metadata", headers,
            payload: { ...emptyDatasourcePreferences(), revision, access },
        })
        assert.equal(result.statusCode, 200, result.body)
    }
    const intent = () => ({ revision: 1, params: { offset: 0 }, idempotencyKey: randomUUID() })
    const forbidden = /buyer|internal|阿岚|不可导出|=2\+3/
    assert.deepEqual(await enabled(), ["csv"])
    const rejected = await post(url + "prepare", { ...intent(), columns: ["internal"] })
    assert.ok([400, 403].includes(rejected.statusCode), rejected.body)
    assert.doesNotMatch(rejected.body, forbidden)
    const request = { ...intent(), columns: ["id"] }
    const review = await post(url + "prepare", request)
    assert.equal(review.statusCode, 200, review.body)
    assert.deepEqual(review.json().columns, ["id"])
    assert.doesNotMatch(review.body, forbidden)
    const ticket = await post(url + "execute", { ...request, confirmation: review.json().confirmation })
    assert.equal(ticket.statusCode, 200, ticket.body)
    const download = await post("/api/action-downloads", { token: ticket.json().token })
    assert.equal(download.statusCode, 200)
    assert.doesNotMatch(download.body, forbidden)
    assert.deepEqual(parse(download.rawPayload, { bom: true }), [["id"], ["1"], ["2"]])
    await policy(1, ["buyer", "id"])
    assert.deepEqual(await enabled(), [])
    const denied = await post(url + "prepare", intent())
    assert.ok([400, 403].includes(denied.statusCode), denied.body)
    assert.doesNotMatch(denied.body, forbidden)
    await policy(2, [])
    assert.deepEqual(await enabled(), ["csv"])
})
