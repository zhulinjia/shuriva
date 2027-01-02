import { readableField } from "../fixtures/native-query.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { checkDraft } from "../../server/ai/draft-validation.js"
import { redactFilters, restoreFilters } from "../../server/ai/workspace-filter-values.js"
import { versionLayout, versionParams } from "../../server/workspaces/version-preview.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { transition, type TableStates, type WorkspaceState } from "../../src/app/community/workspaces/runtime/workspace-events.js"
import { createFixture, WRITE_HEADERS } from "./fixture.js"

const page = { id: "region", label: "地区", operator: "eq", valueType: "text", field: "name" }
const filter = { ...page, defaultValue: "private-default" }
const table = { id: "list", type: "table", title: "列表", queryId: "q" }
const data = (datasourceId: string) => ({
    id: "q",
    datasourceId,
    table: "records",
    fields: ["id", "name"],
    operation: { id: "data.query", version: 2 } as const,
    sql: "SELECT id, name FROM records",
    identity: "id",
})

test("page filters reject unknown controls and enforce current filter rights on reads, totals and previews", async t => {
    const { login, createSqliteFile, createSource, app } = await createFixture(t)
    const cookie = await login()
    const id = await createSource(cookie, "地区", createSqliteFile("enabled", ["east", "west"]))
    const headers = { ...WRITE_HEADERS, cookie }
    const document = workspaceDocumentSchema.parse({
        version: 3, title: "地区", queries: [data(id)],
        components: [{ ...table, pageFilters: [page] }, { ...table, id: "other" }],
    })
    const saved = await app.inject({ method: "POST", headers, url: "/api/workspaces", payload: document })
    assert.equal(saved.statusCode, 201, saved.body)
    const workspace = saved.json<{ id: string; revision: number }>()
    const read = (componentId: string, controls: Record<string, string>, mode: "read" | "total" | "preview" = "read") =>
        app.inject({
            method: "POST",
            headers: { ...headers, "x-shuriva-page-info": mode === "total" ? "total" : "1" },
            url: mode === "preview" ? "/api/workspaces/preview" : "/api/workspaces/" + workspace.id + "/query",
            payload: { ...(mode === "preview" ? { document } : { revision: workspace.revision }), componentId, params: { controls } },
        })
    const controls = { region: "east" }
    assert.deepEqual((await read("list", controls)).json(), { rows: [{ id: 1, name: "east" }], hasMore: false })
    assert.deepEqual((await read("list", controls, "total")).json(), { total: 1 })
    assert.equal((await read("list", { unknown: "east" })).statusCode, 400)
    assert.equal((await read("other", controls)).statusCode, 400)
    const url = "/api/datasources/" + id
    const { preferences } = (await app.inject({ method: "GET", url: url + "/schema", headers })).json()
    const denied = await app.inject({
        method: "PUT", url: url + "/metadata", headers,
        payload: { ...preferences, access: { version: 3, tables: [{ name: "records", columns: [readableField("id")] }] } },
    })
    assert.equal(denied.statusCode, 200, denied.body)
    for (const mode of ["read", "total", "preview"] as const) {
        const result = await read("list", controls, mode)
        assert.ok([400,403].includes(result.statusCode), result.body)
        assert.doesNotMatch(result.body, /east|west/)
    }
    assert.ok([400,403].includes((await read("other", {})).statusCode))
})

