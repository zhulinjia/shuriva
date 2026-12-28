import { readableField, testAccess } from "../fixtures/native-query.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test, { type TestContext } from "node:test"
import Database from "better-sqlite3"
import { SourceDescriptions } from "../../server/ai/source-descriptions.js"
import { descriptionGenerator } from "../../server/ai/provider.js"
import { chatToolReply } from "../fixtures/chat-tool-reply.js"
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
import { DEFAULT_REQUEST_BODY_BYTES } from "../../server/request-limits.js"
import { METADATA_REQUEST_BODY_BYTES } from "../../shared/schemas/datasource-metadata.js"

const signal = new AbortController().signal
const normalAnalysis = { sensitivity: "normal" as const, businessRole: "业务分类", reason: "有限分类", dictionary: false }
const valid = (targets: DescriptionTarget[]) => ({ descriptions: targets.map(({ index, field }) =>
    ({ index, text: "说明 " + index, ...(field !== undefined && { analysis: normalAnalysis }) })) })

test("creation grants the initial catalog before descriptions, without restoring grants on replay or schema refresh", async t => {
    const { app, storage, login, createSqliteFile } = await createFixture(t)
    const path = createSqliteFile("active", ["private-content"])
    const headers = { ...WRITE_HEADERS, cookie: await login(), "idempotency-key": randomUUID() }
    const create = () => app.inject({ method: "POST", url: "/api/datasources", headers,
        payload: { engine: "sqlite", name: "new", config: { path } } })
    const response = await create()
    assert.equal(response.statusCode, 201, response.body)
    const { id } = response.json<{ id: string }>()
    const { sources } = createDatasourceModule(storage, new WorkspaceStore(storage))
    t.after(() => sources.close())
    const { tables, preferences } = await sources.describe(id)
    assert.equal(preferences.revision, 0)
    assert.deepEqual(preferences.access, testAccess(tables))
    const descriptions = new SourceDescriptions(sources, () => ({
        version: "test", generate: async (targets, _, beforeSend) => {
            beforeSend(500)
            assert.deepEqual(targets.map(target => target.field ?? target.table), ["records", "id", "name", "status"])
            return valid(targets)
        },
    }))
    const result = await descriptions.fill(id, undefined, () => {}, signal)
    assert.equal(result.tables, 1)
    assert.equal(result.fields, 3)
    const saved = (await sources.describe(id)).preferences
    assert.equal(result.autoEnabled, 3)
    assert.deepEqual(saved.access.tables[0]!.columns, ["id", "name", "status"].map(name =>
        ({ ...readableField(name), allowAiValues: true })))
    const revoked = await sources.updateMetadata(id, { ...saved, access: { version: 3, tables: [] } })
    const db = new Database(path)
    try {
        db.exec("ALTER TABLE records ADD COLUMN extra TEXT; CREATE TABLE later (id INTEGER)")
    } finally { db.close() }
    assert.equal((await create()).json().id, id)
    const refreshed = await sources.describeCatalog(id)
    assert.equal(refreshed.tables.length, 2)
    assert.deepEqual(refreshed.preferences, revoked)
    assert.equal((await descriptions.fill(id, undefined, () => {}, signal)).fields, 0)
})

