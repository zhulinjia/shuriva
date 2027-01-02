import assert from "node:assert/strict"
import test from "node:test"
import { apiFixture, operation } from "../fixtures/api-origin.js"
import { inferStructure, projectResponse } from "../../server/datasources/api/result.js"
import { discoveredFields } from "../../src/app/community/datasources/api-discovery.js"
import { apiOperationSchema } from "../../shared/schemas/api-source.js"

test("declared temporal fields validate every projected value and preserve nullable raw strings", () => {
    const date = { key: "dayValue", type: "string", path: ["dayValue"], format: "date" } as const
    const config = { ...operation(), fields: [date,
        { key: "sentAt", type: "string", path: ["sentAt"], format: "datetime", nullable: true }] }
    const op = apiOperationSchema.parse(config)
    for (const type of ["number", "integer", "boolean"]) {
        assert.ok(!apiOperationSchema.safeParse({ ...config, fields: [{ ...date, type }] }).success)
    }
    assert.ok(!apiOperationSchema.safeParse({ ...config, inputs: [{ key: "day", type: "string", format: "date" }] }).success)
    const row = { dayValue: "2024-02-29", sentAt: "2024-02-29T23:45:13.001-03:30" }
    const items = [row, { ...row, sentAt: null }, { ...row, sentAt: "2024-02-29 23:45:13" }]
    const fields = ["dayValue", "sentAt"]
    assert.deepEqual(projectResponse(op, { items }, fields).rows, items)
    for (const patch of [{ dayValue: null }, { dayValue: "2025-02-29" }, { dayValue: row.sentAt },
        { sentAt: row.dayValue }, { sentAt: "" }, { sentAt: 1720000000 }, { sentAt: "2024-02-29T25:01:00Z" }]) {
        assert.throws(() => projectResponse(op, { items: [...items, { ...row, ...patch }] }, fields), { code: "upstream_failure" })
    }
    const unrelated = { items: [{ ...row, sentAt: "unrequested" }] }
    assert.deepEqual(projectResponse(op, unrelated, ["dayValue"]).rows, [{ dayValue: row.dayValue }])
    const suggestions = inferStructure({ items }, [], true)
    assert.deepEqual(suggestions.fields.map(f => f.format), ["date", "datetime"])
    assert.doesNotMatch(JSON.stringify(suggestions), /2024/)
    const mixed = inferStructure({ items: [...items, { dayValue: "2025-02-29", sentAt: row.dayValue }] }, [], true)
    assert.ok(mixed.fields.every(f => !f.format))
    assert.equal(inferStructure({ items }, []).fields.find(f => f.key === "dayValue")?.format, undefined)
})

test("the API test checks declared dates without reporting the source value", async t => {
    let value = "private-invalid-value"
    const { app, headers, source, save } = await apiFixture(t, () => ({ items: [{ sentAt: value }] }))
    source.operations = [operation({ fields: [{ key: "sentAt", type: "string", path: ["sentAt"], format: "datetime" }] })]
    const { id } = await save()
    const check = () => app.inject({ method: "POST", url: "/api/datasources/api/test", headers,
        payload: { id, source, revision: 1, values: {}, operationId: "directory", confirmed: true } })
    const invalid = await check()
    assert.ok(invalid.statusCode >= 400)
    assert.doesNotMatch(invalid.body, /private-invalid-value/)
    value = "2024-11-01T13:59:37Z"
    const valid = await check()
    assert.equal(valid.statusCode, 200, valid.body)
    assert.equal(valid.json().fields[0].format, "datetime")
    assert.ok(!valid.body.includes(value))
})

test("REST discovery preserves known paths and permissions, skips null samples and blocks ambiguous keys", () => {
    const op = operation({ automatic: true, identity: "id", fields: [
        { key: "id", type: "integer", path: ["id"] },
        { key: "alias", type: "string", path: ["profile", "name"], label: "名称", ai: false },
    ] })
    const found = inferStructure({ items: [{ id: 1, profile: null, total: null }, { id: 2, profile: { name: "x" }, total: 5 }] }, [])
    const change = discoveredFields(op, found).change
    assert.ok(change)
    assert.deepEqual(change.fields?.slice(0, 2), op.fields)
    assert.deepEqual(change.fields?.slice(2), [{ key: "total", path: ["total"], type: "number", nullable: true, ai: false }])
    assert.equal(({ ...op, ...change }).identity, "id")
    assert.ok(!change.enabled && !change.ai && !change.automatic)
    assert.equal(discoveredFields(op, { ...found, result: ["other"] }).change, undefined)
    assert.equal(discoveredFields(op, inferStructure([{ alias: "x" }], [])).change, undefined)
    const huge = { items: Array(200).fill({ profile: { name: "x".repeat(12000) } }) }
    assert.throws(() => projectResponse(operation(), huge, ["name"], 200), /结果过大/)
})

