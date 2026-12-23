import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import Database from "better-sqlite3"
import { SourceDescriptions } from "../../server/ai/source-descriptions.js"
import { prepareSources } from "../../server/ai/generation-sources.js"
import { aiFailure } from "../../server/ai/failure.js"
import { defaultAssistantLimits } from "../../server/ai/assistant-limits.js"
import { DESCRIPTION_BATCH_SIZE, type DescriptionGenerator, type DescriptionTarget } from "../../server/ai/schemas/source-descriptions.js"
import { groupColumns } from "../../server/datasources/metadata.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { missingDescriptions } from "../../server/datasources/ai-metadata.js"
import { createDatasourceModule } from "../../server/datasources/module.js"
import { WorkspaceStore } from "../../server/workspaces/store.js"
import { createFixture, WRITE_HEADERS } from "./fixture.js"

const signal = new AbortController().signal
const valid = (targets: DescriptionTarget[]) => ({ descriptions: targets.map(({ index }) => ({ index, text: "说明 " + index })) })

async function setup(t: TestContext, wide = false) {
    const { app, storage, login, createSource, createSqliteFile } = await createFixture(t)
    const cookie = await login()
    const path = createSqliteFile("private-status", ["private-row"])
    const db = new Database(path)
    db.exec("CREATE TABLE restricted (secret TEXT)")
    if (wide) db.exec("CREATE TABLE many (" + Array.from({ length: DESCRIPTION_BATCH_SIZE }, (_, i) => "c" + i + " TEXT").join(",") + ")")
    db.close()
    const id = await createSource(cookie, "private-name", path)
    const { sources } = createDatasourceModule(storage, new WorkspaceStore(storage))
    t.after(() => sources.close())
    const use = (generate: DescriptionGenerator) => new SourceDescriptions(sources, () => ({ version: "test", generate }))
    const read = () => sources.describe(id)
    return { app, headers: { ...WRITE_HEADERS, cookie }, id, sources, use, read }
}

test("API operation descriptions never enter the database description generator", async t => {
    const { sources, id } = await setup(t)
    const original = sources.getPublic(id)!
    let requests = 0
    for (const engine of ["rest", "graphql"] as const) {
        const model = new SourceDescriptions({
            getPublic: () => ({ ...original, engine }),
            describe: () => assert.fail("unexpected metadata request"),
            updateMetadata: () => assert.fail("unexpected update"),
            isScopeCurrent: () => true,
        }, () => { requests++; return assert.fail("unexpected model request") })
        await assert.rejects(model.fill(id, undefined, () => {}, signal), /接口说明/)
    }
    assert.equal(requests, 0)
})

test("only authorized identifiers and normalized types leave the source; human notes and settings survive", async t => {
    const { sources, use, id, read } = await setup(t)
    const { preferences } = await read()
    const existing = await sources.updateMetadata(id, { ...preferences, access: {
        tables: [{ name: "restricted", ai: false }, { name: "records", columns: [{ name: "name", mask: "partial" }] }],
    }, tables: [{ name: "records", description: "private-note", columns: [{ name: "status", description: "private-state" }] }] })
    const model = use(async (targets, _, beforeSend) => {
        beforeSend(500)
        assert.deepEqual(targets, [{ index: 1, table: "records", field: "id", type: "integer" }])
        return valid(targets)
    })
    const result = await model.fill(id, undefined, () => {}, signal)
    assert.equal(result.fields, 1)
    const saved = (await read()).preferences
    assert.deepEqual(saved.access, existing.access)
    assert.ok(saved.tables[0] && existing.tables[0])
    assert.equal(saved.tables[0].description, "private-note")
    assert.deepEqual(saved.tables[0].columns, [...existing.tables[0].columns, { name: "id", description: "说明 1", origin: "ai" }])
    const noop = use(async () => { throw Error("unnecessary model request") })
    assert.equal((await noop.fill(id, undefined, () => {}, signal)).fields, 0)
    assert.equal((await read()).preferences.revision, saved.revision)
})

