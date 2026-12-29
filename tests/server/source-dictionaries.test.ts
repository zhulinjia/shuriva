import assert from "node:assert/strict"
import { randomBytes, randomUUID } from "node:crypto"
import test, { type TestContext } from "node:test"
import Database from "better-sqlite3"
import { SecretCodec } from "../../server/secrets.js"
import { SourceDictionaries } from "../../server/datasources/source-dictionaries.js"
import { readExtendedFields } from "../../server/datasources/schemas/inspection-policy.js"
import { createDatasourceModule } from "../../server/datasources/module.js"
import type { DictionaryMapping, DictionaryRequest, SourceDictionary } from "../../shared/schemas/source-dictionary.js"
import type { DatasourceSchema } from "../../shared/schemas/datasource-metadata.js"
import { createFixture, WRITE_HEADERS } from "./fixture.js"

const first: DictionaryMapping = { value: "red-code", label: "待复核", color: "orange" }
const later: DictionaryMapping = { value: "blue-code", label: "已复核", color: "blue" }
const analysis = { sensitivity: "normal" as const, dictionary: true, businessRole: "分类", reason: "可供分类" }

function fieldStore(t: TestContext, extended = false) {
    const db = new Database(":memory:")
    t.after(() => db.close())
    db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
    const secret = new SecretCodec(randomBytes(32))
    const id = randomUUID()
    const source = { id, name: "库存", engine: "sqlite" as const, config: { path: "local.sqlite" } }
    const target = { id, engine: source.engine, table: "products", field: "phase", metadataRevision: 1 }
    const allowed = readExtendedFields(extended ? { SHURIVA_AI_EXTENDED_FIELDS: JSON.stringify([
        { sourceId: id, table: target.table, field: target.field },
    ]) } : {})
    const store = new SourceDictionaries({ db, seal: secret.seal.bind(secret), open: secret.open.bind(secret),
        fingerprint: secret.fingerprint.bind(secret) }, allowed)
    const grant = { name: target.field, allowAiValues: true, permissionOrigin: "auto" as const }
    const schema: DatasourceSchema = {
        tables: [{ name: target.table, columns: [{ name: target.field, type: "text" }] }], warnings: [],
        preferences: { revision: 1, relations: [], tables: [{ name: target.table, description: "",
            columns: [{ name: target.field, description: "阶段", analysis: { ...analysis } }] }],
            access: { version: 3, tables: [{ name: target.table, columns: [grant] }] } },
    }
    const read = () => store.read(source, schema, target)
    const merge = (old: SourceDictionary, items: DictionaryMapping[]) => store.merge(source, schema, target, old, items)
    const change = (old: SourceDictionary, update: Omit<NonNullable<DictionaryRequest["change"]>, "binding" | "revision">) =>
        store.manage(source, schema, { ...target, change: { binding: old.binding, revision: old.revision, ...update } })
    return { db, store, source, schema, grant, target, read, merge, change }
}

test("C03/C14 extended policy is exact and 100 visible plus removed entries is an atomic limit", t => {
    const rows = Array.from({ length: 101 }, (_, i) => ({ value: String(i), label: "分类" + i }))
    const ordinary = fieldStore(t)
    assert.throws(() => ordinary.merge(ordinary.read(), rows.slice(0, 21)), { code: "invalid_input" })
    const { store, target, read, merge, change } = fieldStore(t, true)
    assert.ok(store.canExtendInspection(target))
    for (const other of [{ id: randomUUID() }, { field: "Phase" }, { table: "products2" }])
        assert.equal(store.canExtendInspection({ ...target, ...other }), false)
    for (const raw of ["malformed", "true", '[{"field":"phase"}]', '["all"]'])
        assert.throws(() => readExtendedFields({ SHURIVA_AI_EXTENDED_FIELDS: raw }), /SHURIVA_AI_EXTENDED_FIELDS/)
    assert.throws(() => merge(read(), rows.slice(0, 51)), { code: "invalid_input" })
    const initial = merge(read(), rows.slice(0, 50))
    assert.deepEqual(read().entries, rows.slice(0, 50))
    const removed = change(initial, { action: "remove", value: "0" })
    const full = merge(removed, rows.slice(50, 100))
    assert.equal(full.entries.length, 99)
    assert.deepEqual(full.removed, ["0"])
    assert.throws(() => merge(full, rows.slice(100)), { code: "invalid_input" })
    assert.deepEqual(read(), full)
})

