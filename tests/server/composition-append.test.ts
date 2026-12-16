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
import { workspaceV2DocumentSchema } from "../../shared/schemas/workspace.js"
import { assistantInput, toolCall, turnOptions } from "../fixtures/assistant-input.js"

const datasourceId = randomUUID()
const relationId = randomUUID()
const primary = { name: "id", type: "INTEGER", primaryKeyPosition: 1, nullable: false }
const cost = { name: "unitCost", type: "INTEGER" }
const tables = [
    { name: "orders", kind: "table" as const, columns: [primary, { name: "status", type: "TEXT" }, cost] },
    { name: "lines", kind: "table" as const, columns: [primary, { name: "orderId", type: "INTEGER" }, cost] },
]
const preferences = emptyDatasourcePreferences()
preferences.relations = [{
    id: relationId, fromTable: "lines", toTable: "orders", mappings: [{ from: "orderId", to: "id" }], description: "",
}]
const sources = {
    getPublic: () => ({ id: datasourceId, name: "订单库", engine: "sqlite" as const }),
    describe: async () => ({ tables, warnings: [], preferences }),
    async execute(): Promise<never> { throw Error("editing a projection must not read records") },
    isScopeCurrent: () => true,
}
const query = {
    id: "orders", datasourceId, table: "orders", fields: ["id", "status"],
    filters: [{ field: "status", operator: "ne", value: "private-fixed" }],
    orderBy: { field: "id", direction: "desc" }, limit: 25,
}
const control = { label: "状态", field: "status", operator: "eq", valueType: "text" }
const pageFilters = [{ ...control, id: "page", defaultValue: "private-page" }]
const list = {
    id: "list", type: "table", title: "订单", queryId: query.id, pageFilters,
    controls: [{ ...control, id: "state", defaultValue: "private-control" }],
}
const count = {
    id: "count", type: "count", title: "订单数", queryId: query.id, pageFilters,
    filtersFrom: { tableId: list.id, controlIds: ["state"] },
    filters: [{ field: "status", operator: "ne", value: "private-count" }],
}
const sibling = { id: "other", type: "table", title: "同一查询的另一张表", queryId: query.id, pageFilters }
const detail = {
    id: "detail", type: "detail", title: "详情", queryId: query.id,
    rowFrom: { componentId: list.id, keyField: "id" },
}
const columns = [{ field: cost.name, label: "单价" }]
const append = { type: "table.columns", componentId: list.id, appendFields: [cost.name], columns }
type Document = ReturnType<typeof workspaceV2DocumentSchema.parse>

function workspace(dependents: object[], queries: object[] = []) {
    return workspaceV2DocumentSchema.parse({
        version: 2, title: "订单管理", queries: [query, ...queries], components: [list, ...dependents],
    })
}

async function run(current: Document, inspect: string | null = "orders", policy = preferences) {
    const steps = [
        toolCall("describe_workspace", {}),
        ...(inspect ? [toolCall("describe_dataset", { sourceId: datasourceId, tableName: inspect })] : []),
        toolCall("propose_workspace", { mode: "operations", presentation: "live", candidate: { operations: [append] } }),
    ]
    const assistant = new WorkspaceAssistant({ ...sources, describe: async () => ({ tables, warnings: [], preferences: policy }) }, () => ({
        async planEdit(context) {
            assert.doesNotMatch(JSON.stringify(context), /private-|mappingFingerprint/)
            return toolCall("plan_workspace", { actions: [{ kind: "update", targetId: list.id, aspect: "appendFields" }] })
        },
        async request(context) {
            const prompt = JSON.stringify(context)
            assert.doesNotMatch(prompt, /private-|mappingFingerprint/)
            if (policy !== preferences) assert.doesNotMatch(prompt, /unitCost/)
            assert.ok(steps.length, "the scoped proposal should finish the turn")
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
    assert.deepEqual(target.query, { ...current.queries[0], id: target.query.id, fields: [...query.fields, cost.name] })
    assert.deepEqual(target.component, { ...current.components[0], queryId: target.query.id, columns })
    assert.deepEqual(after.components.map(c => c.id), current.components.map(c => c.id))
    for (const item of current.components.slice(1)) {
        const original = getWorkspaceComponentBinding(current, item.id)
        const next = getWorkspaceComponentBinding(after, item.id)
        assert.deepEqual(next.component, { ...item, queryId: next.query.id })
        if (item.type === "count") {
            assert.equal(next.query.id, target.query.id)
            assert.deepEqual(next.controls, original.controls)
            assert.deepEqual(next.query.filters, original.query.filters)
        } else {
            assert.deepEqual(next.query, { ...original.query, id: next.query.id })
            if (item.type === "detail") {
                assert.ok(original.row && next.row)
                assert.equal(next.row.tableQuery.id, target.query.id)
                assert.deepEqual(getFixedRowFilters(next.query, next.row), getFixedRowFilters(original.query, original.row))
            }
            if (item.type === "table" && item.rowsFrom) assert.equal(next.parent?.query.id, target.query.id)
        }
    }
}

test("a count sharing the table controls retains its fixed filters and private defaults", () => verify(workspace([count])))
test("a row detail sharing the table query keeps its original projection", () => verify(workspace([detail])))
test("a second table sharing the query does not acquire the requested column", () => verify(workspace([sibling])))
test("a count follows the target table while other row consumers keep their own fields", () =>
    verify(workspace([sibling, count, detail])))

test("splitting a shared detail query does not charge the same fixed filters twice", () => {
    const current = workspace([detail])
    current.queries[0]!.filters = Array.from({ length: 10 }, (_, index) =>
        ({ field: "status", operator: "ne", value: "private-" + index }))
    return verify(current)
})

test("a dedicated row detail preserves its independent filter and projection", () => {
    const row = { ...query, id: "row", fields: ["id"], filters: [{ field: "status", operator: "ne", value: "private-detail" }] }
    return verify(workspace([{ ...detail, queryId: row.id }], [row]))
})

test("a parent column change preserves the already authorized child mapping", () => {
    const relations = getQueryRelations(tables, preferences.relations, "sqlite", datasourceId)
    const mapping = resolveRowsRelation(datasourceId, "sqlite", tables, relations, relationId)
    assert.ok(mapping)
    const { keyField, keyType, childField, mappingFingerprint } = mapping
    const rowsFrom = { componentId: list.id, relationId, keyField, keyType, childField, mappingFingerprint }
    const child = { id: "child", type: "table", title: "订单项", queryId: "lines", rowsFrom }
    return verify(workspace([child], [{ id: "lines", datasourceId, table: "lines", fields: ["id"] }]))
})

test("a column on another table, absent evidence or denied access cannot expand a shared projection", async () => {
    const current = workspace([sibling, count, detail])
    const original = structuredClone(current)
    for (const inspect of [null, "lines"]) {
        await assert.rejects(run(current, inspect), { reason: "ai_invalid_workspace" })
    }
    for (const denial of [{ ai: false }, { read: false }, { visible: false }]) {
        const denied = structuredClone(preferences)
        denied.access = { tables: [{ name: query.table, columns: [{ name: cost.name, ...denial }] }] }
        await assert.rejects(run(current, "orders", denied), { reason: "ai_invalid_workspace" })
    }
    assert.deepEqual(current, original)
})
