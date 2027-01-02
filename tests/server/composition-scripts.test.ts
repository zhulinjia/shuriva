import { scriptProposals } from "../fixtures/script-proposals.js"
import { readableField } from "../fixtures/native-query.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import Database from "better-sqlite3"
import { getQueryRelations } from "../../server/datasources/query.js"
import { resolveRowsRelation } from "../../server/datasources/related-rows.js"
import { TRANSFORM_HEADER, TRANSFORM_PROTOCOL, type TransformSpec } from "../../shared/schemas/browser-transform.js"
import type { DatasourceSchema } from "../../shared/schemas/datasource-metadata.js"
import { TRANSFORM_READ_HEADER, transformRunResponseSchema, transformTrialResponseSchema } from "../../shared/schemas/transform-access.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { workspaceQueryResultSchema } from "../../shared/schemas/workspace-results.js"
import { createFixture, WRITE_HEADERS } from "./fixture.js"

const root = "/api/workspaces"
const source = "opaque bytes only, deliberately not a program"
const link = { componentId: "zones", value: "East" }
const east = { controls: { zone: "East" } }
const parent = { key: 1, ...east }
const spec = (target: string, scope: TransformSpec["scope"] = "row", output: TransformSpec["output"] = "text"): TransformSpec =>
    ({ version: 1, kind: "browser-js", target, scope, output })

