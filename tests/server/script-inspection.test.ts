import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { randomUUID } from "node:crypto"
import Database from "better-sqlite3"
import { structuralEvidence } from "../../server/ai/script-evidence.js"
import { inspectScriptField, type ScriptInspectionTarget } from "../../server/datasources/inspect-field.js"
import type { WorkspaceQuery } from "../../shared/schemas/workspace-query.js"
import { createDatasourceModule } from "../../server/datasources/module.js"
import { readSampleFields } from "../../server/datasources/schemas/inspection-policy.js"
import { applyLocalEnvironment } from "../../server/environment.js"
import { nativeQuery } from "../fixtures/native-query.js"
import { createFixture } from "./fixture.js"

const signal = new AbortController().signal
const table = "series"
const field = "reading"
const allowed = (id: string) => JSON.stringify([{ sourceId: id, table, field }])
const grant = (id: string) => readSampleFields({ SHURIVA_AI_SAMPLE_FIELDS: allowed(id) })

test("script sample disclosure has a separate opt-in for the exact physical field", () => {
    const id = randomUUID()
    const target = { id, table, field }
    const env: NodeJS.ProcessEnv = { SHURIVA_AI_EXTENDED_FIELDS: allowed(id) }
    assert.equal(readSampleFields(env)(target), false)
    const settings = "SHURIVA_AI_SAMPLE_FIELDS='" + allowed(id) + "'"
    applyLocalEnvironment(env, settings)
    const canSample = readSampleFields(env)
    assert.ok(canSample(target))
    for (const changes of [{ id: randomUUID() }, { table: "other" }, { field: "Reading" }]) {
        assert.equal(canSample({ ...target, ...changes }), false)
    }
    const host = { SHURIVA_AI_SAMPLE_FIELDS: "" }
    applyLocalEnvironment(host, settings)
    assert.equal(readSampleFields(host)(target), false)
    assert.throws(() => readSampleFields({ SHURIVA_AI_SAMPLE_FIELDS: '["*"]' }), /SHURIVA_AI_SAMPLE_FIELDS/)
})

async function fixture(t: TestContext, engine: "file" | "sqlite", extend?: (db: Database.Database) => void) {
    const { storage, createSqliteFile } = await createFixture(t)
    const { sources, fileImports } = createDatasourceModule(storage, { usesDatasource: () => false })
    t.after(() => sources.close())
    let id: string
    if (engine === "sqlite") {
        const path = createSqliteFile("fixture", [])
        const db = new Database(path)
        try {
            db.exec("CREATE TABLE series (seq INTEGER PRIMARY KEY, reading REAL, channel TEXT, recorded DATE)")
            const insert = db.prepare("INSERT INTO series VALUES (?, ?, ?, ?)")
            db.transaction(() => {
                for (let i = 0; i < 100; i++) insert.run(i, i === 0 ? null : i + 0.25, i % 2 ? "odd" : "even", i < 6 ? "2020-01-01" : "2020-02-01")
                extend?.(db)
            })()
        } finally {
            db.close()
        }
        id = (await sources.create({ engine, name: "local", config: { path } })).id
    } else {
        const data = ["seq,reading,channel,recorded", ...Array.from({ length: 100 }, (_, i) =>
            [i, i === 0 ? "" : i + 0.25, i % 2 ? "odd" : "even", i < 6 ? "2020-01-01" : "2020-02-01"].join(","))]
        id = (await fileImports.create({
            name: "local", files: [{ name: "series.csv", content: Buffer.from(data.join("\n")).toString("base64") }],
            tables: [{ fileIndex: 0, sheet: table, table, mode: "add" }],
        })).id
    }
    const { preferences, fileRevision } = await sources.describe(id)
    const save = async (allowAiValues: boolean) => {
        const selected = preferences.access.tables.find(t => t.name === table)!
        selected.columns.find(c => c.name === field)!.allowAiValues = allowAiValues
        preferences.tables = [{ name: table, description: "", columns: [{ name: field, description: "", analysis: {
            sensitivity: "normal", businessRole: "measurement", reason: "approved", dictionary: false,
        } }] }]
        const updated = await sources.updateMetadata(id, preferences, undefined, undefined, "analysis")
        preferences.revision = updated.revision
        return { id, table, field, engine, fileRevision, metadataRevision: updated.revision }
    }
    const target = await save(true)
    const authorized = {
        canSampleInspection: grant(id),
        describe: sources.describe.bind(sources), execute: sources.execute.bind(sources),
        isScopeCurrent: sources.isScopeCurrent.bind(sources),
    }
    return { target, authorized, save }
}

