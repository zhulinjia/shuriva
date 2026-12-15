import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { DatasourceService } from "../../server/datasources/service.js"
import { WorkspaceService } from "../../server/workspaces/service.js"
import { displayChanges } from "../../shared/display-plan/document.js"
import { compileDisplayPlan } from "../../shared/display-plan/evaluate.js"
import { uuidSchema } from "../../shared/schemas/identifiers.js"
import { displayRuleSchema } from "../../shared/schemas/workspace-blocks/display-plan.js"
import { workspaceV2DocumentSchema } from "../../shared/schemas/workspace.js"
import { workspaceResponseSchema } from "../../shared/schemas/workspace-response.js"
import { createFixture, documentFor, WRITE_HEADERS } from "./fixture.js"

const endpoint = "/api/workspaces/display-formula"
const source = 'v1.startsWith("A") && v1.endsWith(".end") ? "通过" : v1'

async function setup(t: TestContext) {
    const fixture = await createFixture(t)
    const cookie = await fixture.login()
    const headers = { ...WRITE_HEADERS, cookie }
    const post = (payload: object) => fixture.app.inject({ method: "POST", url: endpoint, headers, payload })
    async function check(text: string) {
        const response = await post({ source: text })
        assert.equal(response.statusCode, 200, response.body)
        assert.equal(response.headers["cache-control"], "no-store")
        const body = response.json()
        assert.equal(body.ok, true, response.body)
        assert.deepEqual(Object.keys(body).sort(), ["ok", "rule"])
        const rule = displayRuleSchema.parse(body.rule)
        uuidSchema.parse(rule.id)
        assert.deepEqual(body.rule, rule)
        return rule
    }
    return { ...fixture, cookie, headers, post, check }
}

test("formula checks require a current session, the expected request header and an allowed origin", async (t) => {
    const { app, cookie, headers, post } = await setup(t)
    const denied = async (requestHeaders: Record<string, string>, expected: number) => {
        const response = await app.inject({ method: "POST", url: endpoint, headers: requestHeaders, payload: { source } })
        assert.equal(response.statusCode, expected)
        assert.equal(response.headers["cache-control"], "no-store")
        assert.doesNotMatch(response.body, /startsWith|通过/)
    }
    await denied(WRITE_HEADERS, 401)
    await denied({ cookie, origin: WRITE_HEADERS.origin, host: WRITE_HEADERS.host }, 403)
    await denied({ ...headers, origin: "https://foreign.invalid" }, 403)
    assert.equal((await post({ source })).json().ok, true)
    const compile = WorkspaceService.prototype.checkDisplayFormula
    const check = t.mock.method(WorkspaceService.prototype, "checkDisplayFormula", async function (this: WorkspaceService, input: string) {
        const result = await compile.call(this, input)
        const logout = await app.inject({ method: "POST", url: "/api/auth/logout", headers })
        assert.ok(logout.statusCode < 300)
        return result
    })
    await denied(headers, 401)
    assert.equal(check.mock.callCount(), 1)
    await denied(headers, 401)
    assert.equal(check.mock.callCount(), 1)
})

test("the strict formula request counts UTF-8 bytes before parsing and accepts exactly 2048 bytes", async (t) => {
    const { post, check } = await setup(t)
    const atLimit = " ".repeat(2048 - Buffer.byteLength(source)) + source
    assert.equal(Buffer.byteLength(atLimit), 2048)
    await check(atLimit)
    for (const invalid of [
        {}, { source: "" }, { source: " \n\t" }, { source: 1 }, { source: null },
        { source, row: { name: "private-row" } }, { source, field: "hidden" }, { source, workspaceId: "foreign" },
        { source: " " + atLimit }, { source: "私".repeat(683) },
    ]) {
        const response = await post(invalid)
        assert.equal(response.statusCode, 400, response.body)
        assert.doesNotMatch(response.body, /private-row|startsWith|foreign|私私私/)
    }
})