async function setup(t: TestContext) {
    const propose = scriptProposals(t)
    const previous = process.env.SHURIVA_BROWSER_TRANSFORMS
    process.env.SHURIVA_BROWSER_TRANSFORMS = "1"
    t.after(() => {
        if (previous === undefined) delete process.env.SHURIVA_BROWSER_TRANSFORMS
        else process.env.SHURIVA_BROWSER_TRANSFORMS = previous
    })
    const { app, login, createSource, directory } = await createFixture(t)
    const headers = { ...WRITE_HEADERS, cookie: await login(), [TRANSFORM_HEADER]: TRANSFORM_PROTOCOL, [TRANSFORM_READ_HEADER]: "1" }
    const path = join(directory, "orders.sqlite")
    const db = new Database(path)
    try {
        db.exec(`
            CREATE TABLE orders (id INTEGER PRIMARY KEY, zone TEXT, placed DATE, label TEXT, amount INTEGER, notes TEXT, hidden TEXT);
            CREATE TABLE lines (order_id INTEGER REFERENCES orders(id), zone TEXT, label TEXT);
            INSERT INTO orders VALUES (1,'East','2026-05-01','first',20,'private note','suppressed'),
                                      (2,'West','2026-05-02','second',30,'private note','suppressed');
            INSERT INTO lines VALUES (1,'bin-a','item one'), (2,'bin-b','item two');
        `)
    } finally {
        db.close()
    }
    const datasourceId = await createSource(headers.cookie, "订单", path)
    const url = "/api/datasources/" + datasourceId
    const metadata = async () => (await app.inject({ url: url + "/schema", headers })).json<DatasourceSchema>()
    const configure = async (policy: Partial<Pick<DatasourceSchema["preferences"], "access">>) => {
        const { preferences } = await metadata()
        const updated = await app.inject({
            method: "PUT", headers, url: url + "/metadata",
            payload: { ...preferences, ...policy },
        })
        assert.equal(updated.statusCode, 200, updated.body)
    }
    const restrict = async (...names: string[]) => {
        const { tables } = await metadata()
        await configure({ access: { version: 3, tables: tables.map(t => ({ name: t.name, columns:
            t.columns.filter(c => t.name !== "orders" || !names.includes(c.name)).map(c => readableField(c.name)) })) } })
    }
    await restrict("notes")
    const { tables, preferences } = await metadata()
    const relations = getQueryRelations(tables, preferences.relations, "sqlite", datasourceId)
    const relationId = relations.find(r => r.fromTable === "lines")?.id
    assert.ok(relationId)
    const mapping = resolveRowsRelation(datasourceId, "sqlite", tables, relations, relationId)
    assert.ok(mapping)
    const { keyField, keyType, childField, mappingFingerprint } = mapping
    const base = { datasourceId, table: "orders", operation: { id: "data.query", version: 2 } }
    const rows = { ...base, id: "rows", fields: ["id", "zone", "placed", "label", "amount", "hidden"],
        identity: "id", sql: "SELECT id, zone, placed, label, amount, hidden FROM orders" }
    const sum = { fn: "sum", field: "amount", as: "total" }
    const groups = { ...base, id: "groups", fields: ["zone", "total"], annotations: { dimensions: ["zone"], measures: [sum] },
        sql: "SELECT zone, SUM(amount) AS total FROM orders GROUP BY zone" }
    const dates = { ...groups, id: "dates", fields: ["bucket", "total"], annotations: { dimensions: ["bucket"], measures: [sum] },
        sql: "SELECT DATE(placed) AS bucket, SUM(amount) AS total FROM orders GROUP BY DATE(placed)",
        timeAxis: { field: "placed", as: "bucket", unit: "day" } }
    const totals = { ...base, id: "totals", fields: ["bucket"], inputs: ["zone"], sql: "SELECT SUM(amount) AS bucket FROM orders",
        annotations: { measures: [{ ...sum, as: "bucket" }] } }
    const lines = {
        datasourceId,
        table: "lines",
        id: "items",
        fields: ["order_id", "zone", "label"],
        operation: { id: "data.query", version: 2 } as const,
        sql: "SELECT order_id, zone, label FROM lines",
    }
    const chart = {
        id: "zones", type: "chart", title: "区域", chartType: "bar", queryId: groups.id,
        xField: "zone", yField: "total",
    }
    const period = { ...chart, id: "calendar", title: "日期", xField: "bucket", queryId: dates.id }
    const pageFilters = [{ id: "zone", field: "zone", label: "区域", operator: "eq", valueType: "text" }]
    const zoneRows = { ...rows, id: "zoneRows" }
    const dateRows = { ...rows, id: "dateRows" }
    const table = { id: "list", type: "table", title: "订单", queryId: rows.id, columns: [{ field: "hidden", hidden: true }] }
    const document = workspaceDocumentSchema.parse({
        version: 3, title: "私有明细与显示脚本", queries: [groups, dates, rows, totals, lines, zoneRows, dateRows],
        components: [
            chart, period, { ...period, id: "trend", title: "趋势" }, { ...table, pageFilters },
            { ...table, id: "zoneList", queryId: zoneRows.id,
                subview: { ownerId: chart.id, event: "point", title: "区域明细", mode: "drawer" } },
            { ...table, id: "dateList", queryId: dateRows.id,
                subview: { ownerId: period.id, event: "point", title: "每日明细", mode: "drawer" } },
            { id: "amount", title: "合计", type: "metric", queryId: totals.id, field: "bucket", pageFilters },
            { id: "details", title: "详情", type: "detail", queryId: rows.id, rowFrom: { componentId: table.id, keyField } },
            { id: "lines", title: "明细", type: "table", queryId: lines.id,
                rowsFrom: { componentId: table.id, relationId, keyField, keyType, childField, mappingFingerprint } },
            { ...table, id: "editor", form: { keyField, operations: ["update"], updateEntry: "toolbar", fields: [{ field: "label", label: "标签" }] } },
            { ...table, id: "independent" },
        ],
    })
    const post = (path: string, payload: object) => app.inject({ method: "POST", url: path, headers, payload })
    const saved = await post(root, document)
    assert.equal(saved.statusCode, 201, saved.body)
    const { id, revision } = saved.json<{ id: string; revision: number }>()
    const workspace = root + "/" + id
    const read = async (componentId: string, params: object, version = revision, preview = false) => {
        const response = await post(preview ? root + "/preview" : workspace + "/query", {
            componentId, params, ...(preview ? { document } : { revision: version }),
        })
        assert.equal(response.statusCode, 200, response.body)
        return workspaceQueryResultSchema.parse(response.json())
    }
    const token = async (componentId: string, params: object, version = revision, preview = false) => {
        const result = await read(componentId, params, version, preview)
        assert.ok(result.transformRead, "Missing transformRead for " + componentId)
        return result.transformRead
    }
    const access = (operation: string, payload: object) => post(root + "/transforms/" + operation, payload)
    const trial = (componentId: string, read: string, spec: TransformSpec) =>
        access("trial", propose.withProposal({ componentId, read, spec, source, confirmed: true }))
    const put = (payload: object) => app.inject({ method: "PUT", url: workspace, headers, payload })
    return { document, read, token, trial, access, put, restrict, configure, revision, workspaceId: id,
        query: (payload: object) => post(workspace + "/query",payload),
    }
}