test("100000-row SQLite probes constrain reads, UTF-8 disclosure and structural evidence", async t => {
    const fits = "测".repeat(2729) + "x"
    assert.equal(Buffer.byteLength(JSON.stringify([fits])), 8192)
    const { target, authorized } = await fixture(t, "sqlite", db => {
        const insert = db.prepare("INSERT INTO series (seq, reading, channel) VALUES (?, ?, 'private-neighbor')")
        // SQLite permits mixed storage classes in this ordinary table.
        insert.run(100, fits)
        insert.run(101, fits + "y")
        for (let i = 102; i < 100_000; i++) insert.run(i, i + 0.25)
        assert.deepEqual(db.prepare("SELECT count(*) AS n FROM series").get(), { n: 100_000 })
    })
    const reads: number[] = []
    const observed: typeof authorized = { ...authorized, execute: async (...args) => {
        const rows = await authorized.execute(...args)
        reads.push(rows.length)
        for (const row of rows) assert.deepEqual(Object.keys(row), ["label"])
        return rows
    } }
    const probe = async (mode: "sample" | "profile" | "statistics", start: number, remaining?: number) => {
        const query = nativeQuery(target.id, "SELECT seq, reading AS label, channel FROM series WHERE seq >= " + start + " ORDER BY seq",
            table, ["seq", "label", "channel"])
        const started = performance.now()
        const result = await inspectScriptField(observed, { ...target, scope: { query, output: "label" }, remaining }, signal, mode)
        t.diagnostic(JSON.stringify({ mode, remaining, status: result.status, bytes: Buffer.byteLength(JSON.stringify(result)),
            ms: Math.round(performance.now() - started) }))
        return result
    }
    assert.deepEqual(reads, [])
    const sample = await probe("sample", 90_000)
    assert.equal(sample.status, "success")
    assert.equal(sample.complete, false)
    assert.deepEqual(sample.values, Array.from({ length: 20 }, (_, i) => 90_000.25 + i))
    const profile = await probe("profile", 90_000)
    assert.deepEqual(profile, { ...sample, values: [] })
    const stats = await probe("statistics", 90_000, 3)
    assert.equal(stats.status, "success")
    assert.deepEqual(stats.values, [])
    assert.equal(stats.profile.minimum, 90_000.25)
    assert.equal(stats.profile.maximum, 90_002.25)
    assert.doesNotMatch(JSON.stringify(structuralEvidence(stats)), /90000|90002|private-neighbor/)
    const exact = await probe("sample", 100, 1)
    assert.equal(exact.status, "success")
    assert.deepEqual(exact.values, [fits])
    assert.doesNotMatch(JSON.stringify(structuralEvidence(exact, exact.values)), /测|private-neighbor/)
    assert.deepEqual(await probe("sample", 101, 1), { status: "too_many_values" })
    assert.deepEqual(await probe("sample", 90_000, 0), { status: "too_many_values" })
    assert.deepEqual(await inspectScriptField({ ...observed, canSampleInspection: () => false }, target, signal, "sample"),
        { status: "access_denied" })
    assert.deepEqual(reads, [20, 20, 3, 1, 1])
})

