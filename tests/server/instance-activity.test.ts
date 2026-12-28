import assert from "node:assert/strict"
import test from "node:test"
import { InstanceActivity } from "../../server/operations/instance-activity.js"
import { modelLimits } from "../../server/config/model-limits.js"
import { activitySchema } from "../../shared/schemas/instance-activity.js"
import { createFixture, WRITE_HEADERS } from "./fixture.js"

const url = "/api/instance/activity"
test("only authenticated clients see coarse HTTP outcomes, no business input or request URL", async t => {
    const { app, storage, login, createSource, createSqliteFile } = await createFixture(t)
    assert.equal((await app.inject({ url })).statusCode, 401)
    const cookie = await login()
    const headers = { ...WRITE_HEADERS, cookie }
    await createSource(cookie, "private-source", createSqliteFile("private-description", ["private-row"]))
    const request = await app.inject({ method: "POST", headers, url: "/api/database/authorize?note=private-string",
        payload: { password: "private-secret" } })
    assert.equal(request.statusCode, 400)
    const result = await app.inject({ url, headers })
    assert.equal(result.statusCode, 200, result.body)
    const report = activitySchema.parse(result.json())
    assert.deepEqual(report.events.map(({ kind, status }) => [kind, status]), [
        ["grant", 400], ["metadata", 200], ["datasource", 201], ["login", 200], ["access", 401],
    ])
    assert.equal(report.sessions, 1)
    assert.equal(report.databaseUnknown + report.apiUnresolved, 0)
    assert.equal(report.usage.requests, 0)
    assert.equal((await app.inject({ url: url + "?before=-1", headers })).statusCode, 400)
    assert.doesNotMatch(result.body + JSON.stringify(storage.db.prepare("SELECT * FROM audit").all()), /private-|cookie|session_hash/i)
})

test("activity cursor does not duplicate rows during concurrent requests, failed audit is reported separately", async t => {
    const { storage, app, login } = await createFixture(t)
    const cookie = await login()
    const log = new InstanceActivity(storage.db)
    for (let i = 0; i < 45; i++) assert.ok(log.record("workspace", 200))
    const first = log.read()
    assert.equal(first.events.length, 40)
    assert.ok(log.record("execute", 202))
    const second = log.read(first.next)
    assert.equal(second.events.length, 6)
    assert.equal(second.next, undefined)
    assert.equal(new Set([...first.events, ...second.events].map(e => e.id)).size, 46)
    storage.db.exec("CREATE TRIGGER fail_audit BEFORE INSERT ON audit BEGIN SELECT RAISE(IGNORE); END")
    const headers = { ...WRITE_HEADERS, cookie }
    assert.equal((await app.inject({ method: "POST", url: "/api/auth/revoke-others", headers })).statusCode, 200)
    const report = activitySchema.parse((await app.inject({ url, headers })).json())
    assert.ok(report.auditIncomplete)
})

test("invalid limits never silently open external access or include the supplied address in diagnostics", () => {
    assert.equal(modelLimits({}).allowedOrigins, undefined)
    assert.deepEqual(modelLimits({ SHURIVA_AI_ALLOWED_ORIGINS: "" }).allowedOrigins, [])
    assert.equal(modelLimits({ SHURIVA_AI_DAILY_TOKENS: "0" }).dailyTokens, 0)
    for (const value of ["", "-1", "1.5", "9007199254740992"]) {
        assert.throws(() => modelLimits({ SHURIVA_AI_DAILY_REQUESTS: value }))
    }
    for (const value of ["http://private-host", "https://private-host/a", "https://private-host,"]) {
        assert.throws(() => modelLimits({ SHURIVA_AI_ALLOWED_ORIGINS: value }), e => !String(e).includes("private-host"))
    }
})
