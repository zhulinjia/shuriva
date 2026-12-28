import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { ReadActionCatalog } from "../../server/actions/read-catalog.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { getQueryRelations } from "../../server/datasources/query.js"
import { resolveRowsRelation } from "../../server/datasources/related-rows.js"
import { validateWorkspaceForSave } from "../../server/workspaces/runtime.js"
import { getFixedRowFilters, getWorkspaceComponentBinding } from "../../server/workspaces/runtime-validation.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { fixturePrepareRead, fixtureAccess, assertClarification, assistantInput, toolCall, turnOptions } from "../fixtures/assistant-input.js"

const datasourceId = randomUUID()
const relationId = randomUUID()
const primary = { name: "id", type: "INTEGER", primaryKeyPosition: 1, nullable: false }
const cost = { name: "unitCost", type: "INTEGER" }
const tables = [
    { name: "orders", kind: "table" as const, columns: [primary, { name: "status", type: "TEXT" }, cost] },
    { name: "lines", kind: "table" as const, columns: [primary, { name: "orderId", type: "INTEGER" }, cost] },
]
const preferences = emptyDatasourcePreferences()
preferences.access=fixtureAccess(Object.fromEntries(tables.map(t=>[t.name,t.columns.map(c=>c.name)])))
preferences.relations = [{
    id: relationId, fromTable: "lines", toTable: "orders", mappings: [{ from: "orderId", to: "id" }], description: "",
}]
const sources = {
    getPublic: () => ({ id: datasourceId, name: "订单库", engine: "sqlite" as const }),
    prepareRead:fixturePrepareRead,
    describe: async () => ({ tables, warnings: [], preferences }),
    async execute(): Promise<never> { throw Error("editing a projection must not read records") },
    isScopeCurrent: () => true,
}
const query = {
    id: "orders", identity:"id",
    datasourceId,
    table: "orders",
    fields: ["id", "status", "unitCost"],
    filters: [],
    limit: 25,
    operation: { id: "data.query", version: 2 } as const,
    sql: "SELECT id, status, unitCost FROM orders WHERE status <> :p0 ORDER BY id DESC",
    parameters: {"p0":"private-fixed"},
}
const control = { label: "状态", field: "status", operator: "eq", valueType: "text" }
const pageFilters = [{ ...control, id: "page", defaultValue: "private-page" }]
const list = {
    id: "list", type: "table", title: "订单", queryId: query.id, pageFilters,
    controls: [{ ...control, id: "state", defaultValue: "private-control" }],
}
const count = {
    id: "count", type: "count", title: "订单数", queryId: query.id, pageFilters,
    filters: [{ field: "status", operator: "ne", value: "private-count" }],
}
const sibling = { id: "other", type: "table", title: "同一查询的另一张表", queryId: query.id, pageFilters }
const detail = {
    id: "detail", type: "detail", title: "详情", queryId: query.id,
    rowFrom: { componentId: list.id, keyField: "id" },
}
const columns = [{ field: cost.name, label: "单价" }]
const append = [{type:"component.update",componentId:list.id, changes:{columns}}]
type Document = ReturnType<typeof workspaceDocumentSchema.parse>

function workspace(dependents: object[], queries: object[] = []) {
    return workspaceDocumentSchema.parse({
        version: 2, title: "订单管理", queries: [query, ...queries], components: [list, ...dependents],
    })
}

async function run(current: Document, inspect: string | null = "orders", policy = preferences) {
    const steps = [
        toolCall("describe_workspace", {}),
        ...(inspect ? [toolCall("describe_dataset", { sourceId: datasourceId, tableName: inspect })] : []),
        toolCall("propose_workspace", { mode: "operations", presentation: "live", candidate: { operations: append } }),
    ]
    const assistant = new WorkspaceAssistant({ ...sources, describe: async () => ({ tables, warnings: [], preferences: policy }) }, () => ({
        async planEdit(context) {
            assert.doesNotMatch(JSON.stringify(context), /private-(?:page|control|count)|mappingFingerprint/)
            return toolCall("plan_workspace", { actions: [{ kind: "update", targetId: list.id, aspect:"columns"}] })
        },
        async request(context) {
            const prompt = JSON.stringify(context)
            assert.doesNotMatch(prompt, /private-(?:page|control|count)|mappingFingerprint/)
            if (policy !== preferences) assert.doesNotMatch(prompt, /unitCost/)
            if (!steps.length) return {kind:"finish",blocks:[{kind:"question",text:"无法核实目标，请确认。",options:[]}]}
            return steps.shift()
        },
    }))
    return assistant.turn(assistantInput({ current, datasourceIds: [datasourceId], instruction: "只给订单表增加单价列" }), turnOptions)
}