test("import, save and schema discovery stay offline until a single authorized read test", async t => {
    const { app, headers, source, calls, save } = await apiFixture(t, () => ({ items: [{ profile: { name: "not-returned" } }] }))
    const imported = await app.inject({ method: "POST", headers, url: "/api/datasources/api/import",
        payload: { format: "curl", text: "curl 'https://example.org/list' -H 'Authorization: Bearer private-marker'" } })
    assert.equal(imported.statusCode, 200, imported.body)
    assert.doesNotMatch(imported.body, /private-marker/)
    source.operations.push(operation({ id: "apply", method: "POST", kind: "write", fields: [] }))
    const { id, url } = await save()
    const schema = await app.inject({ headers, url: "/api/datasources/" + id + "/schema" })
    assert.equal(schema.statusCode, 200, schema.body)
    assert.doesNotMatch(schema.body, /127\.0\.0\.1|profile|private-marker/)
    assert.doesNotMatch(JSON.stringify(schema.json().tables), /apply/)
    assert.equal(schema.json().apiActions[0].operationId, "apply")
    const check = (extra = {}) => app.inject({ method: "POST", url: "/api/datasources/api/test", headers,
        payload: { source, revision: 1, id, values: {}, operationId: "directory", confirmed: true, ...extra } })
    for (const extra of [{ operationId: "apply" }, { confirmed: false }, { values: { other: "unexpected" } }, { revision: 0 }]) {
        assert.ok((await check(extra)).statusCode >= 400)
    }
    for (const patch of [{ id: "apply", method: "POST" as const, enabled: false }, { id: "new" }, { path: "/changed" }]) {
        const op = operation(patch)
        const changed = { ...source, operations: [op] }
        assert.equal((await check({ source: changed, operationId: op.id })).statusCode, 400)
    }
    assert.deepEqual(calls, [])
    const result = await check()
    assert.equal(result.statusCode, 200, result.body)
    assert.doesNotMatch(result.body, /not-returned/)
    assert.equal(result.json().fields[0].key, "profile_name")
    const update = () => app.inject({ method: "PUT", url, headers, payload: { source, revision: 1 } })
    assert.equal((await update()).statusCode, 200)
    assert.equal((await update()).statusCode, 409)
    assert.deepEqual(calls, ["/list"])
})

test("same-address JSON reads preserve constants and types, optional zero and empty inputs survive", async t => {
    const received: unknown[] = []
    const { app, headers, source, calls, save } = await apiFixture(t, (_url, raw) => {
        received.push(JSON.parse(raw))
        return { code: 4, items: [{ untrusted: "do-not-reflect" }] }
    })
    source.operations = [operation({
        method: "POST", constants: { method: "lookup" }, success: { path: ["code"], equals: 0 },
        inputs: [{ key: "method", type: "string" }, { key: "count", type: "integer", path: ["data", "count"] },
            { key: "enabled", type: "boolean" }, { key: "term", type: "string" }],
    })]
    const { id } = await save()
    const check = (values: object) => app.inject({ method: "POST", url: "/api/datasources/api/test", headers,
        payload: { source, revision: 1, id, values, operationId: "directory", confirmed: true } })
    for (const input of [{ method: "modify" }, { count: "3" }, { enabled: 1 }]) {
        assert.equal((await check(input)).statusCode, 400)
    }
    assert.deepEqual(calls, [])
    const response = await check({ count: 0, enabled: false, term: "" })
    assert.ok(response.statusCode >= 400)
    assert.doesNotMatch(response.body, /untrusted|do-not-reflect/)
    assert.deepEqual(received, [{ method: "lookup", data: { count: 0 }, enabled: false, term: "" }])
})