test("compiled formulas produce only temporary typed display rules with the declared cell semantics", async (t) => {
    const { check } = await setup(t)
    const cases: [string, unknown[], boolean[]][] = [
        [source, ["A.end", "AA", "B.end", null], [true, false, false, false]],
        ['(v1 == "A" || v1.contains("B")) && v1.endsWith("A") ? "通过" : v1',
            ["A", "B", "BA", "AB", "AA"], [true, false, true, false, false]],
        ['emailDomain(v1, "example.test") ? "通过" : v1',
            ["a@EXAMPLE.test", "@example.test", "a@sub.example.test", "a@b@example.test"], [true, false, false, false]],
        ['isEmpty(v1) ? "通过" : v1', [null, "", " ", 0, false], [true, true, false, false, false]],
        ['asciiEq(v1, "AÉ") ? "通过" : v1', ["aÉ", "Aé", "AÉ", null], [true, false, true, false]],
        ['asciiContains(afterOnce(v1, ":"), "XZ") ? "通过" : v1',
            ["a:xxz", "a:zz", "A:XZ:XZ", "XZ"], [true, false, false, false]],
    ]
    for (const [expression, values, expected] of cases) {
        const rule = await check(expression)
        const compiled = compileDisplayPlan({ version: 1, rules: [rule] })
        assert.deepEqual(compiled.page(values), expected.map((hit) =>
            hit ? { kind: "text", ruleId: rule.id, value: "通过" } : { kind: "inherit" }))
    }
})

test("unsupported branches and type or syntax errors return positions without echoing formulas or inputs", async (t) => {
    const { post } = await setup(t)
    const malformed = 'v1.startsWith("private-token") &&\n) ? "private-text" : v1'
    const unicode = 'v1 == "🌿" && ) ? "private-text" : v1'
    for (const expression of [
        malformed, unicode,
        'v1.startsWith(42) ? "private-text" : v1',
        'v1.startsWith(isEmpty(v1)) ? "private-text" : v1',
        'v1 == "private-token" ? " " : v1',
        '('.repeat(32) + 'isEmpty(v1)' + ')'.repeat(32) + ' ? "private-text" : v1',
        'v2 == "private-token" ? "private-text" : v1',
        'v1.matches("private-token") ? "private-text" : v1',
        'v1 == "private-token" ? v1 : "private-text"',
        'v1 == "private-token" ? "private-text" : v1.other',
        'v1 == "private-token" ? "private-text" : "private-fallback"',
        'isEmpty(v1) || v1.other == "private-token" ? "private-text" : v1',
        'isEmpty(v1) ? "private-text" : (v1 == "private-token" ? "private-other" : v1)',
    ]) {
        const response = await post({ source: expression })
        assert.equal(response.statusCode, 200)
        const body = response.json()
        assert.equal(body.ok, false)
        assert.deepEqual(Object.keys(body).sort(), ["column", "line", "message", "ok"])
        assert.ok(typeof body.message === "string" && body.message.trim())
        assert.ok(Number.isInteger(body.line) && body.line > 0)
        assert.ok(Number.isInteger(body.column) && body.column > 0)
        if (expression === malformed) assert.equal(body.line, 2)
        if (expression === unicode) assert.equal(body.column, [...unicode].indexOf(")") + 1)
        assert.doesNotMatch(response.body, /private-|startsWith|v1\.other|v1\.matches/)
    }
})