test("generated notes remain outside server binding metadata until explicitly edited", async t => {
    const { sources, use, id, read } = await setup(t)
    async function check() {
        const scope = await prepareSources(sources, new Set([id]), signal)
        return scope.bindings.get(id)!.tables.find(t => t.name === "records")!.columns.find(c => c.name === "status")!.description
    }
    assert.equal(await check(), undefined)
    const model = use(async targets => ({ descriptions: targets.map(({ index }) => ({ index, text: "A9 表示已登记（待核实）" })) }))
    await model.fill(id, undefined, () => {}, signal)
    assert.equal(await check(), undefined)
    const { preferences } = await read()
    const status = preferences.tables.find(t => t.name === "records")!.columns.find(c => c.name === "status")!
    assert.equal(status.origin, "ai")
    status.origin = "user"
    const unchanged = await sources.updateMetadata(id, preferences)
    assert.equal(await check(), undefined)
    status.description = "已核实 A9 表示已登记"
    await sources.updateMetadata(id, { ...preferences, revision: unchanged.revision })
    assert.equal(await check(), status.description)
})

test("description repairs return only checked indices and schema hints, then atomically save a valid batch", async t => {
    const { id, use, read } = await setup(t)
    let requests = 0
    const fill = use(async (targets, _, beforeSend, correction) => {
        beforeSend(512)
        assert.equal((await read()).preferences.revision, 0)
        requests++
        if (requests === 1) {
            assert.equal(correction, undefined)
            return { descriptions: targets.map(() => ({ index: 1, text: "private-output" })) }
        }
        assert.doesNotMatch(JSON.stringify(correction), /private-output|private-row/)
        if (requests === 2) {
            assert.equal(correction?.path, "descriptions.index")
            assert.deepEqual(correction?.duplicate, [1])
            assert.deepEqual(correction?.missing, targets.slice(1).map(t => t.index))
            throw aiFailure("ai_invalid_response")
        }
        assert.equal(correction?.path, "descriptions")
        return valid(targets)
    })
    await fill.fill(id, undefined, () => {}, signal)
    assert.equal(requests, 3)
    assert.equal((await read()).preferences.revision, 1)
})

test("description correction uses configured request, repair and byte limits", async t => {
    const { id, sources, read } = await setup(t)
    for (const limits of [{ repairs: 0 }, { modelRequests: 1 }, { requestKiB: 1 }]) {
        let calls = 0
        const generate: DescriptionGenerator = async (_, __, beforeSend) => {
            beforeSend(900)
            calls++
            return {}
        }
        const model = new SourceDescriptions(sources, () => ({ version: "test", generate }), { ...defaultAssistantLimits, ...limits })
        await assert.rejects(model.fill(id, undefined, () => {}, signal), {
            reason: "requestKiB" in limits ? "ai_tool_budget_exhausted" : "ai_invalid_response",
        })
        assert.equal(calls, 1)
        assert.equal((await read()).preferences.revision, 0)
    }
})

test("an oversized database comment protects only its own target", () => {
    const long = "原".repeat(1501)
    const schema = { preferences: emptyDatasourcePreferences(), ...groupColumns([
        { table_name: "items", column_name: "internal", data_type: "TEXT", table_comment: long, column_comment: long },
        { table_name: "items", column_name: "visible", data_type: "TEXT", table_comment: long },
        { table_name: "other", column_name: "number", data_type: "INTEGER" },
    ]) }
    assert.ok(!JSON.stringify(schema).includes(long))
    assert.deepEqual(missingDescriptions(schema, "id", "sqlite", 40, "items").targets.map(target => target.field), ["visible"])
    assert.equal(missingDescriptions(schema, "id", "sqlite", 40, "other").total, 2)
})

test("an existing database comment and a scope exclusion are never eligible for completion", async t => {
    const { read, id } = await setup(t)
    const schema = await read()
    const table = schema.tables.find(table => table.name === "records")!
    table.comment = "private-table"
    table.columns.find(c => c.name === "status")!.comment = "private-field"
    schema.preferences.aiScope = { mode: "selected", tables: [{ name: "records", columns: ["status", "id"] }] }
    assert.deepEqual(missingDescriptions(schema, id, "sqlite", 40).targets, [
        { index: 1, table: "records", field: "id", type: "integer" },
    ])
})