for (const engine of ["sqlite", "file"] as const) test(engine + " samples stay within approved projections and never claim completeness", async t => {
    const { target, authorized, save } = await fixture(t, engine)
    const { id } = target
    const query = nativeQuery(id, "SELECT seq, reading AS label, channel FROM series WHERE seq > 1 ORDER BY seq",
        table, ["seq", "label", "channel"], { filters: [{ field: "channel", operator: "eq", value: "odd" }], limit: 2, offset: 1 })
    const scoped: ScriptInspectionTarget = { ...target, scope: { query, output: "label" } }
    const sample = await inspectScriptField(authorized, scoped, signal, "sample")
    assert.deepEqual(sample, { status: "success", complete: false, values: [5.25, 7.25],
        profile: { examined: 2, nulls: 0, types: ["number"] } })
    const high = await inspectScriptField(authorized, target, signal, "sample")
    assert.equal(high.status, "success")
    assert.equal(high.complete, false)
    assert.equal(high.profile.examined, 20)
    assert.ok(high.values.length > 1 && high.values.length <= 20)
    const schema = await authorized.describe(id)
    const sameSample = { ...authorized, describe: async () => schema, execute: async () => sample.values.map(label => ({ label })) }
    const profile = await inspectScriptField(sameSample, scoped, signal, "profile")
    assert.deepEqual(profile, { ...sample, values: [] })
    const stats = await inspectScriptField(sameSample, scoped, signal, "statistics")
    assert.deepEqual(stats, { ...sample, values: [], profile: { ...sample.profile, minimum: 5.25, maximum: 7.25 } })
    if (engine === "sqlite") {
        const withinPeriod = await inspectScriptField(authorized, {
            ...target, scope: { query, output: "label", period: {
                field: "recorded", range: { type: "fixed", from: "2020-01-01", to: "2020-01-01" },
            } },
        }, signal, "sample")
        assert.deepEqual(withinPeriod, { ...sample, values: [5.25], profile: { ...sample.profile, examined: 1 } })
    }
    const small = { ...sameSample, execute: async (read: WorkspaceQuery) => {
        assert.equal(read.limit, 1)
        return [{ label: null }]
    } }
    assert.deepEqual(await inspectScriptField(small, { ...scoped, remaining: 1 }, signal, "sample"),
        { status: "success", complete: false, values: [], profile: { examined: 1, nulls: 1, types: [] } })
    let active = true
    const revoked = { ...sameSample, canSampleInspection: () => active, execute: async () => {
        active = false
        return [{ label: "private" }]
    } }
    assert.deepEqual(await inspectScriptField(revoked, scoped, signal, "sample"), { status: "access_denied" })
    const failRead = { ...sameSample, execute: () => assert.fail("rejected before database execution") }
    for (const scope of [
        { query: { ...query, datasourceId: randomUUID() }, output: "label" },
        { query, output: "channel" },
        { query: nativeQuery(id, "SELECT reading AS channel FROM series", table, ["channel"]), output: "channel" },
        { query: nativeQuery(id, "SELECT reading + 1 AS label FROM series", table, ["label"]), output: "label" },
    ]) {
        assert.deepEqual(await inspectScriptField(failRead, { ...target, scope }, signal, "sample"), { status: "unsupported" })
    }
    assert.deepEqual(await inspectScriptField({ ...failRead, canSampleInspection: undefined }, scoped, signal, "sample"), { status: "access_denied" })
    for (const level of ["sensitive", "uncertain"] as const) {
        schema.preferences.tables[0]!.columns[0]!.analysis!.sensitivity = level
        assert.deepEqual(await inspectScriptField(failRead, target, signal, "sample"), { status: "unsupported" })
    }
    const revokedField = await save(false)
    assert.deepEqual(await inspectScriptField({ ...failRead, describe: authorized.describe }, revokedField, signal, "sample"), { status: "access_denied" })
    assert.deepEqual(await inspectScriptField(failRead, target, signal, "sample"), { status: "scope_changed" })
})
