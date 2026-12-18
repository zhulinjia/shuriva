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
import { querySchema } from "../../shared/schemas/workspace.js"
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
const query = querySchema.parse({ id: "tickets", table, datasourceId: sourceId, fields: ["pk", "memo"] })
const page = { operation: "file.export", id: "download", version: 1, trigger: { event: "pageSubmit", componentId: "list" } } as const
const note = { operation: "support.note.update", id: "note", version: 1, trigger: { event: "rowSubmit", componentId: "list" } } as const
const refund = { ...note, operation: "refund.request", id: "refund" } as const

function catalogFixture(scoped = false) {
    const resourceId = randomUUID()
    const resolve = () => ({ ...source, config: {
        host: "127.0.0.1", port: 5432, database: "shuriva_note_" + resourceId.replaceAll("-", ""),
        schema: "public", user: "reader", password: "fixture-reader", ssl: false,
    } })
    const storage = { fingerprint: (input: string) => createHash("sha256").update(input).digest("hex") }
    const grant = { sourceId, table, enabled: true, revision: 1, scope: "all" as const }
    const notes = new NotePolicy({ reviewer: "local-operator", grants: () => [{
        ...grant, resourceId, keyField: "pk", versionField: "revision", noteField: "memo", scopeField: "stage",
        scopeValue: "private-stage", canReadDiff: true, writer: { user: "writer", password: "fixture-writer" },
        verifier: { user: "verifier", password: "fixture-verifier" },
    }] }, resolve, storage)
    const workflows = new WorkflowPolicy({
        reviewer: "local-operator", exports: () => [{ ...grant, columns: ["pk", "memo"],
            scope: scoped ? { field: "memo", value: "one" } : grant.scope }],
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

test("a note denied on its second read has no dispatch marker or write", async t => {
    const { storage } = await createFixture(t)
    const { notes } = catalogFixture()
    const ledger = new NoteLedger(storage)
    const workspace = workspaceResponseSchema.parse({
        id: randomUUID(), updatedAt: new Date().toISOString(), revision: 1,
        document: { version: 2, title: "Support", queries: [query],
            components: [{ type: "table", title: "Records", id: "list", queryId: query.id }],
            actions: [notes.bind(note, query, tables)] },
    })
    let reads = 0
    const progress: ActionProgress = {}
    const caller = { progress, session: randomUUID(), assertCurrent() { if (reads >= 2) throw Error("revoked") } }
    const service = new NoteService({
        ledger, policy: notes, workspace: () => workspace,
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

test("source field defaults protect actions and script inputs without explicit table entries", () => {
    const { catalog, describe } = catalogFixture()
    for (const fieldDefault of ["blocked", "aggregate", "partial", "full"] as const) {
        const access = { fieldDefault, tables: [] }
        for (const op of [note, refund, page]) {
            assert.ok(!describe(access).some(item => item.id === op.operation))
            assert.throws(() => catalog.bind(op, query, tables, access))
        }
        assert.equal(canUseOutput(access, query, "memo", "script"), false)
        assert.equal(canUseOutput(access, query, "memo", "export"), false)
    }
    const veto: SourceAccess = { fieldDefault: "blocked", tables: [{ name: table, columns: [{ name: "memo", write: false }] }] }
    assert.equal(canUseOutput(veto, query, "memo", "script"), false)
})

test("an export may use a filterable scope column without including it in the file", () => {
    const { describe } = catalogFixture(true)
    const available = (filter: boolean) => describe({ tables: [{ name: table,
        columns: [{ name: "memo", export: false, filter }] }] }).find(item => item.id === page.operation)
    const item = available(true)
    assert.ok(item && "columns" in item.constraints)
    assert.deepEqual(item.constraints.columns, ["pk"])
    assert.equal(available(false), undefined)
})

test("the action directory and binding both narrow exports to the authorized table and columns", async () => {
    const { catalog, describe } = catalogFixture()
    const ban: SourceAccess = { tables: [{ name: table, export: false }] }
    assert.ok(!describe(ban).some(item => item.id === page.operation))
    assert.throws(() => catalog.bind(page, query, tables, ban))
    for (const rule of [{ export: false }, { mask: "full" as const }, { visible: false }, { read: false, aggregate: true }]) {
        const access: SourceAccess = { tables: [{ name: table, columns: [{ name: "memo", ...rule }] }] }
        const action = describe(access).find(item => item.id === page.operation)
        assert.ok(action && "columns" in action.constraints)
        assert.deepEqual(action.constraints.columns, ["pk"])
        assert.equal(catalog.bind(page, query, tables, access).operation, page.operation)
        const blocked = { ...query, fields: ["memo"] }
        assert.throws(() => catalog.bind(page, blocked, tables, access))
        assert.throws(() => catalog.bind(page, { ...query, fields: ["memo", "stage"] }, tables, access))
        const allowed = { ...query, fields: ["pk"] }
        assert.equal(catalog.bind(page, allowed, tables, access).operation, page.operation)
        const scope = await prepareSources({
            getPublic: () => source, isScopeCurrent: () => true,
            describe: async () => ({ tables, warnings: [], preferences: { ...emptyDatasourcePreferences(), access } }),
        }, new Set([sourceId]), new AbortController().signal, undefined, catalog)
        assert.equal(scope.actionBinding(page, query)?.operation, page.operation)
        assert.throws(() => scope.actionBinding(page, blocked))
        assert.equal(scope.actionBinding(page, allowed)?.operation, page.operation)
    }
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
        const columns = omitted.map(name => ({ name, export: false }))
        const access = { tables: columns.length ? [{ name: "payments", columns }] : [] }
        const result = await app.inject({
            method: "PUT", url: "/api/datasources/" + fixture.sourceId + "/metadata", headers,
            payload: { ...emptyDatasourcePreferences(), revision, access },
        })
        assert.equal(result.statusCode, 200, result.body)
    }
    const intent = () => ({ revision: 1, params: { offset: 0 }, idempotencyKey: randomUUID() })
    const forbidden = /buyer|internal|阿岚|不可导出|=2\+3/
    assert.deepEqual(await enabled(), ["csv"])
    await policy(0, ["buyer"])
    assert.deepEqual(await enabled(), ["csv"])
    for (const columns of [["buyer"], ["id", "buyer"], ["id", "internal"]]) {
        const rejected = await post(url + "prepare", { ...intent(), columns })
        assert.ok([400, 403].includes(rejected.statusCode), rejected.body)
        assert.doesNotMatch(rejected.body, forbidden)
    }
    const request = intent()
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

test("legacy note and refund pilots disappear only when a policy covers their table", () => {
    const { describe, catalog } = catalogFixture()
    for (const reference of [note, refund]) {
        const binding = catalog.bind(reference, query, tables)
        for (const access of [undefined, { tables: [{ name: "other", read: false }] }]) {
            assert.ok(describe(access).some(item => item.id === reference.operation))
            assert.equal(catalog.bind(reference, query, tables, access).operation, reference.operation)
            assert.doesNotThrow(() => catalog.authorize(query, binding, access))
        }
        for (const rule of [{}, { export: true }, { row: { field: "stage", value: "private-stage" } }]) {
            const access = { tables: [{ name: table, ...rule }] }
            assert.ok(!describe(access).some(item => item.id === reference.operation))
            assert.throws(() => catalog.bind(reference, query, tables, access))
            assert.throws(() => catalog.authorize(query, binding, access), { code: "forbidden" })
        }
    }
})
