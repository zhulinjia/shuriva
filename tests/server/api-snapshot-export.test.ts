import assert from "node:assert/strict"
import test from "node:test"
import { parse } from "csv-parse/sync"
import { unzipSync } from "fflate"
import { queryOperation } from "../../shared/schemas/workspace-query.js"
import { apiFixture, operation } from "../fixtures/api-origin.js"

test("API exports bind saved inputs, permissions, selection and complete cached ranges without any HTTP replay", async t => {
    const { app, calls, source, save, headers, login } = await apiFixture(t, url => {
        const page = Number(new URL(url, "http://local").searchParams.get("page"))
        return { items: ["A", "B", "C"].slice((page - 1) * 2, page * 2)
            .map(name => ({ profile: { name }, private: "never" })), total: 3 }
    })
    source.operations = [operation({ inputs: [{ key: "page", type: "integer" },
        { key: "size", type: "integer", choices: ["2"] }, { key: "category", type: "string", required: true }],
        page: { kind: "page", position: "page", size: "size", total: ["total"] } })]
    const api = await save()
    const query = { id: "q", operation: queryOperation, datasourceId: api.id, table: "directory", limit: 2,
        sql: "SELECT name AS label FROM directory", inputs: ["name"], fields: ["label"], api: { revision: api.revisions.directory } }
    const doc = { version: 3, title: "目录", queries: [query], components: [
        { type: "table", title: "客户", queryId: "q", id: "list", controls: [
            { id: "customer", field: "name", valueType: "text", operator: "eq", label: "客户" },
        ] },
    ] }
    const post = (path: string, payload: object, cookie = headers.cookie) =>
        app.inject({ method: "POST", url: "/api/workspaces" + path, headers: { ...headers, cookie }, payload })
    const saved = await post("", doc)
    assert.equal(saved.statusCode, 201, saved.body)
    const { id, revision } = saved.json()
    const binding = { componentId: "list", revision }
    const inputs = { category: "internal" }
    const read = (offset = 0, refresh = false) => post("/api/read", { scope: { kind: "saved", id, revision },
        componentId: "list", params: { inputs }, runtime: { offset }, automatic: false, refresh })
    const first = await read()
    assert.equal(first.statusCode, 200, first.body)
    assert.deepEqual(first.json().filterOptions, [{ field: "name", outputField: "label" }])
    const snapshotId = first.json().snapshotId
    const request = { ...binding, params: { offset: 0 }, api: { snapshotId, inputs } }
    const options = "/" + id + "/export-options"
    const download = "/" + id + "/export"
    assert.ok((await post(options, binding)).statusCode >= 400)
    assert.ok((await post(options, request, await login())).statusCode >= 400)
    assert.ok((await post(options, { ...request, api: { snapshotId, inputs: { category: "changed" } } })).statusCode >= 400)
    const offer = await post(options, request)
    assert.equal(offer.statusCode, 200, offer.body)
    assert.equal(offer.json().snapshotComplete, false)
    assert.deepEqual(offer.json().fields, ["label"])
    assert.doesNotMatch(offer.body, /internal|never/)
    const payload = { ...request, token: offer.json().token, fields: ["label"], format: "csv", scope: "page" }
    async function excel(input: object) {
        const response = await post(download, { ...input, format: "xlsx" })
        assert.equal(response.statusCode, 200)
        assert.match(String(response.headers["content-disposition"]), /attachment.*xlsx/)
        const sheet = Buffer.from(unzipSync(response.rawPayload)["xl/worksheets/sheet1.xml"]!).toString()
        return [...sheet.matchAll(/<t[^>]*>([^<]*)<\/t>/g)].map(match => match[1])
    }
    const page = await post(download, payload)
    assert.equal(page.statusCode, 200, page.body)
    assert.deepEqual(parse(page.body, { bom: true }), [["label"], ["A"], ["B"]])
    assert.ok((await post(download, { ...payload, scope: "all" })).statusCode >= 400)
    assert.ok((await post(download, { ...payload, fields: ["private"] })).statusCode >= 400)
    assert.deepEqual(await excel(payload), ["label", "A", "B"])
    assert.ok((await post(download, { ...payload, format: "xlsx", scope: "all" })).statusCode >= 400)
    assert.ok((await post(download, { ...payload, format: "xlsx", fields: ["private"] })).statusCode >= 400)
    const selected = { ...payload, scope: "selected", selected: [{ index: 1, values: ["B"] }] }
    assert.deepEqual(await excel(selected), ["label", "B"])
    assert.equal((await post(download, { ...selected, format: "xlsx", selected: [{ index: 1, values: ["A"] }] })).statusCode, 409)
    const pick = (name: string) => post(download, { ...payload, scope: "selected", selected: [{ index: 1, values: [name] }] })
    assert.ok((await pick("A")).statusCode >= 400)
    assert.deepEqual(parse((await pick("B")).body, { bom: true }), [["label"], ["B"]])
    assert.equal(calls.length, 1)
    assert.equal((await read(2)).statusCode, 200)
    const filtered = { ...request, params: { table: { search: { fields: ["label"], value: "C" } } } }
    const full = await post(options, filtered)
    assert.equal(full.json().snapshotComplete, true)
    const all = { ...payload, ...filtered, scope: "all", token: full.json().token }
    const rows = await post(download, all)
    assert.equal(rows.statusCode, 200, rows.body)
    assert.deepEqual(parse(rows.body, { bom: true }), [["label"], ["C"]])
    assert.deepEqual(await excel(all), ["label", "C"])
    assert.ok((await post(download, { ...all, params: {} })).statusCode >= 400)
    assert.equal(calls.length, 2)
    const updated = await read(0, true)
    assert.notEqual(updated.json().snapshotId, snapshotId)
    assert.ok((await post(download, all)).statusCode >= 400)
    assert.ok((await post(download, { ...all, format: "xlsx" })).statusCode >= 400)
    const next = { ...request, api: { snapshotId: updated.json().snapshotId, inputs } }
    const latest = await post(options, next)
    assert.equal(latest.statusCode, 200, latest.body)
    source.operations[0]!.enabled = false
    const disable = await app.inject({ method: "PUT", url: api.url, headers, payload: { source, revision: 1 } })
    assert.ok(disable.statusCode < 300, disable.body)
    assert.ok((await post(download, { ...payload, ...next, token: latest.json().token })).statusCode >= 400)
    assert.equal(calls.length, 3)
})
