import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { asSchema } from "ai"
import { BindingEvidence } from "../../server/ai/binding-evidence.js"
import { prepareSources } from "../../server/ai/generation-sources.js"
import type { Proposal } from "../../server/ai/schemas/workspace-tool-input.js"
import { WorkspaceTools } from "../../server/ai/workspace-tools.js"
import { importGraphql } from "../../server/datasources/api/graphql.js"
import { createDatasourceModule } from "../../server/datasources/module.js"
import { WorkspaceStore } from "../../server/workspaces/store.js"
import { apiFixture, operation } from "../fixtures/api-origin.js"

const privateData = /private|unlistedField|unlisted|127\.0\.0\.1|credential|revision|[0-9a-f]{64}|controlOperators|graphqlField/i

async function setup(t: TestContext) {
    const { calls, storage, source, save } = await apiFixture(t, () => ({ items: [{ name: "private-row" }] }))
    const { sources } = createDatasourceModule(storage, new WorkspaceStore(storage))
    t.after(() => sources.close())
    const { id } = await save({ ...source, operations: [
        operation({
            description: "会员联系册", path: "/private-path",
            constants: { privateCommand: "private-value" },
            fields: [
                { key: "name", type: "string", path: ["privateName"], label: "联系人姓名" },
                { key: "unlistedField", type: "string", path: ["unlistedField"], ai: false },
                { key: "privateField", type: "string", path: ["secret"], ai: false, label: "不对外字段" },
            ],
            inputs: [{ key: "privateCommand", type: "string" },
                { key: "term", label: "搜索关键字", type: "string", choices: ["private-choice"], required: true },
                { key: "size", type: "integer" }, { key: "offset", type: "integer" },
                { key: "by", type: "string" }, { key: "direction", type: "string" }],
            page: { size: "size", position: "offset", kind: "offset", total: ["privateTotal"] },
            order: { field: "by", direction: "direction", allowed: ["name", "privateField"] },
            identity: "privateField",
        }),
        operation({ id: "unlisted", ai: false }),
        operation({ id: "privatePaused", enabled: false }),
        operation({ id: "privateWrite", method: "POST", kind: "write" }),
    ] })
    const { schema, operations } = importGraphql(`
        type Query { graphqlField: [Item!]! }
        type Item { name: String, privateName: String }
    `)
    const op = operations[0]!
    const graph = await save({ ...source, engine: "graphql", schema, endpoint: "https://private.example.invalid/graphql",
        auth: { kind: "bearer", secret: "private-credential" },
        operations: [{ ...op, id: "members", name: "会员", enabled: true, ai: true,
            fields: op.fields.map(f => ({ ...f, ai: f.key === "name" })) }] })
    const signal = new AbortController().signal
    const scope = await prepareSources(sources, new Set([id, graph.id]), signal)
    const proposals: Proposal[] = []
    function tools() {
        const evidence = new BindingEvidence()
        return new WorkspaceTools({
            signal, sources: scope.toolSources(), getDataset: scope.getDataset.bind(scope),
            recordPage: evidence.recordPage.bind(evidence), observedColumns: evidence.observedColumns.bind(evidence),
            propose(proposal) { proposals.push(proposal); return [] },
        })
    }
    return { calls, proposals, tools, rest: { sourceId: id, tableName: "directory" },
        graph: { sourceId: graph.id, tableName: "members" } }
}

test("API discovery returns only authorized operation names, labels and public input capabilities", async t => {
    const { calls, tools, rest, graph } = await setup(t)
    const session = tools()
    const list = session.run("list_datasets", {})
    assert.ok(list.ok)
    assert.match(JSON.stringify(list.data), /"kind":"rest".*"kind":"graphql"/)
    const match = session.run("list_datasets", { search: "联系人姓名" })
    assert.ok(match.ok)
    assert.match(JSON.stringify(match.data), /directory/)
    const results = [list, match, session.run("describe_dataset", graph)]
    const detail = session.run("describe_dataset", rest)
    assert.ok(detail.ok)
    const json = JSON.stringify(detail.data)
    for (const label of ["会员联系册", "联系人姓名", "搜索关键字"]) assert.ok(json.includes(label))
    assert.match(json, /"pagination":"offset"/)
    assert.match(json, /"sort":\["name"\]/)
    assert.match(json, /"required":true/)
    results.push(detail, session.run("list_workspace_capabilities", { category: "query" }))
    for (const tableName of ["unlisted", "privateWrite", "privatePaused"]) {
        const denied = session.run("describe_dataset", { ...rest, tableName })
        assert.equal(denied.ok, false)
        results.push(denied)
    }
    assert.doesNotMatch(JSON.stringify(results), privateData)
    assert.doesNotMatch(JSON.stringify(results), /不对外字段|grouped_aggregates|fixed_filters/)
    assert.deepEqual(calls, [])
})

test("API field inspection exposes approved declarations only and never requests response data", async t => {
    const { calls, tools, rest, graph } = await setup(t)
    for (const target of [rest, graph]) {
        const session = tools()
        const detail = session.run("describe_dataset", { ...target, field: "name" })
        assert.ok(detail.ok)
        const json = JSON.stringify(detail.data)
        assert.match(json, /"inspection":\{"mode":"schema","valuesReturned":false,"blockedReason":"接口仅授权结构发现/)
        assert.match(json, /"name":"name","type":"TEXT"/)
        assert.match(json, /"nullable":(false|true)/)
        assert.doesNotMatch(json, /targetRef|sampleRef|allowExtended/)
        assert.doesNotMatch(json, privateData)
        const hidden = session.run("describe_dataset", { ...target, field: "unlistedField" })
        assert.ok(hidden.ok)
        assert.match(JSON.stringify(hidden.data), /"columns":\[\]/)
        assert.doesNotMatch(JSON.stringify(hidden.data), privateData)
    }
    assert.deepEqual(calls, [])
})

test("interface row proposals carry no credentials or revision, and reject SQL-only semantics", async t => {
    const { calls, proposals, tools, rest, graph } = await setup(t)
    for (const target of [rest, graph]) {
        const session = tools()
        const rows = { ...target, mode: "rows", fields: ["name"] }
        assert.equal(session.run("query_dataset", rows).ok, false)
        assert.ok(session.run("describe_dataset", target).ok)
        const proposal = session.forStep().propose_workspace!
        assert.doesNotMatch(JSON.stringify(asSchema(proposal.inputSchema).jsonSchema), /"api":|"revision":/)
        assert.ok(session.run("query_dataset", rows).ok)
        for (const change of [
            { fields: ["privateField"] }, { distinct: true }, { includeCount: true },
            { filters: [{ field: "name", operator: "eq", value: "secret" }] },
            { orderBy: { field: "name", direction: "asc" } },
        ]) {
            assert.equal(session.run("query_dataset", { ...rows, ...change }).ok, false)
        }
        const bad = tools()
        assert.ok(bad.run("describe_dataset", target).ok)
        for (const change of [{ mode: "count", fields: undefined }, { controls: [{ field: "name", operator: "eq" }] },
            { api: { revision: "a".repeat(64) } }]) {
            assert.equal(bad.run("query_dataset", { ...rows, ...change }).ok, false)
        }
    }
    assert.equal(proposals.length, 2)
    assert.doesNotMatch(JSON.stringify(proposals), privateData)
    assert.deepEqual(calls, [])
})
