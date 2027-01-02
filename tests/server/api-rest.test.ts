import assert from "node:assert/strict"
import test from "node:test"
import type { ApiOperation, ApiValues } from "../../shared/schemas/api-source.js"
import { importRest, restRequest, validateRest } from "../../server/datasources/api/rest.js"

const endpoint = "https://example.com"
const hidden = "do-not-keep"
const prototype: ApiOperation = {
    id: "lookup", name: "明细", kind: "read", enabled: false, ai: false, automatic: false,
    method: "POST", path: "/users/{id}", page: { kind: "none" }, constants: { action: "lookup" },
    inputs: [
        { key: "id", type: "string", location: "path", required: true },
        { key: "mode", type: "string", location: "header", path: ["X_Mode"] },
        { key: "action", type: "string", location: "body" },
        { key: "active", type: "boolean", location: "body", path: ["data", "flag"] },
        { key: "page", type: "integer", location: "query" },
        { key: "states", type: "string", list: true, location: "body", path: ["data", "states"] },
    ], fields: [], result: [],
}

test("REST compiles the four explicit locations without mixing values into the target", () => {
    const request = restRequest(prototype, { id: "A B", active: false, mode: "read", action: "lookup", page: 0, states: ["ok", ""] })
    assert.equal(request.path, "/users/A%20B")
    assert.equal(request.query?.toString(), "page=0")
    assert.deepEqual(request.headers, { "x-mode": "read" })
    assert.deepEqual(request.body, { action: "lookup", data: { flag: false, states: ["ok", ""] } })
    assert.deepEqual(restRequest(prototype, { id: "ok", action: "lookup", states: [], active: null }).body,
        { action: "lookup", data: { states: [], flag: null } })
    const invalid: ApiValues[] = [{ id: ".." }, { id: "a/b" }, { action: "replace" }, { mode: "a\r\nb" }, { other: true }]
    for (const extra of invalid) {
        assert.throws(() => restRequest(prototype, { id: "ok", action: "lookup", ...extra }), { code: "invalid_input" })
    }
})

test("unsafe headers, ambiguous paths, duplicate or parent/child inputs and incompatible methods are refused", () => {
    for (const path of ["/{id}/{id}", "/{other}", "/..", "//example.org", "/{id}?x", "/{id}/%XX", "/part{id}"]) {
        assert.throws(() => validateRest({ ...prototype, path }), { code: "invalid_input" })
    }
    for (const path of [["data"], ["data", "flag"], ["action", "type"], ["constructor"]]) {
        assert.throws(() => validateRest({ ...prototype, inputs: [...prototype.inputs, { key: "x", type: "string", path }] }))
    }
    assert.throws(() => validateRest({ ...prototype, method: "DELETE" }))
    assert.throws(() => validateRest({ ...prototype, method: "GET" }))
    assert.throws(() => validateRest({ ...prototype, inputs: [...prototype.inputs,
        { location: "header", type: "string", key: "Authorization" }] }))
})

test("cURL input is static and returns types only, stripping credentials and examples", () => {
    const result = importRest("curl", "curl 'https://example.com/users/4321?keyword=do-not-keep&token=do-not-keep' \\\n" +
        " -H 'Authorization: Bearer do-not-keep' -H 'Content-Type: application/json' " +
        "--data-raw '{\"params\":{\"n\":5,\"name\":\"do-not-keep\",\"active\":true}}'")
    assert.ok(!JSON.stringify(result).includes(hidden))
    assert.equal(result.endpoint, endpoint)
    const op = result.operations[0]!
    assert.equal(op.enabled, false)
    assert.equal(op.path, "/users/{segment2}")
    assert.equal(op.kind, "write")
    assert.deepEqual(op.inputs.map(i => [i.key, i.type]), [
        ["segment2", "string"], ["keyword", "string"], ["params_n", "integer"], ["params_name", "string"], ["params_active", "boolean"],
    ])
    for (const unsafe of ["curl https://example.com -d @secret", "curl https://example.com --upload-file test",
        "curl https://example.com; echo command", "curl $(pwd)", "curl https://do-not-keep@example.com"]) {
        assert.throws(() => importRest("curl", unsafe), err => err instanceof Error && !err.message.includes(hidden))
    }
})

const schema = {
    openapi: "3.0.3", servers: [{ url: endpoint + "/api" }],
    paths: { "/records/{id}": { get: {
        operationId: "getRecords", parameters: [{ name: "id", in: "path", schema: { type: "integer", example: hidden } }],
        responses: { "200": { content: { "application/json": { schema: { type: "object", properties: {
            items: { type: "array", items: { $ref: "#/components/schemas/Record" } }, total: { type: "integer" },
        } } } } } },
    } } },
    components: { schemas: { Record: { type: "object", properties: { id: { type: "integer" }, name: { type: "string", default: hidden } } } } },
}

test("OpenAPI imports local JSON references and YAML bodies and never returns example values", () => {
    const imported = importRest("openapi", JSON.stringify(schema))
    assert.equal(imported.endpoint, endpoint + "/api")
    assert.ok(!JSON.stringify(imported).includes(hidden))
    const op = imported.operations[0]!
    assert.equal(op.enabled, false)
    assert.deepEqual(op.result, ["items"])
    assert.deepEqual(op.fields.map(f => f.key), ["id", "name"])
    assert.equal(restRequest(op, { id: 12 }).path, "/records/12")
    const yaml = [
        "openapi: 3.1.0", "paths:", "  /payments:", "    post:", "      requestBody:", "        content:",
        "          application/json:", "            schema:", "              type: object", "              properties:",
        "                amount: {type: number}", "      responses:", "        '204': {description: done}",
    ].join("\n")
    const payment = importRest("openapi", yaml).operations[0]!
    assert.equal(payment.kind, "write")
    assert.deepEqual(restRequest(payment, { amount: 1.5 }).body, { amount: 1.5 })
    for (const reference of ["https://example.com/spec.json", "file:///spec", "#/components/schemas/Invalid"]) {
        assert.throws(() => importRest("openapi", JSON.stringify(schema).replace("#/components/schemas/Record", reference)))
    }
})

test("OpenAPI date formats only annotate declared result strings and keep wire parameters unchanged", () => {
    const properties = {
        created: { type: "string", format: "date-time" }, birthday: { type: "string", format: "date" },
        code: { type: "string", format: "uuid" }, stamp: { type: "integer", format: "int64" },
    }
    const spec = structuredClone(schema)
    Object.assign(spec.components.schemas.Record, { properties })
    Object.assign(spec.paths["/records/{id}"].get.parameters[0]!.schema, { type: "string", format: "date" })
    const op = importRest("openapi", JSON.stringify(spec)).operations[0]!
    assert.deepEqual(op.fields.map(f => [f.key, f.type, f.format]), [
        ["created", "string", "datetime"], ["birthday", "string", "date"],
        ["code", "string", undefined], ["stamp", "integer", undefined],
    ])
    assert.equal(op.inputs[0]?.type, "string")
    assert.ok(!Object.hasOwn(op.inputs[0]!, "format"))
    assert.equal(restRequest(op, { id: "2024-02-29" }).path, "/records/2024-02-29")
})
