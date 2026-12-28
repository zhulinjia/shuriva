import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import Database from "better-sqlite3"
import { createDatasourceModule } from "../../server/datasources/module.js"
import { inspectField } from "../../server/datasources/inspect-field.js"
import { defaultAssistantLimits } from "../../server/ai/assistant-limits.js"
import { SourceDescriptions } from "../../server/ai/source-descriptions.js"
import { dictionaryGenerator } from "../../server/ai/provider.js"
import type { DictionaryGenerator } from "../../server/ai/schemas/source-dictionary.js"
import type { DescriptionGenerator } from "../../server/ai/schemas/source-descriptions.js"
import { descriptionBatchRequestSchema, descriptionBatchResultSchema } from "../../shared/schemas/source-descriptions.js"
import { chatToolReply } from "../fixtures/chat-tool-reply.js"
import { createFixture } from "./fixture.js"

const signal = new AbortController().signal
const stale = { reason: "ai_source_scope_changed" }
const generate: DescriptionGenerator = async targets => {
    assert.doesNotMatch(JSON.stringify(targets), /secret-|原说明|人工/)
    return { descriptions: targets.map(({ index, field }) => ({
        index, text: "显示说明",
        ...(field && { analysis: {
            businessRole: "业务类别", sensitivity: field === "name" ? "sensitive" : "normal",
            reason: "按结构判断", dictionary: field !== "id",
        } }),
    })) }
}

async function fixture(t: TestContext, extra = false) {
    const { storage, createSqliteFile } = await createFixture(t)
    const path = createSqliteFile("secret-first", ["secret-row"])
    const change = (sql: string) => {
        const db = new Database(path)
        try { db.exec(sql) } finally { db.close() }
    }
    if (extra) {
        change("CREATE TABLE more (a TEXT, b TEXT, c TEXT, d TEXT, e TEXT, f TEXT, g TEXT)")
        change("INSERT INTO more VALUES ('v1', 'v2', 'v3', 'v4', 'v5', 'v6', 'v7')")
    }
    const { sources } = createDatasourceModule(storage, { usesDatasource: () => false })
    t.after(() => sources.close())
    const { id } = await sources.create({ engine: "sqlite", name: "temp", config: { path } })
    const make = (dictionary: DictionaryGenerator, version = () => "v1", limits = defaultAssistantLimits) =>
        new SourceDescriptions(sources, () => ({ generate, dictionary, version: version() }), limits)
    const field = { table: "records", field: "status" }
    const target = (metadataRevision: number) => ({ ...field, engine: "sqlite" as const, id, metadataRevision })
    return { sources, id, make, change, target }
}

test("authorized isolated mappings fill only missing values after a manual edit, removal or disable", async t => {
    const { sources, id, make, change, target } = await fixture(t)
    const params = { session: "local" }
    const requests: string[] = []
    const model = make(async ({ field, values }) => {
        assert.equal(field, "status")
        assert.equal(values.length, 1)
        requests.push(String(values[0]!.value))
        return { mappings: [{ index: 1, label: "译名" + requests.length, color: "orange" }] }
    })
    const start = () => model.fill(id, undefined, () => {}, signal, undefined, params)
    const next = (cursor?: string, session = "local") => model.fill(id, cursor, () => {}, signal, undefined, { session, dictionaries: true })
    const initial = await start()
    assert.ok(initial.dictionaryCursor)
    assert.equal(initial.remaining, 0)
    assert.equal(requests.length, 0)
    assert.deepEqual(await inspectField({ describe: sources.describe.bind(sources), isScopeCurrent: sources.isScopeCurrent.bind(sources),
        execute: () => assert.fail("must stop before SQL when the authorized catalog has changed") }, target(1), signal, "stale"),
    { status: "scope_changed" })
    assert.equal(descriptionBatchRequestSchema.safeParse({ dictionaries: true }).success, false)
    assert.equal(descriptionBatchRequestSchema.safeParse({ dictionaryField: "status" }).success, false)
    await assert.rejects(next(initial.dictionaryCursor, "changed"), stale)
    await assert.rejects(next(), stale)
    const done = descriptionBatchResultSchema.parse(await next(initial.dictionaryCursor))
    assert.deepEqual(done.dictionaries, { generated: 1, skipped: 0 })
    assert.doesNotMatch(JSON.stringify(done), /secret-|译名/)
    await assert.rejects(next(initial.dictionaryCursor), stale)
    const rev = (await sources.describe(id)).preferences.revision
    const input = target(rev)
    const read = () => sources.readDictionary(input, signal)
    const before = await read()
    const value = "secret-first"
    assert.deepEqual(before.entries, [{ value, label: "译名1", color: "orange" }])
    const edited = await sources.updateDictionary(id, { ...input, change: {
        action: "edit", value, revision: before.revision, binding: before.binding, label: "人工修正", color: null,
    } }, signal, () => {})
    change("INSERT INTO records(name, status) VALUES ('secret-row','secret-second')")
    const refresh = await start()
    assert.equal(refresh.analyzed, 0)
    assert.equal((await next(refresh.dictionaryCursor)).dictionaries?.generated, 1)
    const updated = await read()
    assert.deepEqual(updated.entries, [...edited.entries, { value: "secret-second", label: "译名2", color: "orange" }])
    const removed = await sources.updateDictionary(id, { ...input, change: {
        action: "remove", value, revision: updated.revision, binding: updated.binding,
    } }, signal, () => {})
    await next((await start()).dictionaryCursor)
    assert.deepEqual(await read(), removed)
    assert.deepEqual(requests, ["secret-first", "secret-second"])
    await sources.updateDictionary(id, { ...input, change: {
        action: "disable", revision: removed.revision, binding: removed.binding,
    } }, signal, () => {})
    assert.equal((await start()).dictionaryCursor, undefined)
})