test("checking never edits or queries the workspace and normal saves persist only the validated rule", async (t) => {
    const { app, storage, createSource, createSqliteFile, cookie, headers, check } = await setup(t)
    const id = await createSource(cookie, "Display", createSqliteFile("ready", ["A.end", "B"]))
    const current = workspaceV2DocumentSchema.parse({ ...documentFor(id), version: 2 })
    const created = await app.inject({ method: "POST", url: "/api/workspaces", headers, payload: current })
    assert.equal(created.statusCode, 201)
    const initial = workspaceResponseSchema.parse(created.json())
    const url = "/api/workspaces/" + initial.id
    const stored = () => storage.db.prepare("SELECT revision, document FROM workspaces WHERE id = ?").get(initial.id)
    const before = stored()
    const reads = t.mock.method(DatasourceService.prototype, "execute")
    const metadata = t.mock.method(DatasourceService.prototype, "describe")
    const rule = await check(source)
    assert.equal(reads.mock.callCount(), 0)
    assert.equal(metadata.mock.callCount(), 0)
    assert.deepEqual(stored(), before)
    const displayPlan = { version: 1, rules: [rule] }
    const candidate = (plan: object) => ({
        ...current, components: [{ ...current.components[0], columns: [{ field: "name", displayPlan: plan }] }],
    })
    const valid = workspaceV2DocumentSchema.parse(candidate(displayPlan))
    const update = (document: object) => app.inject({
        method: "PUT", url, headers,
        payload: { revision: initial.revision, document, displayChanges: displayChanges(initial.document, valid) },
    })
    assert.equal((await update(candidate({ ...displayPlan, source }))).statusCode, 400)
    assert.deepEqual(stored(), before)
    const result = await update(valid)
    assert.equal(result.statusCode, 200, result.body)
    const saved = workspaceResponseSchema.parse(result.json())
    assert.equal(saved.revision, initial.revision + 1)
    assert.deepEqual(saved.document.queries, current.queries)
    const table = workspaceV2DocumentSchema.parse(saved.document).components[0]
    assert.ok(table?.type === "table")
    const persisted = table.columns?.[0]?.displayPlan?.rules[0]
    assert.ok(persisted && persisted.id !== rule.id)
    assert.deepEqual(persisted, { ...rule, id: persisted.id })
    assert.doesNotMatch(JSON.stringify(stored()), /v1\.|\? |formula|source"/)
})

test("turning off formula authoring leaves saved rules, history and normal saves available", async (t) => {
    const { app, createSource, createSqliteFile, cookie, headers, check, post } = await setup(t)
    const rule = await check(source)
    const id = await createSource(cookie, "Local", createSqliteFile("ready", ["A.end"]))
    const doc = workspaceV2DocumentSchema.parse({ ...documentFor(id), version: 2 })
    const created = await app.inject({ method: "POST", url: "/api/workspaces", headers, payload: doc })
    const initial = workspaceResponseSchema.parse(created.json())
    const url = "/api/workspaces/" + initial.id
    const changed = workspaceV2DocumentSchema.parse({
        ...doc, components: [{ ...doc.components[0], columns: [{ field: "name", displayPlan: { version: 1, rules: [rule] } }] }],
    })
    const write = async (payload: object) => {
        const response = await app.inject({ method: "PUT", url, headers, payload })
        assert.equal(response.statusCode, 200, response.body)
        return workspaceResponseSchema.parse(response.json())
    }
    const saved = await write({ revision: initial.revision, document: changed, displayChanges: displayChanges(doc, changed) })
    const key = "SHURIVA_DISABLE_DISPLAY_FORMULA"
    const previous = process.env[key]
    t.after(() => {
        if (previous === undefined) delete process.env[key]
        else process.env[key] = previous
    })
    process.env[key] = "1"
    const disabled = await post({ source })
    assert.equal(disabled.statusCode, 503)
    assert.doesNotMatch(disabled.body, /startsWith/)
    const fetched = workspaceResponseSchema.parse((await app.inject({ url, headers })).json())
    assert.deepEqual(fetched.document, saved.document)
    const component = workspaceV2DocumentSchema.parse(fetched.document).components[0]
    assert.ok(component?.type === "table")
    const plan = component.columns?.[0]?.displayPlan
    assert.equal(compileDisplayPlan(plan).evaluate("A.end").kind, "text")
    const edited = await write({ revision: fetched.revision, document: doc, displayChanges: displayChanges(fetched.document, doc) })
    const restored = await write({ revision: edited.revision, history: "undo" })
    assert.deepEqual(restored.document, saved.document)
})