test("sensitivity drives automatic grants in both directions across batches and preserves manual choices", async t => {
    const { storage, createSqliteFile } = await createFixture(t)
    const path = createSqliteFile("private-status", ["private-value"])
    const db = new Database(path)
    try {
        db.exec("CREATE TABLE more (" + Array.from({ length: DESCRIPTION_BATCH_SIZE }, (_, i) => "c" + i + " TEXT").join(",") + ")")
    } finally { db.close() }
    const { sources } = createDatasourceModule(storage, new WorkspaceStore(storage))
    t.after(() => sources.close())
    const { id } = await sources.create({ engine: "sqlite", name: "new", config: { path } })
    const read = async () => (await sources.describe(id)).preferences
    let rechecking = false
    const requests: DescriptionTarget[][] = []
    const model = new SourceDescriptions(sources, () => ({ version: "test", generate: async targets => {
        assert.doesNotMatch(JSON.stringify(targets), /private-/)
        requests.push(targets)
        return { descriptions: targets.map(({ index, field }) => {
            const text = rechecking ? "新说明" : "说明"
            if (field === undefined) return { index, text }
            const sensitivity = rechecking
                ? field === "status" || field === "c0" ? "sensitive" : "normal"
                : field === "name" ? "sensitive" : field === "id" ? "uncertain" : "normal"
            return { index, text, analysis: { ...normalAnalysis, sensitivity } }
        }) }
    } }))
    const run = (cursor?: string, options = { reanalyze: rechecking }) =>
        model.fill(id, cursor, () => {}, signal, undefined, options)
    const stale = { reason: "ai_source_scope_changed" }
    const first = await run()
    assert.ok(first.cursor)
    await assert.rejects(run(first.cursor, { reanalyze: true }), stale)
    await assert.rejects(run(first.cursor.replace(/^\d+:/, "1:")), stale)
    assert.equal(requests.length, 1)
    const last = await run(first.cursor)
    assert.equal(last.remaining, 0)
    assert.equal(first.analyzed + last.analyzed, DESCRIPTION_BATCH_SIZE + 3)
    assert.equal(first.sensitive + last.sensitive, 1)
    assert.equal(first.uncertain + last.uncertain, 1)
    assert.equal(first.autoEnabled + last.autoEnabled, DESCRIPTION_BATCH_SIZE + 1)
    const initial = await read()
    const field = (preferences: typeof initial, name: string) =>
        preferences.access.tables.flatMap(t => t.columns).find(c => c.name === name)!
    assert.equal(field(initial, "status").allowAiValues, true)
    assert.equal(field(initial, "id").allowAiValues, false)
    assert.equal(field(initial, "name").allowAiValues, false)
    const records = initial.tables.find(t => t.name === "records")!
    assert.equal(records.columns.find(c => c.name === "name")!.analysis!.sensitivity, "sensitive")
    records.columns.find(c => c.name === "status")!.description = "private-note"
    Object.assign(field(initial, "c0"), { permissionOrigin: "user", allowAiValues: true })
    Object.assign(field(initial, "c1"), { permissionOrigin: "user", allowAiValues: false })
    await sources.updateMetadata(id, initial)
    rechecking = true
    const from = await run()
    assert.ok(from.cursor)
    const to = await run(from.cursor)
    assert.equal(to.remaining, 0)
    assert.equal(from.fields + to.fields + from.tables + to.tables, 0)
    assert.equal(new Set(requests.slice(2).flat().map(t => t.field)).size, DESCRIPTION_BATCH_SIZE + 3)
    const saved = await read()
    assert.equal(field(saved, "status").allowAiValues, false)
    assert.equal(from.autoEnabled + to.autoEnabled, DESCRIPTION_BATCH_SIZE)
    assert.equal(field(saved, "id").allowAiValues, true)
    assert.equal(field(saved, "name").allowAiValues, true)
    assert.equal(field(saved, "c0").permissionOrigin, "user")
    assert.equal(field(saved, "c1").permissionOrigin, "user")
    assert.equal(field(saved, "c0").allowAiValues, true)
    assert.equal(field(saved, "c1").allowAiValues, false)
    assert.equal(field(saved, "c2").allowAiValues, true)
    const status = saved.tables.find(t => t.name === "records")!.columns.find(c => c.name === "status")!
    assert.equal(status.description, "private-note")
    assert.equal(status.origin, "user")
    assert.equal(status.analysis?.sensitivity, "sensitive")
})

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