test("a new model, changed table scope or revoked access invalidates the continuation before lookup", async t => {
    const { sources, id, make } = await fixture(t)
    let version = "v1"
    const step = make(async () => assert.fail("unexpected model request"), () => version)
    const table = { name: "records", revision: 0 }
    const { dictionaryCursor } = await step.fill(id, undefined, () => {}, signal, table)
    assert.ok(dictionaryCursor)
    const next = (scope?: typeof table) => step.fill(id, dictionaryCursor, () => {}, signal, scope, { dictionaries: true })
    await assert.rejects(next(), stale)
    await assert.rejects(next({ ...table, revision: 1 }), stale)
    version = "updated"
    await assert.rejects(next(table), stale)
    version = "v1"
    const { preferences } = await sources.describe(id)
    const grant = preferences.access.tables[0]!.columns.find(c => c.name === "status")!
    Object.assign(grant, { allowAiValues: false, permissionOrigin: "user" })
    await sources.updateMetadata(id, preferences)
    await assert.rejects(next(table), stale)
    assert.equal((await step.fill(id, undefined, () => {}, signal)).dictionaryCursor, undefined)
})

test("old analysis with no eligibility decision is backfilled without enabling previously restricted fields", async t => {
    const { sources, id, make } = await fixture(t)
    const { preferences } = await sources.describe(id)
    preferences.tables = [{ name: "records", description: "原说明", columns: [{ name: "status", description: "原说明",
        origin: "user", analysis: { sensitivity: "uncertain", reason: "未知", businessRole: "分类" } }] }]
    await sources.updateMetadata(id, preferences, undefined, undefined, "analysis")
    const service = make(async () => assert.fail("unexpected model request"))
    assert.equal((await service.fill(id, undefined, () => {}, signal)).dictionaryCursor, undefined)
    const after = await sources.describe(id)
    const note = after.preferences.tables[0]!.columns[0]!
    assert.equal(note.analysis?.dictionary, true)
    assert.equal(note.analysis?.sensitivity, "uncertain")
    assert.equal(note.description, "原说明")
    assert.equal(after.preferences.access.tables[0]!.columns.find(c => c.name === "status")!.allowAiValues, false)
    const state = await service.fill(id, undefined, () => {}, signal, undefined, { reanalyze: true })
    assert.ok(state.dictionaryCursor)
})

test("one source shares a bounded mapping budget, and an invalid or uncertain item does not block the next field", async t => {
    const { id, make } = await fixture(t, true)
    const inputs: string[] = []
    const service = make(async ({ field }, _, beforeSend) => {
        inputs.push(field)
        beforeSend(512)
        return { mappings: [{ index: field === "a" ? 2 : 1, label: field === "b" ? null : "有效映射" }] }
    }, undefined, { ...defaultAssistantLimits, repairs: 0, modelRequests: 3 })
    const table = { name: "more", revision: 0 }
    let { dictionaryCursor: cursor } = await service.fill(id, undefined, () => {}, signal, table)
    let generated = 0, skipped = 0
    while (cursor) {
        const batch = descriptionBatchResultSchema.parse(await service.fill(id, cursor, () => {}, signal, table, { dictionaries: true }))
        generated += batch.dictionaries!.generated
        skipped += batch.dictionaries!.skipped
        cursor = batch.cursor
    }
    assert.deepEqual(inputs, ["a", "b", "c"])
    assert.equal(generated, 1)
    assert.equal(skipped, 6)
    const later = { ...table, revision: 1 }
    const following = await service.fill(id, undefined, () => {}, signal, later)
    assert.ok(following.dictionaryCursor)
    await service.fill(id, following.dictionaryCursor, () => {}, signal, later, { dictionaries: true })
    assert.deepEqual(inputs, ["a", "b", "c", "d"])
})

test("the dictionary model has one isolated tool and sees only the field's new authorized values", async t => {
    const { id, make } = await fixture(t)
    let calls = 0
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
        const body = String(init.body)
        assert.doesNotMatch(body, /secret-row|private-output|local-key/)
        const request = JSON.parse(body)
        const data = JSON.parse(request.messages.at(-1).content)
        assert.equal(data.purpose, "source_dictionary")
        assert.deepEqual(data.values, [{ index: 1, value: "secret-first" }])
        assert.equal(request.tools.length, 1)
        assert.equal(request.tools[0].function.name, "fill_dictionary")
        if (calls) assert.equal(data.validation[0].tool, "fill_dictionary")
        const mappings = calls++ ? [{ index: 1, label: "可用", color: "green" }] : [{ index: 2, label: "private-output" }]
        return Response.json(chatToolReply({ mappings }, "fill_dictionary"))
    })
    const generate = dictionaryGenerator({ provider: "deepseek", model: "mock", apiKey: "local-key", baseUrl: "https://mock.invalid" })
    const service = make(generate)
    const { dictionaryCursor } = await service.fill(id, undefined, () => {}, signal)
    const batch = await service.fill(id, dictionaryCursor, () => {}, signal, undefined, { dictionaries: true })
    assert.equal(batch.dictionaries?.generated, 1)
    assert.equal(calls, 2)
})