test("on-demand classification is scoped to an authorized field and cannot override a recorded decision", t => {
    const { store, source, schema, target, grant, read, merge } = fieldStore(t)
    const note = schema.preferences.tables[0]!.columns[0]!
    delete note.analysis
    const empty = read()
    const assessment = { binding: empty.binding, metadataRevision: target.metadataRevision,
        classification: { sensitivity: "normal" as const, dictionary: true } }
    const approve = () => store.merge(source, schema, target, empty, [first], assessment)
    assert.throws(() => merge(empty, [first]), { code: "forbidden" })
    for (const invalid of [
        { ...assessment, binding: "b".repeat(64) },
        { ...assessment, metadataRevision: target.metadataRevision + 1 },
        ...(["sensitive", "uncertain"] as const).map(sensitivity => ({ ...assessment, classification: { sensitivity, dictionary: true } })),
        { ...assessment, classification: { sensitivity: "normal" as const, dictionary: false } },
    ]) assert.throws(() => store.merge(source, schema, target, empty, [first], invalid), { code: "forbidden" })
    for (const prior of [{ ...analysis, dictionary: false }, { ...analysis, sensitivity: "sensitive" as const },
        { ...analysis, sensitivity: "uncertain" as const }]) {
        note.analysis = prior
        assert.throws(approve, { code: "forbidden" })
    }
    delete note.analysis
    grant.allowAiValues = false
    assert.throws(approve, { code: "forbidden" })
    grant.allowAiValues = true
    assert.deepEqual(read(), empty)
    const saved = approve()
    assert.equal(saved.revision, 1)
    assert.equal(note.analysis, undefined)
    assert.deepEqual(merge(saved, [later]).entries, [first, later])
    assert.throws(approve, { code: "conflict" })
})

test("reanalysis only adds typed missing values, including after explicit clear, remove, disable and reset", t => {
    const { read, merge, change } = fieldStore(t)
    const supplied = merge(read(), [first])
    const named = change(supplied, { action: "edit", value: first.value, label: "人工名称" })
    assert.deepEqual(named.entries, [{ ...first, label: "人工名称", manualLabel: true }])
    const cleared = change(named, { action: "edit", value: first.value, color: null })
    assert.deepEqual(cleared.entries, [{ value: first.value, label: "人工名称", manualLabel: true, manualColor: true }])
    const fresh = merge(cleared, [{ ...first, color: "green" }, later])
    assert.deepEqual(fresh.entries, [...cleared.entries, later])
    const removed = change(fresh, { action: "remove", value: later.value })
    assert.deepEqual(removed.removed, [later.value])
    assert.deepEqual(merge(removed, [first, later]), removed)
    const disabled = change(removed, { action: "disable" })
    assert.deepEqual(merge(disabled, [{ value: 1, label: "新项" }]), disabled)
    const resumed = change(disabled, { action: "enable" })
    assert.deepEqual(change(resumed, { action: "reset", value: later.value }).entries, [...cleared.entries, later])
    const reset = change(read(), { action: "reset" })
    assert.deepEqual(reset.entries, [first, later])
    assert.deepEqual(reset.removed, [])
    const typed = merge(reset, [{ value: 1, label: "数值" }])
    assert.throws(() => merge(typed, [{ value: "1", label: "字符串" }]), { code: "invalid_input" })
    assert.throws(() => change(typed, { value: "1", action: "remove" }), { code: "invalid_input" })
    assert.deepEqual(read(), typed)
})

test("repairing a missing or duplicate automatic tone never replaces names, pinned or already distinct colors", t => {
    const { read, merge, change } = fieldStore(t)
    const plain = { value: "empty", label: "未配色" }
    const start = merge(read(), [first, { ...later, color: first.color }, plain])
    const pinned = change(start, { action: "edit", value: first.value, color: first.color })
    const result = merge(pinned, [{ ...first, color: "red" }, later, { ...plain, label: "改名无效", color: "gray" }])
    assert.deepEqual(result.entries, [{ ...first, manualColor: true }, later, { ...plain, color: "gray" }])
    assert.deepEqual(merge(result, [{ ...later, color: "gold" }]), result)
    assert.deepEqual(change(result, { action: "reset" }).entries, [first, later, { ...plain, color: "gray" }])
})