test("malformed replies, revoked sessions and scope changes cannot overwrite local metadata", async t => {
    const { id, sources, use, read } = await setup(t)
    const initial = (await read()).preferences
    const malformed = use(async targets => ({ descriptions: targets.map(() => ({ index: 1, text: "duplicate" })) }))
    await assert.rejects(malformed.fill(id, undefined, () => {}, signal), { reason: "ai_invalid_response" })
    let revoked = false
    const late = use(async targets => { revoked = true; return valid(targets) })
    await assert.rejects(late.fill(id, undefined, () => { if (revoked) throw Error("revoked") }, signal), /revoked/)
    assert.deepEqual((await read()).preferences, initial)
    const stale = use(async targets => {
        await sources.updateMetadata(id, { ...initial, aiScope: { mode: "selected", tables: [] } })
        return valid(targets)
    })
    await assert.rejects(stale.fill(id, undefined, () => {}, signal), { reason: "ai_source_scope_changed" })
    assert.deepEqual((await read()).preferences.tables, [])
})

test("each batch advances once and stale cursors never pay for another model call", async t => {
    const { id, use } = await setup(t, true)
    const requests: DescriptionTarget[][] = []
    const model = use(async targets => { requests.push(targets); return valid(targets) })
    const first = await model.fill(id, undefined, () => {}, signal)
    assert.ok(first.cursor && first.remaining > 0)
    assert.equal(first.fields + first.tables, DESCRIPTION_BATCH_SIZE)
    const last = await model.fill(id, first.cursor, () => {}, signal)
    assert.equal(last.fields + last.tables, first.remaining)
    assert.equal(last.remaining, 0)
    await assert.rejects(model.fill(id, first.cursor, () => {}, signal), { reason: "ai_source_scope_changed" })
    assert.equal(requests.length, 2)
})

test("a whole-table job never expands to a different table or the entire source, even between batches", async t => {
    const { id, use, read, sources } = await setup(t, true)
    const preferences = (await read()).preferences
    const { revision } = await sources.updateMetadata(id, {
        ...preferences, aiScope: { ...preferences.aiScope, excludedTables: ["restricted"] },
    })
    const requests: DescriptionTarget[][] = []
    const model = use(async targets => { requests.push(targets); return valid(targets) })
    const run = (name: string, cursor?: string, expected = revision) =>
        model.fill(id, cursor, () => {}, signal, { name, revision: expected })
    await assert.rejects(run("many", undefined, revision - 1), { reason: "ai_source_scope_changed" })
    for (const name of ["restricted", "missing", "MANY"]) await assert.rejects(run(name), { code: "forbidden" })
    assert.equal(requests.length, 0)
    const first = await run("many")
    assert.ok(first.cursor)
    assert.equal(first.tables, 1)
    assert.equal(first.remaining, 1)
    await assert.rejects(run("records", first.cursor), { reason: "ai_source_scope_changed" })
    await assert.rejects(model.fill(id, first.cursor, () => {}, signal), { reason: "ai_source_scope_changed" })
    assert.equal(requests.length, 1)
    const last = await run("many", first.cursor)
    assert.equal(last.fields, 1)
    assert.equal(last.remaining, 0)
    assert.ok(requests.flat().every(target => target.table === "many"))
    const saved = (await read()).preferences
    assert.deepEqual(saved.tables.map(t => t.name), ["many"])
    assert.equal(saved.tables[0]?.columns.length, DESCRIPTION_BATCH_SIZE)
    assert.equal((await run("many", undefined, saved.revision)).fields, 0)
    assert.equal(requests.length, 2)
})

test("the description endpoint requires a session, rejects arbitrary fields and handles an unconfigured model", async t => {
    const { id, app, headers, read } = await setup(t)
    const request = { method: "POST" as const, url: "/api/datasources/" + id + "/descriptions", payload: {} }
    assert.equal((await app.inject({ ...request, headers: WRITE_HEADERS })).statusCode, 401)
    assert.equal((await app.inject({ ...request, headers, payload: { table: "restricted" } })).statusCode, 400)
    const response = await app.inject({ ...request, headers })
    assert.equal(response.json().code, "ai_not_configured")
    assert.equal((await read()).preferences.revision, 0)
})