async function savedSource(t: TestContext) {
    const { document, token, trial, access, put, configure, revision, workspaceId } = await setup(t)
    const componentId = "list"
    const input = spec("label")
    const result = await trial(componentId, await token(componentId, east), input)
    assert.equal(result.statusCode, 200, result.body)
    const { trial: ticket, digest } = transformTrialResponseSchema.parse(result.json())
    const change = { action: "apply", componentId, spec: input, priorDigest: null, confirmed: true, source, trial: ticket }
    const saved = await put({ revision, document, transformChanges: [change] })
    assert.equal(saved.statusCode, 200, saved.body)
    const current = saved.json<{ revision: number }>().revision
    const key = { componentId, target: input.target, digest }
    const load = () => access("source", { ...key, workspaceId, revision: current })
    const read = () => token(componentId, east, current)
    const run = (read: string) => access("run", { ...key, read, confirmed: true })
    assert.deepEqual((await load()).json(), { source })
    return { load, read, run, configure }
}

test("a saved script remains readable when the administrator disables AI value access", async t => {
    const { load, configure, read, run } = await savedSource(t)
    const old = await read()
    await configure({ access: { version: 3, tables: [{ name: "orders", columns: ["id","zone","placed","label","amount","notes","hidden"].map(name => ({ ...readableField(name), permissionOrigin: "user" })) }, { name: "lines", columns: ["order_id","zone","label"].map(readableField) }] } })
    assert.equal((await run(old)).statusCode, 409)
    const fresh = await run(await read())
    assert.equal(fresh.statusCode, 200, fresh.body)
    assert.equal(transformRunResponseSchema.parse(fresh.json()).source, source)
    const loaded = await load()
    assert.equal(loaded.statusCode, 200, loaded.body)
    assert.deepEqual(loaded.json(), { source })
})

test("revoking an input refuses a previously authorized script", async t => {
    const { load, read, run, configure } = await savedSource(t)
    const old = await read()
    await configure({ access: { version: 3, tables: [] } })
    for (const response of [await load(), await run(old)]) {
        assert.ok([400, 403, 409].includes(response.statusCode))
        assert.doesNotMatch(response.body, /opaque bytes|private note|suppressed/)
    }
})

test("script tickets bind to eligible, non-empty results on source charts but not private views", async t => {
    const { read, token, trial, revision } = await setup(t)
    for (const preview of [true, false]) {
        for (const id of ["trend", "zones", "calendar"]) await token(id, {}, revision, preview)
        for (const [id, params] of [
            ["zoneList", { link }],
            ["dateList", { link: { componentId: "calendar", value: "2026-05-01", chart: { unit: "day" } } }],
        ] as const) {
            const result = await read(id, params, revision, preview)
            assert.ok(result.rows.length)
            assert.equal(result.transformRead, undefined)
        }
        for (const [id, params] of [
            ["list", { controls: { zone: "nowhere" } }], ["details", { rowKey: 99 }],
            ["lines", { parent: { ...parent, key: 2 } }],
        ] as const) {
            const result = await read(id, params, revision, preview)
            assert.deepEqual(result.rows, [])
            assert.equal(result.transformRead, undefined)
        }
        const grant = await token("list", east, revision, preview)
        assert.equal((await trial("details", grant, spec("label"))).statusCode, 409)
        for (const [scope, expected] of [
            ["value", ["label"]], ["row", ["label", "id", "zone", "placed", "amount"]],
            ["page", ["label", "id", "zone", "placed", "amount"]],
        ] as const) {
            const result = await trial("list", grant, spec("label", scope))
            assert.equal(result.statusCode, 200, result.body)
            assert.deepEqual(transformTrialResponseSchema.parse(result.json()).fields, expected)
            assert.doesNotMatch(result.body, /private note|suppressed|opaque bytes/)
        }
    }
})

