import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { ReadActionCatalog } from "../../server/actions/read-catalog.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { validateWorkspaceForSave } from "../../server/workspaces/runtime.js"
import { getWorkspaceComponentBinding } from "../../server/workspaces/runtime-validation.js"
import { chartTypeNames, type ChartType } from "../../shared/schemas/workspace-blocks/chart-types.js"
import { needsTableDisplay, viewLabels, type RecordView } from "../../shared/schemas/workspace-blocks/record-view.js"
import { availableEdits } from "../../shared/schemas/workspace-blocks/capabilities.js"
import { chartLinkTargets, workspaceV2DocumentSchema } from "../../shared/schemas/workspace.js"

const datasourceId = randomUUID()
const column = (name: string, type = "TEXT") => ({ name, type })
const tables = [{ name: "members", kind: "table" as const, columns: [
    { ...column("id", "INTEGER"), primaryKeyPosition: 1 }, column("region"), column("state"),
    column("amount", "INTEGER"), column("parent", "INTEGER"), column("created", "DATETIME"),
] }]
const catalog = new ReadActionCatalog()
const sources = {
    getPublic: () => ({ id: datasourceId, name: "会员", engine: "sqlite" as const }),
    describe: async () => ({ tables, warnings: [], preferences: emptyDatasourcePreferences() }),
    async execute(): Promise<never> { throw Error("save checks must not read business records") },
    isScopeCurrent: () => true,
}
const base = { datasourceId, table: "members" }
const rows = { ...base, id: "rows", fields: tables[0]!.columns.map(c => c.name) }
const aggregates = [{ fn: "count", field: "id", as: "n" }, { fn: "sum", field: "amount", as: "sum" }]
const grouped = (id: string, ...groupBy: string[]) => ({ ...base, id, groupBy, fields: [...groupBy, "n", "sum"], aggregates })
const control = { id: "state", field: "state", label: "状态", valueType: "text", operator: "eq" }
const shared = { pageFilters: [{ ...control, id: "page" }], panel: { id: "report", title: "分析", mode: "collapse" } }
const form = { keyField: "id", fields: [{ field: "state" }], operations: ["insert", "update"] }
const count = { id: "count", type: "count", title: "人数", queryId: "rows", filtersFrom: { tableId: "list", controlIds: ["state"] } }
const detail = { id: "detail", type: "detail", title: "资料", queryId: "rows", rowFrom: { componentId: "list", keyField: "id" } }
const configs = {
    list: { titleField: "region" }, cards: { titleField: "region" },
    timeline: { titleField: "region", dateField: "created" }, kanban: { titleField: "region", groupField: "state" },
    calendar: { titleField: "region", dateField: "created" }, tree: { titleField: "region", idField: "id", parentField: "parent" },
    alert: { valueField: "amount", operator: "gt", threshold: 10 }, insight: { valueField: "amount" },
    pivot: { rowField: "region", columnField: "state", valueField: "n" },
} satisfies { [K in RecordView["kind"]]: Omit<Extract<RecordView, { kind: K }>, "kind"> }

function pair(chartType: ChartType, kind: RecordView["kind"]) {
    const heat = chartType === "heatmap"
    const pivot = kind === "pivot"
    const field = chartType === "scatter" ? "id" : "region"
    const query = heat ? grouped("chart", "region", "state") : grouped("chart", field)
    const series = ["stackedBar", "stackedArea", "combo"].includes(chartType)
        ? [{ field: "sum", ...(chartType === "combo" && { mark: "line" }) }] : undefined
    const chart = {
        ...shared, type: "chart", chartType, id: "chart", title: "人数", queryId: query.id, xField: field, yField: "n",
        ...(heat ? { splitBy: "state" } : { links: ["list"] }), ...(series && { series }),
    }
    const table = {
        ...shared, id: "list", title: "记录", type: "table", queryId: "rows", recordView: { kind, ...configs[kind] },
        ...(!pivot && { form, controls: [control] }),
    }
    return {
        version: 2, title: "组合", queries: [pivot ? grouped("rows", "region", "state") : rows, query],
        components: pivot ? [chart, table] : [chart, table, count, detail],
    }
}

// Exercise every registered renderer against the same document, capability and live binding contracts.
for (const chartType of Object.keys(chartTypeNames) as ChartType[]) {
    for (const kind of Object.keys(viewLabels) as RecordView["kind"][]) {
        test(`component combination ${chartType} × ${kind}`, async () => {
            const raw = pair(chartType, kind)
            const document = workspaceV2DocumentSchema.parse(raw)
            const [chart, table] = document.components
            assert.ok(chart?.type === "chart" && table?.type === "table")
            const checked = await validateWorkspaceForSave(sources, document, catalog)
            assert.deepEqual(checked.datasourceIds, [datasourceId])
            assert.deepEqual(chartLinkTargets(document, chart).map(t => t.id), chartType === "heatmap" ? [] : ["list"])
            if (chartType === "heatmap") {
                // A two-axis cell cannot use the single-axis link protocol.
                assert.equal(workspaceV2DocumentSchema.safeParse({ ...document,
                    components: [{ ...chart, links: ["list"] }, ...document.components.slice(1)] }).success, false)
            }
            if (kind === "pivot") {
                assert.equal(availableEdits([table], document)[table.id]!.includes("form"), false)
                assert.equal(workspaceV2DocumentSchema.safeParse({ ...document, components: [chart, { ...table, form }] }).success, false)
            } else {
                assert.deepEqual(getWorkspaceComponentBinding(document, "count").controls?.map(c => c.id), ["state"])
                assert.equal(getWorkspaceComponentBinding(document, "detail").row?.keyField, "id")
                assert.ok(availableEdits([table], document)[table.id]!.includes("form"))
            }
        })
    }
}

test("scripted identity or numeric values keep their presentation without reading a replaced raw value", () => {
    const script = (target: string) => [{ target }]
    const tree = { kind: "tree", ...configs.tree } as const
    assert.ok(needsTableDisplay(tree, script("parent")))
    assert.ok(needsTableDisplay(tree, script("id")))
    assert.ok(!needsTableDisplay(tree, script("region")))
    assert.ok(needsTableDisplay({ kind: "alert", ...configs.alert }, script("amount")))
    assert.ok(needsTableDisplay({ kind: "insight", ...configs.insight }, script("amount")))
    assert.ok(!needsTableDisplay({ kind: "pivot", ...configs.pivot }, script("state")))
})
