import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test, { type TestContext } from "node:test"
import Database from "better-sqlite3"
import { currentRules } from "../../server/datasources/semantics.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { datasourceSchemaResponse } from "../../shared/schemas/datasource-metadata.js"
import { createFixture, WRITE_HEADERS } from "./fixture.js"

async function setup(t: TestContext) {
    const { app, login, createSqliteFile, createSource } = await createFixture(t)
    const cookie = await login()
    const headers = { ...WRITE_HEADERS, cookie }
    const path = createSqliteFile("ok", ["private-row"])
    const url = "/api/datasources/" + await createSource(cookie, "test", path)
    function change(sql: string) {
        const db = new Database(path)
        try { db.exec(sql) } finally { db.close() }
    }
    async function schema() {
        const result = await app.inject({ method: "GET", url: url + "/schema", headers })
        assert.equal(result.statusCode, 200, result.body)
        assert.doesNotMatch(result.body, /private-row/)
        const data = datasourceSchemaResponse.parse(result.json())
        const fingerprint = data.tables.find(table => table.name === "records")?.fingerprint
        assert.ok(fingerprint)
        assert.match(fingerprint, /^[0-9a-f]{64}$/)
        assert.ok(data.ruleHistory)
        return { ...data, fingerprint, ruleHistory: data.ruleHistory }
    }
    let revision = 0
    const put = (semantics?: object[], expected = revision) => app.inject({
        method: "PUT", url: url + "/metadata", headers,
        payload: { ...emptyDatasourcePreferences(), revision: expected, semantics },
    })
    async function save(semantics?: object[]) {
        const result = await put(semantics)
        assert.equal(result.statusCode, 200, result.body)
        assert.equal(result.json().revision, ++revision)
        return revision
    }
    const { fingerprint } = await schema()
    const rule = {
        id: randomUUID(), table: "records", field: "status", label: "记录状态", description: "业务流程状态",
        dictionary: [{ value: "ok", label: "完成" }], status: "confirmed" as const, fingerprint,
    }
    return { rule, schema, save, put, change }
}

test("only confirmed rules take effect and unrelated metadata edits retain the rules without archiving them", async (t) => {
    const { rule, save, schema, put } = await setup(t)
    const suggestion = {
        id: randomUUID(), table: "records", label: "业务记录", description: "待确认", status: "suggestion", fingerprint: rule.fingerprint,
    }
    const rules = [rule, suggestion]
    await save(rules)
    const before = await schema()
    assert.deepEqual(currentRules(before), [rule])
    assert.deepEqual(before.ruleHistory, [])
    for (const invalid of [
        [rule, { ...rule, label: "重复标识" }],
        [{ ...rule, dictionary: [...rule.dictionary, { value: "ok", label: "待定" }] }],
        [{ ...suggestion, unit: "件" }],
    ]) assert.equal((await put(invalid)).statusCode, 400)
    await save()
    const previousRevision = await save(rules)
    const preserved = await schema()
    assert.deepEqual(preserved.preferences.semantics, rules)
    assert.deepEqual(preserved.ruleHistory, before.ruleHistory)
    assert.equal((await put([], 0)).statusCode, 409)
    await save([])
    const removed = await schema()
    assert.deepEqual(currentRules(removed), [])
    assert.deepEqual(removed.ruleHistory[0], { revision: previousRevision, semantics: rules })
    await save(removed.ruleHistory[0]!.semantics)
    assert.deepEqual(currentRules(await schema()), [rule])
})

test("schema drift suspends affected rules without silently rebinding them or blocking unrelated saves", async (t) => {
    const { change, rule, schema, save, put } = await setup(t)
    await save([rule])
    change("CREATE TABLE unrelated(id INTEGER PRIMARY KEY)")
    assert.deepEqual(currentRules(await schema()), [rule])
    change("ALTER TABLE records RENAME COLUMN status TO state")
    const drift = await schema()
    assert.notEqual(drift.fingerprint, rule.fingerprint)
    assert.deepEqual(currentRules(drift), [])
    assert.deepEqual(drift.preferences.semantics, [rule])
    await save([rule])
    for (const stale of [
        { ...rule, field: "state" },
        { ...rule, fingerprint: drift.fingerprint },
        { ...rule, label: "过期编辑" },
    ]) {
        const result = await put([stale])
        assert.ok([400, 409].includes(result.statusCode), result.body)
    }
    const rebound = { ...rule, field: "state", fingerprint: drift.fingerprint }
    await save([rebound])
    assert.deepEqual(currentRules(await schema()), [rebound])
})

test("semantic history retains the ten most recent earlier versions in descending revision order", async (t) => {
    const { rule, save, schema } = await setup(t)
    const versions = []
    for (let i = 1; i <= 12; i++) {
        const semantics = [{ ...rule, label: "状态 " + i }]
        const revision = await save(semantics)
        versions.push({ revision, semantics })
    }
    const result = await schema()
    assert.deepEqual(result.preferences.semantics, versions.at(-1)?.semantics)
    assert.deepEqual(result.ruleHistory, versions.slice(-11, -1).reverse())
})
