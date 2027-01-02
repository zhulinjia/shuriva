import { scriptProposals } from "../fixtures/script-proposals.js"
import { enableTransformProposals } from "../fixtures/transform-ai.js"
import { TRANSFORM_HEADER, TRANSFORM_PROTOCOL } from "../../shared/schemas/browser-transform.js"
import { queryOperation } from "../../shared/schemas/workspace-query.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { apiFixture, operation } from "../fixtures/api-origin.js"
import { documentFor } from "./fixture.js"

test("an unavailable HTTP source does not interrupt sibling database components or switch their engine", async t => {
    const { save, app, headers, createSource, createSqliteFile, calls } = await apiFixture(t, () => undefined)
    const { id, revisions } = await save()
    const db = await createSource(headers.cookie, "本地来源", createSqliteFile("local", ["local-only"]))
    const base = documentFor(db)
    const payload = { ...base, version: 3,
        queries: [...base.queries, { id: "api", datasourceId: id, operation: queryOperation, api: { revision: revisions.directory }, table: "directory", sql: "SELECT name FROM directory", fields: ["name"] }],
        components: [...base.components, { id: "remote", type: "table", title: "远端", queryId: "api" }],
    }
    const post = (route: string, payload: object) => app.inject({ method: "POST", url: "/api/workspaces" + route, headers, payload })
    const saved = await post("", payload)
    assert.equal(saved.statusCode, 201, saved.body)
    const { id: workspace, revision } = saved.json()
    const scope = { kind: "saved", id: workspace, revision }
    for (const componentId of ["table", "remote"]) {
        const denied = await post("/api/read", { scope, componentId, params: { inputs: {} }, automatic: false })
        assert.ok(denied.statusCode >= 400)
        assert.doesNotMatch(denied.body, /local-only/)
    }
    const result = await post("/" + workspace + "/query", { componentId: "table", revision })
    assert.equal(result.statusCode, 200, result.body)
    assert.match(result.body, /local-only/)
    assert.deepEqual(calls, ["/list"])
})