test("independent display scripts may format keys and page filter fields while preserving field and private view restrictions", async t => {
    const { document, token, trial } = await setup(t)
    for (const [id, params, displayFields, allowed, expected] of [
        ["list", {}, ["id", "zone", "placed"], spec("label"), ["label", "id", "zone", "placed", "amount"]],
        ["details", { rowKey: 1 }, ["id", "zone", "placed"], spec("label"), ["label", "id", "zone", "placed", "amount", "hidden"]],
        ["lines", { parent }, ["order_id"], spec("zone", "page"), ["zone", "order_id", "label"]],
        ["editor", {}, ["id", "zone"], spec("amount", "value"), ["amount"]],
        ["independent", {}, [], spec("id", "value"), ["id"]],
        ["amount", east, [], spec("bucket", "value", "number"), ["bucket"]],
        ["zones", {}, [], spec("total", "value", "number"), ["total"]],
    ] as const) {
        const grant = await token(id, params)
        for (const field of displayFields) {
            const result = await trial(id, grant, spec(field))
            assert.equal(result.statusCode, 200, id + "." + field + " " + result.body)
        }
        const accepted = await trial(id, grant, allowed)
        assert.equal(accepted.statusCode, 200, accepted.body)
        assert.deepEqual(transformTrialResponseSchema.parse(accepted.json()).fields, expected)
    }
    for (const [id, input] of [
        ["list", spec("hidden")], ["zoneList", spec("label")], ["zones", spec("other", "value", "number")],
    ] as const) {
        const binding = { ...input, id: randomUUID(), digest: "a".repeat(43), bindingFingerprint: "b".repeat(43) }
        const components = document.components.map(c => c.id === id ? { ...c, transforms: [binding] } : c)
        assert.equal(workspaceDocumentSchema.safeParse({ ...document, components }).success, false, id + "." + input.target)
    }
    const grant = await token("list", east)
    for (const field of ["notes", "hidden"]) assert.equal((await trial("list", grant, spec(field))).json().code, "workspace_transform_binding")
})

test("confirmed bindings survive switching page filters and selected rows, with fresh per-read fields and revocable leases for each component", async t => {
    const { document, token, trial, access, read, put, revision, restrict, query } = await setup(t)
    let current = document
    let version = revision
    const west = { controls: { zone: "West" } }
    for (const [componentId, before, after, input, expected] of [
        ["list", east, west, spec("label", "page"), ["label", "id", "zone", "placed", "amount"]],
        ["details", { rowKey: 1 }, { rowKey: 2 }, spec("amount"), ["amount", "id", "zone", "placed", "label", "hidden"]],
        ["lines", { parent }, { parent: { key: 2, ...west } }, spec("zone"), ["zone", "order_id", "label"]],
        ["amount", east, west, spec("bucket", "value", "number"), ["bucket"]],
    ] as const) {
        const initial = await token(componentId, before, version)
        const grant = await trial(componentId, initial, input)
        assert.equal(grant.statusCode, 200, grant.body)
        const { trial: ticket, digest } = transformTrialResponseSchema.parse(grant.json())
        const change = { action: "apply", componentId, spec: input, priorDigest: null, confirmed: true, source, trial: ticket }
        const saved = await put({ revision: version, document: current, transformChanges: [change] })
        assert.equal(saved.statusCode, 200, saved.body)
        assert.doesNotMatch(saved.body, /opaque bytes|private note/)
        current = workspaceDocumentSchema.parse(saved.json().document)
        version++
        const key = { componentId, target: input.target, digest }
        assert.equal((await access("run", { ...key, read: initial, confirmed: true })).statusCode, 409)
        const result = await read(componentId, after, version)
        assert.ok(result.transformRead)
        assert.doesNotMatch(JSON.stringify(result.rows), /first|item one/)
        const run = await access("run", { ...key, read: result.transformRead })
        assert.equal(run.statusCode, 200, run.body)
        const permission = transformRunResponseSchema.parse(run.json())
        assert.equal(permission.source, source)
        assert.deepEqual(permission.fields, expected)
    }
    const previous = await token("list", east, version)
    const item = current.components.find(c => c.id === "list")
    assert.ok(item?.type === "table" && item.transforms?.[0])
    const key = { componentId: item.id, digest: item.transforms[0].digest, target: "label" }
    const grant = await access("run", { ...key, read: previous })
    const { lease } = transformRunResponseSchema.parse(grant.json())
    await restrict("notes", "amount")
    assert.equal((await access("renew", { leases: [lease] })).statusCode, 409)
    assert.equal((await access("run", { ...key, read: previous, confirmed: true })).statusCode, 409)
    const blocked = await query({ componentId:"list", params:east, revision:version })
    assert.equal(blocked.statusCode,403)
    assert.doesNotMatch(blocked.body,/first|second|transformRead|opaque bytes/)
    await restrict("notes")
    const fresh = await access("run",{ ...key, read:await token("list",east,version), confirmed:true })
    assert.equal(fresh.statusCode,200,fresh.body)
    assert.deepEqual(transformRunResponseSchema.parse(fresh.json()).fields,["label","id","zone","placed","amount"])
})