test("a large initial access list can be narrowed and still accept a batch of descriptions", async t => {
    const { app, login, storage, createSqliteFile } = await createFixture(t)
    const path = createSqliteFile("ok", [])
    const db = new Database(path)
    const names = Array.from({ length: 100 }, (_, i) => "字段".repeat(60) + i)
    try {
        for (let i = 0; i < 30; i++) db.exec("CREATE TABLE catalog" + i + " (" + names.join(",") + ")")
    } finally { db.close() }
    const { sources } = createDatasourceModule(storage, new WorkspaceStore(storage))
    t.after(() => sources.close())
    const { id } = await sources.create({ engine: "sqlite", name: "wide", config: { path } })
    const { preferences } = await sources.describe(id)
    const columns = preferences.access.tables.find(t => t.name === "catalog0")!.columns
    assert.equal(columns.length, names.length)
    const hidden = columns.shift()!.name
    assert.ok(Buffer.byteLength(JSON.stringify(preferences)) > DEFAULT_REQUEST_BODY_BYTES)
    const response = await app.inject({ method: "PUT", url: "/api/datasources/" + id + "/metadata",
        headers: { ...WRITE_HEADERS, cookie: await login() }, payload: preferences })
    assert.equal(response.statusCode, 200)
    const model = new SourceDescriptions(sources, () => ({ version: "test", generate: async targets => {
        assert.ok(!targets.some(t => t.table === "catalog0" && t.field === hidden))
        return valid(targets)
    } }))
    const batch = await model.fill(id, undefined, () => {}, signal)
    assert.equal(batch.fields + batch.tables, DESCRIPTION_BATCH_SIZE)
    const saved = (await sources.describe(id)).preferences.access
    assert.equal(batch.autoEnabled, batch.fields)
    assert.equal(saved.tables.flatMap(t => t.columns).filter(c => c.allowAiValues).length, batch.fields)
    assert.deepEqual(saved.tables.map(t => ({ ...t, columns: t.columns.map(c => readableField(c.name)) })), preferences.access.tables)
})

test("description capacity is checked before requesting a model", async () => {
    const id = randomUUID()
    const preferences = emptyDatasourcePreferences()
    const text = "界".repeat(1500)
    const count = Math.ceil(METADATA_REQUEST_BODY_BYTES / Buffer.byteLength(text))
    preferences.tables = [{ name: "wide", description: "", columns: Array.from({ length: count },
        (_, i) => ({ name: "field" + i, description: text })) }]
    const tables = [{ name: "wide", columns: preferences.tables[0]!.columns.map(c => ({ name: c.name, type: "text" })) }]
    preferences.access = testAccess(tables)
    const model = new SourceDescriptions({
        getPublic: () => ({ id, engine: "sqlite", name: "test" }),
        describe: async () => ({ tables, warnings: [], preferences }),
        isScopeCurrent: () => true, updateMetadata: () => assert.fail("unexpected save"),
    }, () => assert.fail("unexpected model request"))
    await assert.rejects(model.fill(id, undefined, () => {}, signal), /配置大小上限/)
})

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
        version: 3, tables: [{ name: "records", columns: [readableField("id"), { ...readableField("status"), permissionOrigin: "user" }] }],
    }, tables: [{ name: "records", description: "private-note", columns: [{ name: "status", description: "private-state" }] }] })
    const model = use(async (targets, _, beforeSend) => {
        beforeSend(500)
        assert.deepEqual(targets.map(t => [t.table, t.field, t.type, t.preserveDescription]),
            [["records", "id", "integer", undefined], ["records", "status", "text", true]])
        assert.equal(targets[0]?.primaryKeyPosition, 1)
        assert.doesNotMatch(JSON.stringify(targets), /secret|private-|restricted/)
        return valid(targets)
    })
    const result = await model.fill(id, undefined, () => {}, signal)
    assert.equal(result.fields, 1)
    assert.equal(result.analyzed, 2)
    const saved = (await read()).preferences
    assert.equal(result.autoEnabled, 1)
    assert.deepEqual(saved.access.tables[0]!.columns, [
        { ...readableField("id"), allowAiValues: true },
        { ...readableField("status"), permissionOrigin: "user" },
    ])
    const inconsistent = structuredClone(saved)
    inconsistent.access.tables[0]!.columns[1]!.permissionOrigin = "auto"
    await assert.rejects(sources.updateMetadata(id, inconsistent), /自动取值权限/)
    assert.deepEqual((await read()).preferences, saved)
    assert.ok(saved.tables[0] && existing.tables[0])
    assert.equal(saved.tables[0].description, "private-note")
    assert.deepEqual(saved.tables[0].columns, [{ ...existing.tables[0].columns[0], analysis: normalAnalysis },
        { name: "id", description: "说明 1", origin: "ai", analysis: normalAnalysis }])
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
    const model = use(async targets => ({ descriptions: valid(targets).descriptions.map(d => ({ ...d, text: "A9 表示已登记（待核实）" })) }))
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
        assert.equal((await read()).preferences.revision, 1)
        requests++
        if (requests === 1) {
            assert.equal(correction, undefined)
            return { descriptions: targets.map(() => ({ index: 1, text: "private-output" })) }
        }
        assert.doesNotMatch(JSON.stringify(correction), /private-output|private-row/)
        if (requests === 2) {
            assert.deepEqual(correction?.[0]?.path, ["descriptions"])
            assert.equal(correction?.[0]?.code, "missing_ref")
            assert.ok(correction?.[0]?.reason.includes(targets.slice(1).map(t => t.index).join("、")))
            assert.equal(correction?.[1]?.code, "duplicate_ref")
            assert.deepEqual(correction?.[1]?.path, ["descriptions", 1, "index"])
            throw aiFailure("ai_invalid_response")
        }
        assert.equal(correction?.[0]?.code, "invalid_response")
        assert.deepEqual(correction?.[0]?.path, [])
        return valid(targets)
    })
    await fill.fill(id, undefined, () => {}, signal)
    assert.equal(requests, 3)
    assert.equal((await read()).preferences.revision, 2)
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
        assert.equal((await read()).preferences.revision, 1)
    }
})

