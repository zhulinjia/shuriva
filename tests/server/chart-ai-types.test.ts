import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { editPlanSchema } from "../../server/workspaces/editing/schemas/edit-plan.js"
import { matchesPlan } from "../../server/ai/edit-result.js"
import { describeVersionChanges } from "../../server/workspaces/version-changes.js"
import { chartTypeNames, type ChartType } from "../../shared/schemas/workspace-blocks/chart.js"
import { editCatalog } from "../../shared/schemas/workspace-blocks/capabilities.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { fixturePrepareRead, fixtureSchema } from "../fixtures/assistant-input.js"
import { assistantInput, toolCall, turnOptions } from "../fixtures/assistant-input.js"

const id = randomUUID()
const source = {
    getPublic: () => ({ id, name: "test", engine: "sqlite" as const }),
    isScopeCurrent: () => true,
    prepareRead: fixturePrepareRead,
    describe: async () => fixtureSchema({
        warnings: [],
        tables: [{ name: "data", columns: [
            { name: "step", type: "INTEGER" }, { name: "users", type: "INTEGER" },
            { name: "orders", type: "INTEGER" }, { name: "region", type: "TEXT" },
        ] }],
    }),
}
const query = {
    id: "q",
    datasourceId: id,
    table: "data",
    fields: ["step", "users", "orders", "region"],
    filters: [],
    operation: { id: "data.query", version: 2 } as const,
    sql: "SELECT step, users, orders, region FROM data WHERE region = :p0",
    parameters: {"p0":"private-region"},
}
const chart = { id: "trend", title: "分析", type: "chart", chartType: "line", queryId: "q", xField: "step", yField: "users" }
const document = (config: object = {}) => workspaceDocumentSchema.parse({
    version: 2, title: "图表", components: [{ ...chart, ...config }], queries: [query],
})
const split = workspaceDocumentSchema.parse({
    version: 2, title: "图表", components: [{ ...chart, splitBy: "region", yField: "total" }],
    queries: [{ ...query,sql:"SELECT step, region, SUM(users) AS total FROM data WHERE region = :p0 GROUP BY step, region", fields: ["step", "region", "total"],
        annotations:{dimensions:["step","region"],measures:[{ field: "users", fn: "sum", as: "total" }]} }],
})
const dual = document({ series: [{ field: "orders" }] })
const view = (chartType: ChartType, kind: "changeView" | "addView" = "changeView") => ({ kind, targetId: "trend", chartType })

async function run(current: typeof split, actions: object[], changes?: object) {
    const assistant = new WorkspaceAssistant(source, () => ({
        async planEdit(input) {
            assert.match(JSON.stringify(input), /private-region/)
            return toolCall("plan_workspace", { actions })
        },
        async request() {
            assert.ok(changes, "A view switch without field changes compiles locally")
            return toolCall("propose_workspace", { mode: "operations", candidate: { operations: [
                { type: "component.update", componentId: "trend", changes },
            ] } })
        },
    }))
    const [block] = await assistant.turn(assistantInput({ current, datasourceIds: [id], instruction: "按要求切换图形" }), turnOptions)
    return block
}

test("every registered chart shape is available for planned creation, a second view and a switch", async () => {
    assert.deepEqual(editCatalog.chartTypes, Object.keys(chartTypeNames))
    for (const chartType of editCatalog.chartTypes) {
        const action = { kind: "add", outputs: [chartType] }
        assert.ok(editPlanSchema.safeParse({ actions: [action] }).success)
        const current = chartType === "heatmap" ? split : ["stackedBar", "stackedArea", "combo"].includes(chartType)
            ? dual : document({ chartType: chartType === "line" ? "bar" : "line" })
        const added = await run(current, [view(chartType, "addView")])
        assert.ok(added?.kind === "draft", chartType)
        const extra = added.document.components[1]
        assert.ok(extra?.type === "chart")
        assert.deepEqual(extra, { ...current.components[0], id: extra.id, chartType, title: "分析（" + chartTypeNames[chartType] + "）" })
        assert.ok(matchesPlan(current, added.document, editPlanSchema.parse({ actions: [action] })))
        const switched = await run(current, [view(chartType)])
        assert.ok(switched?.kind === "draft", chartType)
        assert.deepEqual(switched.document, { ...current, components: [{ ...current.components[0], chartType }] })
        assert.deepEqual(describeVersionChanges(current, switched.document), ["「分析」改为" + chartTypeNames[chartType]])
    }
    assert.ok(!editPlanSchema.safeParse({ actions: [{ kind: "add", outputs: ["radar"] }] }).success)
})

test("incompatible views ask for the missing fields instead of discarding settings", async () => {
    const incompatibilities = [
        [document(), "combo"], [document(), "heatmap"], [document(), "stackedBar"], [dual, "pie"], [dual, "scatter"],
        [split, "donut"], [split, "funnel"], [document({ xField: "region" }), "scatter"],
        [document({ series: [{ field: "orders", axis: "right" }] }), "stackedArea"],
        [document({ series: [{ field: "orders", mark: "bar" }] }), "horizontalBar"],
    ] as const
    for (const [current, type] of incompatibilities) {
        for (const kind of ["addView", "changeView"] as const) {
            const result = await run(current, [view(type, kind)])
            assert.ok(result?.kind === "question", type)
            assert.doesNotMatch(result.text, /private-region/)
        }
    }
})

test("changing shape and adding or adapting series is one scoped edit", async () => {
    const series = { kind: "update", targetId: "trend", aspect: "series" } as const
    const changes = { chartType: "combo", series: [{ field: "orders" }] }
    const original = document()
    const combo = await run(original, [view("combo"), series], changes)
    assert.ok(combo?.kind === "draft")
    assert.deepEqual(combo.document.components[0], { ...chart, ...changes })
    assert.ok(!matchesPlan(original, combo.document, { actions: [view("combo")] }))
    assert.ok(!matchesPlan(original, combo.document, { actions: [series] }))
    const marked = document({ series: [{ field: "orders", mark: "area", label: "订单数" }] })
    const stacked = await run(marked, [series, view("stackedBar")], {
        chartType: "stackedBar", series: [{ field: "orders", mark: null }],
    })
    assert.ok(stacked?.kind === "draft")
    assert.deepEqual(stacked.document.components[0], { ...chart, chartType: "stackedBar", series: [{ field: "orders", label: "订单数" }] })
})
