import type { TransformDisplay } from "../../src/components/workspace-blocks/shared/types.js"
import { tableDecisions } from "../../src/components/workspace-blocks/table/cells/display-page.js"
import { recordInputs } from "../../src/components/workspace-blocks/records/derived.js"
import { forest, recordPage } from "../../src/components/workspace-blocks/records/record-page.js"
import { nativeQuery } from "../fixtures/native-query.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { ReadActionCatalog } from "../../server/actions/read-catalog.js"
import { fixturePrepareRead, fixtureSchema } from "../fixtures/assistant-input.js"
import { validateWorkspaceForSave } from "../../server/workspaces/runtime.js"
import { getWorkspaceComponentBinding } from "../../server/workspaces/runtime-validation.js"
import { chartTypeNames, type ChartType } from "../../shared/schemas/workspace-blocks/chart-types.js"
import { viewLabels, type RecordView } from "../../shared/schemas/workspace-blocks/record-view.js"
import { availableEdits } from "../../shared/schemas/workspace-blocks/capabilities.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"

const datasourceId = randomUUID()
const column = (name: string, type = "TEXT") => ({ name, type })
const tables = [{ name: "members", kind: "table" as const, columns: [
    { ...column("id", "INTEGER"), primaryKeyPosition: 1, nullable: false }, column("region"), column("state"),
    column("amount", "INTEGER"), column("parent", "INTEGER"), column("created", "DATETIME"),
] }]
const catalog = new ReadActionCatalog()
const sources = {
    getPublic: () => ({ id: datasourceId, name: "会员", engine: "sqlite" as const }),
    prepareRead: fixturePrepareRead, describe: async () => fixtureSchema({ tables, warnings: [] }),
    async execute(): Promise<never> { throw Error("save checks must not read business records") },
    isScopeCurrent: () => true,
}
const base = { datasourceId, table: "members",operation:{id:"data.query",version:2} }
const rows = { ...base, id: "rows",identity:"id",sql:"SELECT id, region, state, amount, parent, created FROM members", fields: tables[0]!.columns.map(c => c.name) }
const measures = [{ fn: "count", field: "id", as: "n" }, { fn: "sum", field: "amount", as: "sum" }]
const grouped = (id: string, ...groupBy: string[]) => ({ ...base, id, inputs: ["state"], fields:[...groupBy,"n","sum"], annotations:{dimensions:groupBy,measures},
    sql:"SELECT "+groupBy.join(", ")+", COUNT(id) AS n, SUM(amount) AS sum FROM members GROUP BY "+groupBy.join(", ") })
const control = { id: "state", field: "state", label: "状态", valueType: "text", operator: "eq" }
const shared = { pageFilters: [{ ...control, id: "page" }] }
const form = { keyField: "id", fields: [{ field: "state" }], operations: ["insert", "update"], updateEntry: "toolbar" }
const count = { id: "count", type: "count", title: "人数", queryId: "rows", pageFilters: shared.pageFilters }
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
        ...(heat && { splitBy: "state" }), ...(series && { series }),
    }
    const table = {
        ...shared, id: "list", title: "记录", type: "table", queryId: "rows", recordView: { kind, ...configs[kind] },
        ...(!pivot && { form, controls: [control] }),
    }
    return {
        version: 3, title: "组合", queries: [pivot ? grouped("rows", "region", "state") : rows, query],
        components: pivot ? [chart, table] : [chart, table, count, detail],
        layout: { type: "container", id: "root", direction: "vertical", children: [
            { type: "panel", id: "report", title: "分析", mode: "collapse",
                children: [chart, table].map(item => ({ type: "component", componentId: item.id })) },
            ...pivot ? [] : [{ type: "component", componentId: count.id }],
        ] },
    }
}

// Exercise every registered renderer against the same document, capability and live binding contracts.
for (const chartType of Object.keys(chartTypeNames) as ChartType[]) {
    for (const kind of Object.keys(viewLabels) as RecordView["kind"][]) {
        test(`component combination ${chartType} × ${kind}`, async () => {
            const raw = pair(chartType, kind)
            const document = workspaceDocumentSchema.parse(raw)
            const [chart, table] = document.components
            assert.ok(chart?.type === "chart" && table?.type === "table")
            const checked = await validateWorkspaceForSave(sources, document, catalog)
            assert.deepEqual(checked.datasourceIds, [datasourceId])
            assert.equal(workspaceDocumentSchema.safeParse({ ...document,
                components: [{ ...chart, links: ["list"] }, ...document.components.slice(1)] }).success, false)
            if (kind === "pivot") {
                assert.equal(availableEdits([table], document)[table.id]!.includes("form"), false)
                assert.equal(workspaceDocumentSchema.safeParse({ ...document, components: [chart, { ...table, form }] }).success, false)
            } else {
                assert.deepEqual(getWorkspaceComponentBinding(document, "count").controls?.map(c => c.id), ["page"])
                assert.equal(getWorkspaceComponentBinding(document, "detail").row?.keyField, "id")
                assert.ok(availableEdits([table], document)[table.id]!.includes("form"))
            }
        })
    }
}

test("scripted labels do not replace tree keys or numeric inputs for analysis", () => {
    const fields = ["id", "parent", "amount"]
    const query = nativeQuery(datasourceId, "SELECT id, parent, amount FROM members", "members", fields)
    const rows = [{ id: 7, parent: null, amount: 2 }, { id: 9, parent: 7, amount: 11 }]
    const labels = rows.map(() => ({ kind: "text" as const, value: "相同标签" }))
    const page = recordPage(rows, query, fields.map(field => ({ field })), new Map(fields.map(field => [field, labels])))
    assert.equal(page.cell(0, "amount")?.text, "相同标签")
    assert.equal(page.input(0, "amount"), 2)
    assert.deepEqual(forest(page, "id", "parent"), {
        items: [{ index: 0, children: [{ index: 1, children: [] }] }], incomplete: false,
    })
})

test("single-row aggregates and alert labels require the same live script as the field", () => {
    const query = nativeQuery(datasourceId, "SELECT amount FROM members", "members", ["amount"])
    const rows = [{ amount: 917 }]
    const field = "amount"
    const columns = [{ field }]
    const view = { kind: "insight" as const, valueField: field }
    const raw = recordInputs(view, rows, field)[0]!
    assert.equal(raw, "917")
    assert.deepEqual(recordInputs(view, [{ amount: -2 }, { amount: -3 }], field), ["-2.5"])
    assert.deepEqual(recordInputs({ kind: "alert", valueField: field, operator: "lt", threshold: 3 }, rows, field), ["3"])
    assert.equal(recordPage(rows, query, columns, new Map()).derived(field, raw)?.text, raw)
    const binding = { id: randomUUID(), version: 1, kind: "browser-js", target: field,
        digest: "a".repeat(43), bindingFingerprint: "b".repeat(43), output: "text" } as const
    for (const scope of ["value", "row", "page"] as const) {
        const script = { transforms: [{ ...binding, scope }] }
        const ready: Extract<TransformDisplay, { state: "ready" }> = { state: "ready", deadline: performance.now() + 30000, values: ["隐藏"],
            derived: new Map([[raw, { text: "已转换", presentation: "badge" as const }]]) }
        for (const output of [ready, { ...ready, deadline: 0 }, { ...ready, derived: undefined }, { state: "failed" as const }]) {
            const page = recordPage(rows, query, columns, tableDecisions(script, { rows, transforms: new Map([[field, output]]) }))
            assert.equal(page.derived(field, raw)?.text, output === ready && scope === "value" ? "已转换" : undefined)
            assert.equal(page.derived(field, "999"), undefined)
        }
    }
})
