import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { describeForModel } from "../../server/ai/candidate-editor.js"
import { retainChartConfig, validateRetainedValues } from "../../server/ai/chart-config.js"
import { displayScope } from "../../server/ai/display-scope.js"
import { prepareWorkspaceEdit } from "../../server/workspaces/editing/workspace-edit.js"
import { changedBindingQueries } from "../../server/workspaces/bindings.js"
import {
    getWorkspaceComponentBinding, validateWorkspaceComponentBinding, type WorkspaceBindingSource,
} from "../../server/workspaces/runtime-validation.js"
import { versionLayout } from "../../server/workspaces/version-preview.js"
import { testAccess } from "../fixtures/native-query.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"

const datasourceId = randomUUID()
const columns = [
    { name: "id", type: "INTEGER" }, { name: "name", type: "TEXT" }, { name: "amount", type: "INTEGER" },
    { name: "parent", type: "INTEGER" }, { name: "start", type: "DATE" },
]
const tables = [{ name: "orders", columns }]
const source: WorkspaceBindingSource = { engine: "sqlite", tables, primaryKeyTables: tables }
const query = { id: "q", table: "orders", datasourceId, fields: columns.map(c => c.name), operation: { id: "data.query", version: 2 }, sql: "SELECT id, name, amount, parent, start FROM orders" }
const table = { id: "list", type: "table", queryId: query.id, title: "订单" }
const alert = { kind: "alert", valueField: "amount", operator: "gt", threshold: 946753 }
const insight = { kind: "insight", valueField: "amount" }

function document(recordView?: object, data = query) {
    return workspaceDocumentSchema.parse({
        version: 3, title: "记录", queries: [data], components: [{ ...table, ...(recordView && { recordView }) }],
    })
}

function validate(input: ReturnType<typeof document>, field?: string, metadata = source, name = query.table) {
    const access = testAccess(metadata.tables)
    const target = access.tables.find(t => t.name === name)!
    target.columns = target.columns.filter(c => c.name !== field)
    return validateWorkspaceComponentBinding(getWorkspaceComponentBinding(input, table.id),
        new Map([[datasourceId, { ...metadata, access }]]))
}

test("switching a saved table to a record view rechecks field usage under the same read grant", () => {
    const original = document()
    for (const [view, field] of [
        [insight, "amount"],
        [alert, "amount"],
        [{ kind: "kanban", titleField: "id", groupField: "name" }, "name"],
        [{ kind: "calendar", titleField: "name", dateField: "start" }, "start"],
        [{ kind: "tree", titleField: "name", idField: "id", parentField: "parent" }, "parent"],
        [{ kind: "tree", titleField: "name", idField: "id", parentField: "parent" }, "id"],
    ] as const) {
        const next = document(view)
        assert.deepEqual([...changedBindingQueries(next, original)], [query.id])
        assert.throws(() => validate(original, field), { code: "forbidden" })
        assert.doesNotThrow(() => validate(next))
        assert.throws(() => validate(next, field), { code: "forbidden" })
    }
    for (const view of [alert, insight]) {
        assert.throws(() => validate(document({ ...view, valueField: "name" })), { code: "invalid_input" })
    }
})

test("record view checks resolve aggregation and related-table aliases to their physical columns", () => {
    const grouped = {
        ...query, fields: ["name", "total"], sql: "SELECT name, SUM(amount) AS total FROM orders GROUP BY name",
    }
    const aggregate = document({ ...alert, valueField: "total" }, grouped)
    assert.doesNotThrow(() => validate(aggregate))
    assert.throws(() => validate(aggregate, "amount"), { code: "forbidden" })

    const relation = { id: randomUUID(), fromTable: "orders", toTable: "customers", mappings: [{ from: "parent", to: "id" }] }
    const data = { ...query, fields: ["parent", "balance"], sql: "SELECT o.parent, c.amount AS balance FROM orders o JOIN customers c ON o.parent = c.id" }
    const metadata: WorkspaceBindingSource = {
        ...source, engine: "file", relations: [relation], tables: [...tables, { name: relation.toTable, columns }],
    }
    const related = document({ ...insight, valueField: "balance" }, data)
    const rule = "amount"
    assert.doesNotThrow(() => validate(related, rule, metadata))
    assert.throws(() => validate(related, rule, metadata, relation.toTable), { code: "forbidden" })
})