test("dictionary storage binds to the field and source, rejects stale or forged revisions and checks current permission", t => {
    const { db, store, source, schema, target, grant, merge, change, read } = fieldStore(t)
    const empty = read()
    const saved = merge(empty, [first])
    const rows = db.prepare("SELECT * FROM settings").all()
    assert.doesNotMatch(JSON.stringify(rows), /phase|products|red-code|待复核/)
    assert.throws(() => merge(empty, [later]), { code: "conflict" })
    assert.throws(() => change(empty, { action: "disable" }), { code: "conflict" })
    assert.throws(() => change({ ...saved, binding: "a".repeat(64) }, { action: "reset" }), { code: "conflict" })
    assert.deepEqual(read(), saved)
    const peer = { ...source, id: randomUUID() }
    assert.equal(store.read(peer, schema, { ...target, id: peer.id }).revision, 0)
    assert.equal(store.read({ ...source, config: { path: "other.sqlite" } }, schema, target).revision, 0)
    schema.tables[0]!.columns[0]!.type = "int"
    assert.equal(read().revision, 0)
    assert.throws(() => merge(saved, [later]), { code: "conflict" })
    schema.tables[0]!.columns[0]!.type = "text"
    assert.deepEqual(read(), saved)
    schema.preferences.tables[0]!.columns[0]!.analysis!.sensitivity = "uncertain"
    assert.throws(() => merge(saved, [later]), { code: "forbidden" })
    grant.allowAiValues = false
    assert.throws(read, { code: "forbidden" })
    assert.deepEqual(store.manage(source, schema, target), saved)
    schema.preferences.access.tables.length = 0
    assert.throws(() => store.manage(source, schema, target), { code: "forbidden" })
    assert.deepEqual(store.summaries(source, schema), [])
    store.remove(source.id)
    assert.deepEqual(db.prepare("SELECT * FROM settings").all(), [])
})

test("source dictionary HTTP access is scoped, summarized and checked against both metadata and dictionary revisions", async t => {
    const { app, storage, login, createSqliteFile, createSource } = await createFixture(t)
    const cookie = await login()
    const id = await createSource(cookie, "来源", createSqliteFile("red-code", ["私有数据"]))
    const { sources } = createDatasourceModule(storage, { usesDatasource: () => false })
    try {
        const { preferences } = await sources.describe(id)
        const table = "records", field = "status"
        const grant = preferences.access.tables[0]!.columns.find(c => c.name === field)!
        grant.allowAiValues = true
        preferences.tables = [{ name: table, description: "", columns: [{ name: field, description: "", analysis }] }]
        const saved = await sources.updateMetadata(id, preferences, undefined, undefined, "analysis")
        const input = { table, field, metadataRevision: saved.revision }
        const target = { id, engine: "sqlite" as const, ...input }
        const signal = new AbortController().signal
        const empty = await sources.readDictionary(target, signal)
        const current = await sources.mergeDictionary(target, empty, [first], signal, () => {})
        const url = "/api/datasources/" + id
        const endpoint = url + "/dictionary"
        const headers = { ...WRITE_HEADERS, cookie }
        const send = (payload: object) => app.inject({ method: "POST", url: endpoint, headers, payload })
        assert.equal((await app.inject({ method: "POST", url: endpoint, headers: WRITE_HEADERS, payload: input })).statusCode, 401)
        const schema = await app.inject({ url: url + "/schema", headers })
        assert.deepEqual(schema.json().dictionaries, [{ table, field, count: 1, disabled: false, reuse: "labels" }])
        assert.doesNotMatch(schema.body, /red-code|待复核|私有数据/)
        assert.deepEqual((await send(input)).json(), current)
        const change = { revision: current.revision, binding: current.binding, action: "edit", value: first.value, label: "修正" }
        assert.equal((await send({ ...input, change: { ...change, manualColor: true } })).statusCode, 400)
        const updated = (await send({ ...input, change })).json()
        assert.deepEqual(updated.entries, [{ ...first, label: "修正", manualLabel: true }])
        assert.equal(sources.dictionaryCurrent(target, current), false)
        assert.equal(sources.dictionaryCurrent(target, updated), true)
        assert.equal((await send({ ...input, change })).statusCode, 409)
        saved.access.tables[0]!.columns = saved.access.tables[0]!.columns.filter(c => c.name !== field)
        const revoked = await sources.updateMetadata(id, saved)
        assert.equal((await send(input)).statusCode, 409)
        assert.equal((await send({ ...input, metadataRevision: revoked.revision })).statusCode, 403)
        assert.equal((await sources.describe(id)).dictionaries, undefined)
        assert.equal(sources.dictionaryCurrent(target, updated), false)
        await sources.remove(id)
        assert.deepEqual(storage.db.prepare("SELECT 1 FROM settings WHERE key GLOB 'source-dictionary:*'").all(), [])
    } finally {
        await sources.close()
    }
})