test("REST snapshots share authorized batches inside each draft, saved or historic scope only", async t => {
    const propose = scriptProposals(t)
    const prior = process.env.SHURIVA_BROWSER_TRANSFORMS
    process.env.SHURIVA_BROWSER_TRANSFORMS = "1"
    t.after(() => {
        if (prior === undefined) delete process.env.SHURIVA_BROWSER_TRANSFORMS
        else process.env.SHURIVA_BROWSER_TRANSFORMS = prior
    })
    const { source, save, headers, app, calls } = await apiFixture(t, () => ({
        items: [{ profile: { name: "checked" }, quantity: 2, extra: "not projected" }],
    }))
    source.operations[0]!.fields.push({ key: "quantity", path: ["quantity"], type: "integer" },
        { key: "extra", path: ["extra"], type: "string", ai: false })
    const { id, revisions, url } = await save()
    const query = { id: "q", datasourceId: id, operation: queryOperation, table: "directory", sql: "SELECT name, quantity FROM directory", fields: ["name", "quantity"], api: { revision: revisions.directory } }
    const doc = { version: 3, title: "业务数据", queries: [query], components: [
        { type: "table", title: "目录", queryId: "q", id: "list" },
        { type: "metric", title: "数量", field: "quantity", queryId: "q", id: "card" },
        { type: "detail", title: "详情", queryId: "q", id: "detail" },
        { type: "chart", chartType: "bar", title: "数量图", xField: "name", yField: "quantity", queryId: "q", id: "chart" },
    ] }
    const post = (url: string, payload: object) => app.inject({ url: "/api/workspaces" + url, method: "POST",
        headers: { ...headers, [TRANSFORM_HEADER]: TRANSFORM_PROTOCOL }, payload })
    const read = (scope: object, componentId = "list", automatic = false, inputs = {}) =>
        post("/api/read", { scope, componentId, automatic, params: { inputs } })
    const draft = { kind: "draft", document: doc }
    const sqlActions = [{ id: randomUUID(), title: "删除", datasourceId: id, sql: "DELETE FROM directory WHERE id = 3" }]
    assert.equal((await post("", { ...doc, sqlActions })).statusCode, 400)
    const saved = await post("", doc)
    assert.equal(saved.statusCode, 201, saved.body)
    const w = saved.json<{ id: string; revision: number }>()
    const existing = { kind: "saved", id: w.id, revision: w.revision }
    const forged = { ...doc, queries: [{ ...query, fields: [...query.fields, "extra"] }] }
    assert.equal((await post("", forged)).statusCode, 400)
    assert.ok((await read({ kind: "draft", document: forged })).statusCode >= 400)
    assert.ok((await read({ ...existing, revision: w.revision + 1 })).statusCode >= 400)
    assert.ok((await read(existing, "list", true)).statusCode >= 400)
    assert.ok((await read(existing, "list", false, { other: 5 })).statusCode >= 400)
    assert.ok((await post("/" + w.id + "/query", { revision: w.revision, componentId: "list" })).statusCode >= 400)
    const details = await post("/query-details", { ...existing, mode: "rows", componentId: "list",
        params: { table: { search: { fields: ["name"], value: "private-input" } } } })
    assert.equal(details.statusCode, 200, details.body)
    assert.equal(details.json().engine, "rest")
    assert.match(details.json().sql, /directory/)
    assert.match(details.json().sql, /\?/)
    assert.doesNotMatch(details.json().sql, /ORDER BY/i)
    const sorted = await post("/query-details", { ...existing, mode: "page", componentId: "list",
        params: { orderBy: { field: "quantity", direction: "desc" } } })
    assert.equal(sorted.statusCode, 200, sorted.body)
    assert.match(sorted.json().sql, /ORDER BY "quantity" DESC LIMIT/)
    assert.doesNotMatch(details.body, /private-input|\/list|__pos|api-cache|127\.0\.0\.1|extra"|snapshotId/)
    assert.ok((await post("/query-details", { ...existing, mode: "rows", componentId: "list",
        params: { table: { search: { fields: ["extra"], value: "x" } } } })).statusCode >= 400)
    assert.deepEqual(calls, [])
    for (const scope of [draft, existing]) {
        for (const { id } of doc.components) {
            const response = await read(scope, id)
            assert.equal(response.statusCode, 200, response.body)
            assert.deepEqual(response.json().rows, [{ name: "checked", quantity: 2 }])
            assert.doesNotMatch(response.body, /not projected/)
            if (scope === draft && id === "list") {
                const presentation = { ...doc, title: "改名", components: [...doc.components].reverse().map(c => ({ ...c, title: c.title + "新版" })) }
                const reused = await read({ ...draft, document: presentation })
                assert.equal(reused.json().snapshotId, response.json().snapshotId)
            }
            if (scope === existing && id === "list") {
                const candidate = { componentId: id, spec: { version: 1, kind: "browser-js", target: "name", output: "text", scope: "value" },
                    source: "v => v.toUpperCase()" } as const
                const proposalRef = propose(candidate, saved.json().document, w)
                const before: number = calls.length
                const snapshot = { scope, componentId: id, params: { inputs: {} }, automatic: false, snapshotId: response.json().snapshotId }
                const renewed = await post("/api/read", snapshot)
                assert.equal(renewed.statusCode, 200, renewed.body)
                assert.notEqual(renewed.json().transformRead, response.json().transformRead)
                assert.ok((await post("/api/read", { ...snapshot, refresh: true })).statusCode >= 400)
                const trial = await post("/transforms/trial", { ...candidate, proposalRef, confirmed: true, read: renewed.json().transformRead })
                assert.equal(trial.statusCode, 200, trial.body)
                assert.deepEqual(trial.json().fields, ["name"])
                assert.equal(calls.length, before)
            }
        }
    }
    const updated = await app.inject({ method: "PUT", url: "/api/workspaces/" + w.id, headers,
        payload: { revision: w.revision, document: { ...doc, title: "新名称" } } })
    assert.equal(updated.statusCode, 200, updated.body)
    const current = { ...existing, revision: updated.json().revision }
    const history = { ...current, kind: "version", targetRevision: w.revision }
    const reread = await read(history)
    assert.equal(reread.statusCode, 200, reread.body)
    assert.equal(calls.length, 3)
    source.operations[0]!.enabled = false
    const changed = await app.inject({ method: "PUT", url, headers, payload: { source, revision: 1 } })
    assert.ok(changed.statusCode < 300, changed.body)
    for (const scope of [draft, current, history]) assert.ok((await read(scope)).statusCode >= 400)
    assert.equal(calls.length, 3)
})

test("GraphQL projection routes through server-owned selections and reports incomplete data", async t => {
    enableTransformProposals(t)
    let document = ""
    const { source, save, headers, app, calls } = await apiFixture(t, (_url, text) => {
        document = JSON.parse(text).query
        return { data: { item: { name: null, code: 7 } }, errors: [{ path: ["item","name"], message: "upstream-secret" }] }
    })
    const op = operation({ root: "item", method: "POST", path: "", result: [], automatic: true,
        fields: [{ key: "name", type: "string", nullable: true, path: ["name"] }, { key: "code", type: "integer", path: ["code"] }] })
    const { id, revisions } = await save({ ...source, engine: "graphql", operations: [op],
        schema: "type Item { name: String code: Int } type Query { item: Item }" })
    const payload = { title: "明细", version: 3, components: [{ id: "view", type: "table", title: "目录", queryId: "q" }],
        queries: [{ id: "q", datasourceId: id, operation: queryOperation, table: op.id, sql: "SELECT name FROM " + op.id, fields: ["name"], api: { revision: revisions[op.id] } }] }
    const created = await app.inject({ method: "POST", headers, url: "/api/workspaces", payload })
    assert.equal(created.statusCode, 201, created.body)
    const { id: workspace, revision } = created.json()
    const resp = await app.inject({ method: "POST", headers, url: "/api/workspaces/api/read", payload: {
        scope: { kind: "saved", id: workspace, revision }, componentId: "view", automatic: true, params: { inputs: {} },
    } })
    assert.equal(resp.statusCode, 200, resp.body)
    assert.equal(resp.json().partial, true)
    const renewed = await app.inject({ method: "POST", headers: { ...headers, [TRANSFORM_HEADER]: TRANSFORM_PROTOCOL },
        url: "/api/workspaces/api/read", payload: {
            scope: { kind: "saved", id: workspace, revision }, componentId: "view", automatic: false, params: { inputs: {} },
            snapshotId: resp.json().snapshotId,
        } })
    assert.equal(renewed.statusCode, 200, renewed.body)
    assert.equal(renewed.json().partial, true)
    assert.ok(renewed.json().transformRead)
    assert.equal(calls.length, 1)
    assert.match(document, /name/)
    assert.doesNotMatch(document + resp.body, /code|upstream-secret/)
})