test("version previews strip historical alert and KPI literals while preserving panel structure", () => {
    const kpi = { target: 845672, baseline: 712394, warning: { operator: "lt", value: 641259 } }
    const input = workspaceDocumentSchema.parse({
        ...document(alert), layout: { type: "container", id: "root", direction: "vertical", children: [
            { type: "panel", id: "rows", mode: "dialog", title: "明细", children: [{ type: "component", componentId: table.id }] },
            { type: "component", componentId: "metric" }, { type: "component", componentId: "count" },
        ] }, components: [
            { ...table, recordView: alert },
            { id: "metric", type: "metric", queryId: query.id, title: "金额", field: "amount", kpi },
            { id: "count", type: "count", queryId: query.id, title: "笔数", kpi },
        ],
    })
    const original = structuredClone(input)
    const preview = versionLayout(input)
    assert.doesNotMatch(JSON.stringify(preview), /946753|845672|712394|641259/)
    const projected = workspaceDocumentSchema.parse(preview.document)
    const [list, metric, count] = projected.components
    assert.ok(list?.type === "table" && !list.recordView)
    assert.ok(metric?.type === "metric" && !metric.kpi)
    assert.ok(count?.type === "count")
    assert.equal(count.kpi, undefined)
    assert.deepEqual(projected.layout, input.layout)
    assert.equal(workspaceDocumentSchema.safeParse({
        ...input, components: [list, metric, { ...count, kpi: { ...kpi, openPanel: "rows" } }],
    }).success, false)
    assert.deepEqual(input, original)
})

test("AI sees an alert's shape but not its stored threshold and can retain it on an unrelated edit", () => {
    const input = document(alert)
    const visible = describeForModel(input)
    assert.doesNotMatch(JSON.stringify(visible), /946753|threshold/)
    assert.deepEqual(visible.components[0], { ...table, recordView: { kind: "alert", valueField: "amount", operator: "gt" } })
    assert.equal(displayScope(input).project("预警值 946,753"), undefined)
    const restored = workspaceDocumentSchema.parse(retainChartConfig(input, { ...visible, queries: input.queries }))
    assert.deepEqual(restored, { ...input, layout: { id: "root", type: "container", direction: "vertical",
        children: [{ type: "component", componentId: table.id }] } })
    const edit = prepareWorkspaceEdit(input, { operations: [{ type: "component.update", componentId: table.id, changes: { title: "新名称" } }] })
    assert.ok(edit)
    assert.equal(validateRetainedValues(edit.document, input), undefined)
    const changed = prepareWorkspaceEdit(input, { operations: [{
        type: "component.update", componentId: table.id, changes: { recordView: { ...alert, threshold: 23 } },
    }] })
    assert.ok(changed)
    assert.equal(validateRetainedValues(changed.document, input), undefined)
    assert.ok(!workspaceDocumentSchema.safeParse({ ...input, components: [{ ...table, recordView: { ...alert, threshold: "23" } }] }).success)
})

test("an alert cannot silently reuse a private threshold on a different existing query", () => {
    const other = { ...query, id: "other", table: "archive" }
    const original = workspaceDocumentSchema.parse({
        version: 3, title: "双查询", queries: [query, other],
        components: [{ ...table, recordView: alert }, { ...table, id: "a" }, { ...table, id: "b", queryId: other.id }],
    })
    const next = workspaceDocumentSchema.parse({
        ...original, components: original.components.map(c => c.id === table.id ? { ...c, queryId: other.id } : c),
    })
    const issue = validateRetainedValues(next, original)
    assert.equal(issue?.code, "invalid_binding")
    assert.equal(issue.diagnostic?.stage, "binding")
    assert.doesNotMatch(JSON.stringify(issue.diagnostic), /946753/)
    assert.deepEqual(issue.path, ["components", 0, "recordView", "threshold"])
})