test("the SDK preserves rejected description positions through multiple corrections without exposing rejected content", async t => {
    const { id, sources, read } = await setup(t)
    const invalid = ["private-output\nline", "private-output" + "x".repeat(161),
        "private-output" + "z".repeat(161), "private-output" + "y".repeat(161)]
    let calls = 0
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
        const body = String(init.body)
        assert.doesNotMatch(body, /private-output|private-row|local-key/)
        const request = JSON.parse(body)
        const { targets, validation } = JSON.parse(request.messages.at(-1).content)
        assert.equal(request.max_tokens, 900 - calls * 10)
        assert.equal(request.tools.length, 1)
        assert.equal(request.tools[0].function.name, "fill_descriptions")
        if (calls) {
            assert.equal(validation[0].tool, "fill_descriptions")
            assert.deepEqual(validation[0].path, ["descriptions", 1, "text"])
            if (calls === 1) assert.match(validation[0].reason, /单行/)
            else assert.equal(validation[0].constraint.maximum, 160)
        }
        const result = valid(targets)
        const text = invalid[calls++]
        if (text) result.descriptions[1]!.text = text
        return Response.json({ ...chatToolReply(result, "fill_descriptions"),
            usage: { prompt_tokens: 210, completion_tokens: 10, total_tokens: 220 } })
    })
    const generate = descriptionGenerator({ provider: "deepseek", model: "test", baseUrl: "https://mock.invalid", apiKey: "local-key" })
    const service = new SourceDescriptions(sources, () => ({ version: "test", generate }),
        { ...defaultAssistantLimits, outputTokens: 900, stallLimit: 1 })
    const result = await service.fill(id, undefined, () => {}, signal)
    assert.equal(result.remaining, 0)
    assert.equal(calls, 5)
    assert.equal((await read()).preferences.revision, 2)
})

test("an oversized database comment protects only its own target", () => {
    const long = "原".repeat(1501)
    const schema = { preferences: emptyDatasourcePreferences(), ...groupColumns([
        { table_type: "BASE TABLE", table_name: "items", column_name: "internal", data_type: "TEXT", table_comment: long, column_comment: long },
        { table_type: "BASE TABLE", table_name: "items", column_name: "visible", data_type: "TEXT", table_comment: long },
        { table_type: "BASE TABLE", table_name: "other", column_name: "number", data_type: "INTEGER" },
    ]) }
    schema.preferences.access = testAccess(schema.tables)
    assert.ok(!JSON.stringify(schema).includes(long))
    const { targets } = missingDescriptions(schema, "id", "sqlite", 40, "items")
    assert.deepEqual(targets.map(target => [target.field, target.preserveDescription]), [["internal", true], ["visible", undefined]])
    assert.doesNotMatch(JSON.stringify(targets), /原/)
    assert.equal(missingDescriptions(schema, "id", "sqlite", 40, "other").total, 2)
})