test("shared page defaults survive unrelated AI edits without exposing values or allowing field rebinding", () => {
    const id = randomUUID()
    const document = workspaceDocumentSchema.parse({
        version: 3, title: "地区", queries: [{ ...data(id), inputs: ["status"] }],
        components: [{ ...table, pageFilters: [filter] }, { ...table, id: "other", pageFilters: [{ ...filter, field: "status" }] }],
    })
    const redacted = redactFilters(document)
    assert.doesNotMatch(JSON.stringify(redacted.current), /private-default/)
    assert.doesNotMatch(JSON.stringify(versionLayout(document).document), /private-default/)
    const sources = new Map([[id, { engine: "sqlite" as const, primaryKeyTables: [],
        tables: [{ name: "records", columns: [{ name: "name", type: "TEXT" }, { name: "status", type: "TEXT" }, { name: "id", type: "INTEGER", primaryKeyPosition: 1 }] }],
    }]])
    const request = {}
    const changed = checkDraft({ ...redacted.current, title: "区域" }, redacted, sources, request)
    assert.ok("document" in changed, JSON.stringify(changed))
    assert.deepEqual(changed.document, { ...document, title: "区域" })
    const fresh = checkDraft(document, redactFilters(undefined), sources, request)
    assert.ok("document" in fresh)
    assert.deepEqual(fresh.document, document)
    const replaced = checkDraft(document, redacted, sources, request)
    assert.ok("issues" in replaced && replaced.issues[0]?.filterApproval)
    assert.doesNotMatch(JSON.stringify(replaced.issues), /private-default/)
    const moved = structuredClone(redacted.current)!
    assert.equal(moved.version, 3)
    const first = moved.components[0]!
    assert.equal(first.type, "table")
    first.pageFilters![0]!.field = "status"
    assert.throws(() => restoreFilters(moved, redacted.values))
})

test("historical custom chart ranges still apply the protected shared default on the server", () => {
    const time = { range: { type: "fixed", from: "2026-01-01", to: "2026-01-31" } }
    const document = workspaceDocumentSchema.parse({
        version: 3, title: "地区",
        queries: [{ ...data(randomUUID()), fields: ["day", "total"], identity: undefined, inputs: ["name"], sql: "SELECT DATE(created) AS day, COUNT(DISTINCT id) AS total FROM records GROUP BY DATE(created)",
            timeAxis: { field: "created", as: "day", unit: "day" }, annotations: { dimensions: ["day"], measures: [{ field: "id", fn: "countDistinct", as: "total" }] } }],
        components: [{ id: "line", type: "chart", title: "趋势", chartType: "line", queryId: "q",
            xField: "day", yField: "total", time, pageFilters: [filter] }],
    })
    const layout = versionLayout(document)
    assert.doesNotMatch(JSON.stringify(layout.document), /private-default|2026-01-/)
    const defaults = versionParams(document, "line")
    assert.deepEqual(defaults.chart?.range, time.range)
    assert.deepEqual(defaults.controls, { region: filter.defaultValue })
    assert.deepEqual(versionParams(document, "line", { controls: { region: "west" } }).controls, { region: "west" })
})

test("only page filter recipients and their descendants lose selection and paging", () => {
    const chart = { id: "distribution", type: "chart", chartType: "bar", title: "分布", queryId: "q",
        xField: "name", yField: "id", pageFilters: [page] }
    const document = workspaceDocumentSchema.parse({
        version: 3, title: "范围", queries: [data(randomUUID())],
        components: [chart, { ...table, pageFilters: [page] }, { ...table, id: "target" }, { ...table, id: "other" }],
    })
    const tables: TableStates<string> = new Map(["list", "target", "child", "other"].map(key =>
        [key, { key, offset: 20, selection: { scope: key, params: { key: 1 } } }]))
    const state: WorkspaceState<string> = {
        tables,
    }
    const bindings = { tables, linkedTables: new Map([["list", { children: ["child"] }]]) }
    const next = transition(document, bindings, state, { type: "filters", keys: new Map([["region", "new"]]), previous: { region: "east" }, values: { region: "west" } })
    assert.equal(next.tables.get("target"), tables.get("target"))
    for (const key of ["list", "child"]) {
        assert.equal(next.tables.get(key)?.offset, 0)
        assert.equal(next.tables.get(key)?.selection, undefined)
        assert.equal(state.tables.get(key)?.offset, 20)
    }
    assert.equal(next.tables.get("other"), tables.get("other"))
})
