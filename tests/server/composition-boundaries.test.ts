import { workspaceRuntimeParamsSchema } from "../../shared/schemas/workspace.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { canUseOutput } from "../../server/datasources/access-policy.js"
import { resolveQueryTable } from "../../server/datasources/query-binding.js"
import { validateWorkspaceBindings } from "../../server/workspaces/runtime-validation.js"
import { automaticTransformInputs, projectedFingerprint, transformProjection } from "../../server/workspaces/transform-policy.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { testAccess } from "../fixtures/native-query.js"
import { exportRequestSchema, refundRequestSchema } from "../../shared/schemas/workflow.js"
import { chartLinkBudget, workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { workflowPageParams } from "../../src/app/community/workspaces/runtime/workflow-page.js"
import { pivotAxes, recordPage } from "../../src/components/workspace-blocks/records/record-page.js"
import { tableDecisions } from "../../src/components/workspace-blocks/table/cells/display-page.js"
import { assistantInput, finishDraft, fixturePrepareRead, toolCall, turnOptions, type MockContext } from "../fixtures/assistant-input.js"

const id = randomUUID()
const columns = [
    { name: "id", type: "INTEGER", primaryKeyPosition: 1 }, { name: "zone", type: "TEXT" },
    { name: "channel", type: "TEXT" }, { name: "amount", type: "INTEGER" },
]
const table = { name: "orders", kind: "table" as const, columns }
const sources = {
    getPublic: () => ({ id, name: "订单", engine: "sqlite" as const }), isScopeCurrent: () => true,
    describe: async () => ({ warnings: [], preferences: { ...emptyDatasourcePreferences(), access: testAccess([table]) }, tables: [table] }),
    prepareRead: fixturePrepareRead,
}
const rows = { id: "rows", datasourceId: id, table: table.name, fields: columns.map(c => c.name), operation: { id: "data.query", version: 2 }, sql: "SELECT id, zone, channel, amount FROM orders" }
const list = { id: "list", title: "订单", queryId: rows.id, type: "table" }
const current = workspaceDocumentSchema.parse({ version: 2, title: "日报", queries: [rows], components: [list] })
const chart = { id: "extra", type: "chart", title: "金额", queryId: rows.id, chartType: "bar", xField: "zone", yField: "amount" }

const byZone = { ...rows, id: "zones", fields: ["zone", "total"], inputs: ["amount"],
    sql: "SELECT zone, SUM(amount) AS total FROM orders WHERE amount >= 3 GROUP BY zone",
    annotations: { dimensions: ["zone"], measures: [{ fn: "sum", field: "amount", as: "total" }] } }
const summaryChart = { ...chart, queryId: byZone.id, yField: "total", pageFilters: [
    { id: "amounts", field: "amount", label: "金额", operator: "range", valueType: "integer" },
] }
const pivot = { ...list, recordView: { kind: "pivot", rowField: "zone", columnField: "channel", valueField: "total" } }
const matrix = { ...byZone, id: rows.id, fields: ["zone", "channel", "total"], sql: "SELECT zone, channel, SUM(amount) AS total FROM orders WHERE amount >= 3 GROUP BY zone, channel", annotations: { ...byZone.annotations, dimensions: ["zone", "channel"] } }
const report = workspaceDocumentSchema.parse({
    ...current, queries: [byZone, matrix], components: [summaryChart, pivot],
})

test("pivot axes accept consistent script labels but never expose original keys or merge ambiguous groups", () => {
    const query = report.queries[1]!
    const data = [
        { zone: "网店", channel: "opaque-first", total: 5 },
        { zone: "北", channel: "opaque-first", total: 8 },
        { zone: "北", channel: "opaque-second", total: 13 },
    ]
    const target = "channel"
    const binding = { id: randomUUID(), version: 1, kind: "browser-js", target, scope: "row", output: "text",
        digest: "a".repeat(43), bindingFingerprint: "b".repeat(43) } as const
    const page = (values: string[], deadline = performance.now() + 30_000) => recordPage(
        data, query, query.fields.map(field => ({ field })), tableDecisions(new Map(), { transforms: [binding] }, {
            rows: data, transforms: new Map([[target, { state: "ready", values, deadline }]]),
        }),
    )
    const valid = page(["网店", "网店", "门店"])
    const axis = pivotAxes(valid)
    assert.equal(axis(0, "zone"), "网店")
    assert.deepEqual(valid.indices.map(i => axis(i, target)), ["网店", "网店", "门店"])
    for (const i of valid.indices) {
        const cell = valid.cell(i, target)
        assert.ok(cell)
        assert.equal(cell.value, undefined)
        assert.doesNotMatch(JSON.stringify(cell), /opaque-/)
    }
    const merged = pivotAxes(page(["渠道", "渠道", "渠道"]))
    assert.equal(merged(0, target), "渠道")
    assert.equal(merged(2, target), undefined)
    const split = pivotAxes(page(["网店", "代销", "门店"]))
    assert.equal(split(0, target), "网店")
    assert.equal(split(1, target), undefined)
    const expired = page(["网店", "网店", "门店"], performance.now() - 1)
    assert.equal(expired.cell(0, target), undefined)
    assert.equal(pivotAxes(expired)(0, target), undefined)
})

test("a pivot and a script use the same authorized SQL dependencies", () => {
    const validate = (denied?: string) => validateWorkspaceBindings(report, new Map([[id, {
        engine: "sqlite" as const, tables: [table], primaryKeyTables: [table],
        access: testAccess([{ ...table, columns: columns.filter(c => c.name !== denied) }]),
    }]]))
    assert.doesNotThrow(() => validate("id"))
    for (const field of ["zone", "channel", "amount"]) assert.throws(() => validate(field), { code: "forbidden" })
    const component = report.components[1]
    assert.ok(component?.type === "table")
    const query = report.queries[1]!
    const projection = resolveQueryTable(query, [table], "sqlite")
    const access = testAccess([table])
    const scope = transformProjection(component, query, "sqlite", projection,
        field => canUseOutput(access, query, field, projection))
    const spec = { version: 1, kind: "browser-js", target: "channel", scope: "row", output: "text" } as const
    assert.doesNotThrow(() => projectedFingerprint(scope, spec))
    assert.deepEqual(automaticTransformInputs(scope, spec.target, spec.scope), ["channel", "zone","total"])
    assert.doesNotThrow(() => projectedFingerprint(scope, { ...spec, target: "zone" }))
    assert.doesNotThrow(() => projectedFingerprint(scope, { ...spec, target: "total" }))
    assert.throws(() => projectedFingerprint(scope, { ...spec, target:"amount" }),{reason:"workspace_transform_binding"})
})

test("saved pivot searches reserve only their own predicates unless opened as private chart details", () => {
    const view = { name: "查找区域", columns: [{ field: "zone", order: 0 }], options: { search: { fields: ["zone"], value: "A" } } }
    const page = (privateTable = false) => workspaceDocumentSchema.parse({
        ...current, queries:[byZone,matrix],
        components:[summaryChart,{ ...summaryChart, id:"second",pageFilters:undefined },{ ...pivot,views:[view],
            ...(privateTable && { subview:{ownerId:summaryChart.id,event:"point",mode:"drawer",title:"指标详情"} }) }],
    })
    assert.equal(chartLinkBudget(page(),list.id),0)
    assert.equal(chartLinkBudget(page(true),list.id),3)
    assert.equal(workspaceDocumentSchema.safeParse({...page(),queries:[byZone,{...matrix,filters:[{field:"amount",operator:"gte",value:3}]}]}).success,false)
})

test("workflow parameters emitted after clearing a filter pass both wire schemas and never drop active restrictions", () => {
    const request = { revision: 1, idempotencyKey: randomUUID() }
    const table = { pageSize: 25, where: undefined, search: undefined, sorts: undefined }
    const params = workflowPageParams({ table, offset: 25 })
    assert.ok(params)
    assert.deepEqual(params.table, { pageSize: 25 })
    assert.ok(exportRequestSchema.safeParse({ ...request, params }).success)
    assert.ok(refundRequestSchema.safeParse({ ...request, params, key: 26 }).success)
    assert.equal(workspaceRuntimeParamsSchema.safeParse({ table, search: { field: "zone", value: "A" } }).success, false)
    assert.equal(workflowPageParams({ table, link: { componentId: "chart", value: "A" } }), undefined)
    assert.equal(workflowPageParams({ table, parent: { key: 26 } }), undefined)
    assert.equal(workflowPageParams({ table: { ...table, search: { fields: ["zone"], value: "A" } } }), undefined)
})

test("adding a chart to a table cannot silently drop an explicit rename from the same plan", async () => {
    const title = "原始订单"
    const assistant = new WorkspaceAssistant(sources, () => ({
        async planEdit() {
            return toolCall("plan_workspace", { actions: [
                { kind: "rename", targetId: list.id, title },
                { kind: "addView", targetId: list.id, chartType: "bar", position: "after" },
            ] })
        },
        async request(context) {
            const last = (context as MockContext).results.at(-1)
            if (last?.tool === "propose_workspace") return finishDraft(last.ref)
            return toolCall("propose_workspace", { mode: "operations", presentation: "live",
                candidate: { operations: [{ type: "component.add", component: chart }] } })
        },
    }))
    const [block] = await assistant.turn(assistantInput({
        current, datasourceIds: [id], instruction: "把订单表改名为原始订单，并在表格下方增加一张柱状图",
    }), turnOptions)
    assert.ok(block?.kind === "draft", JSON.stringify(block))
    assert.deepEqual(block.document.queries, current.queries)
    assert.deepEqual(block.document.components, [{ ...list, title }, chart])
})