test("reanalysis keeps stable table order and sends only the enum type, never its literal values", () => {
    const tables = ["z", "a"].map(name => ({ name, comment: "existing", columns: [
        { name: "status", type: "enum('private-value')", enumValues: ["private-value"] },
    ] }))
    const schema = { tables, warnings: [], preferences: { ...emptyDatasourcePreferences(), access: testAccess(tables) } }
    const first = missingDescriptions(schema, "id", "mysql", 1, undefined, true)
    tables.reverse()
    const last = missingDescriptions(schema, "id", "mysql", 1, undefined, true, 1)
    assert.equal(first.structure, last.structure)
    assert.equal(first.total, 2)
    assert.equal(last.total, 1)
    const targets = [...first.targets, ...last.targets]
    assert.deepEqual(targets.map(t => [t.table, t.type]), [["a", "enum"], ["z", "enum"]])
    assert.doesNotMatch(JSON.stringify(targets), /private-value|existing/)
})

test("an existing database comment is preserved during analysis and excluded fields stay out", async t => {
    const { read, id } = await setup(t)
    const schema = await read()
    const table = schema.tables.find(table => table.name === "records")!
    table.comment = "private-table"
    table.columns.find(c => c.name === "status")!.comment = "private-field"
    schema.preferences.access = { version: 3, tables: [{ name: "records", columns: ["status", "id"].map(readableField) }] }
    const { targets } = missingDescriptions(schema, id, "sqlite", 40)
    assert.deepEqual(targets.map(t => [t.field, t.preserveDescription]), [["id", undefined], ["status", true]])
    assert.doesNotMatch(JSON.stringify(targets), /private-/)
})

test("malformed replies, revoked sessions and scope changes cannot overwrite local metadata", async t => {
    const { id, sources, use, read } = await setup(t)
    const initial = (await read()).preferences
    const malformed = use(async targets => ({ descriptions: targets.map(() => ({ index: 1, text: "duplicate" })) }))
    await assert.rejects(malformed.fill(id, undefined, () => {}, signal), { reason: "ai_invalid_response" })
    const missingAnalysis = use(async targets => ({ descriptions: targets.map(({ index }) => ({ index, text: "旧协议" })) }))
    await assert.rejects(missingAnalysis.fill(id, undefined, () => {}, signal), { reason: "ai_invalid_response" })
    for (const extra of [{ allowAiValues: true }, { recommendValues: true }]) {
        const invalidAnalysis = use(async targets => ({ descriptions: valid(targets).descriptions.map(d =>
            d.analysis ? { ...d, analysis: { ...d.analysis, ...extra } } : d) }))
        await assert.rejects(invalidAnalysis.fill(id, undefined, () => {}, signal), { reason: "ai_invalid_response" })
    }
    let revoked = false
    const late = use(async targets => { revoked = true; return valid(targets) })
    await assert.rejects(late.fill(id, undefined, () => { if (revoked) throw Error("revoked") }, signal), /revoked/)
    assert.deepEqual((await read()).preferences, initial)
    const stale = use(async targets => {
        await sources.updateMetadata(id, { ...initial, access: { version: 3, tables: [] } })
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
        ...preferences, access: { version: 3, tables: preferences.access.tables.filter(t => t.name !== "restricted") },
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
    for (const payload of [{ autoValues: true }, { autoValues: false }, { autoValues: true, reanalyze: true }, { autoValues: true, table: { name: "records", revision: 1 } },
        { cursor: "0".repeat(64) }, { autoValues: 1 }, { reanalyze: "yes" }])
        assert.equal((await app.inject({ ...request, headers, payload })).statusCode, 400)
    const response = await app.inject({ ...request, headers })
    assert.equal(response.json().code, "ai_not_configured")
    assert.equal((await read()).preferences.revision, 1)
})