async function verify(current: Document) {
    const snapshot = structuredClone(current)
    const [result] = await run(current)
    assert.ok(result?.kind === "draft" && result.document.version === 2 && result.mode === "edit")
    const after = result.document
    assert.deepEqual(current, snapshot)
    await validateWorkspaceForSave(sources, after, new ReadActionCatalog(), current)
    const target = getWorkspaceComponentBinding(after, list.id)
    assert.deepEqual(target.query,current.queries[0])
    assert.deepEqual(target.component, { ...current.components[0], queryId: target.query.id, columns })
    assert.deepEqual(after.components.map(c => c.id), current.components.map(c => c.id))
    for (const item of current.components.slice(1)) {
        const original = getWorkspaceComponentBinding(current, item.id)
        const next = getWorkspaceComponentBinding(after, item.id)
        assert.deepEqual(next.component, { ...item, queryId: next.query.id })
        assert.deepEqual(next.query, { ...original.query, id: next.query.id })
        assert.deepEqual(next.controls, original.controls)
        if (item.type === "detail") {
            assert.ok(original.row && next.row)
            assert.equal(next.row.tableQuery.id, target.query.id)
            assert.deepEqual(getFixedRowFilters(next.query, next.row), getFixedRowFilters(original.query, original.row))
        }
        if (item.type === "table" && item.rowsFrom) assert.equal(next.parent?.query.id, target.query.id)
    }
}

test("a count sharing a page filter retains its fixed filters and private defaults", () => verify(workspace([count])))
test("a row detail sharing the table query keeps its original projection", () => verify(workspace([detail])))
test("a second table sharing the query does not acquire the requested column label", () => verify(workspace([sibling])))
test("counts and other row consumers keep their own projections", () =>
    verify(workspace([sibling, count, detail])))

test("display changes preserve fixed predicates, named parameters and an explicit row limit", () => {
    const current = workspace([detail])
    current.queries[0]!.sql += " LIMIT 25"
    return verify(current)
})

test("a dedicated row detail preserves its independent filter and projection", () => {
    const row = { ...query, id: "row", fields:["id"], sql:"SELECT id FROM orders WHERE status <> :p0",parameters:{p0:"private-detail"} }
    return verify(workspace([{ ...detail, queryId: row.id }], [row]))
})

test("a parent column change preserves the already authorized child mapping", () => {
    const relations = getQueryRelations(tables, preferences.relations, "sqlite", datasourceId)
    const mapping = resolveRowsRelation(datasourceId, "sqlite", tables, relations, relationId)
    assert.ok(mapping)
    const { keyField, keyType, childField, mappingFingerprint } = mapping
    const rowsFrom = { componentId: list.id, relationId, keyField, keyType, childField, mappingFingerprint }
    const child = { id: "child", type: "table", title: "订单项", queryId: "lines", rowsFrom }
    return verify(workspace([child], [{ id: "lines", datasourceId, table: "lines", fields:["id"],identity:"id", operation: { id: "data.query", version: 2 } as const, sql: "SELECT id FROM lines" }]))
})

test("a column on another table, absent evidence or denied access cannot expand a shared projection", async () => {
    const current = workspace([sibling, count, detail])
    current.queries[0]!.fields = ["id","status"]
    current.queries[0]!.sql = query.sql.replace(", unitCost", "")
    const original = structuredClone(current)
    for (const inspect of [null, "lines"]) {
        assertClarification(await run(current, inspect))
    }
    const denied = structuredClone(preferences)
    for (const table of denied.access.tables) table.columns = table.columns.filter(column => column.name !== cost.name)
    assertClarification(await run(current, "orders", denied))
    assert.deepEqual(current, original)
})
