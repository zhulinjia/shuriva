import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { preflightEdit } from "../../server/ai/edit-preflight.js"
import { matchesPlan } from "../../server/ai/edit-result.js"
import { editPlanSchema } from "../../server/ai/schemas/edit-plan.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { workspaceV2DocumentSchema } from "../../shared/schemas/workspace.js"
import { assistantInput, finishDraft, toolCall, turnOptions, type MockContext } from "../fixtures/assistant-input.js"

const id = randomUUID()
const sources = {
    getPublic: () => ({ id, name: "source", engine: "sqlite" as const }),
    isScopeCurrent: () => true,
    describe: async () => ({
        warnings: [], preferences: emptyDatasourcePreferences(),
        tables: [{ name: "orders", kind: "table" as const, columns: [
            { name: "day", type: "TEXT" }, { name: "amount", type: "INTEGER" },
        ] }],
    }),
}
const sql = "SELECT day AS period, SUM(amount) AS total FROM orders GROUP BY day ORDER BY period"
const query = { id: "q", datasourceId: id, table: "orders", fields: ["period", "total"], sql }
const table = { id: "main", type: "table", title: "每日统计", queryId: "q", columns: [{ field: "total", label: "总金额", width: 130 }] }
const chart = { id: "extra", type: "chart", title: "每日趋势", queryId: "q", chartType: "line", xField: "period", yField: "total" }
const current = workspaceV2DocumentSchema.parse({ version: 2, title: "日报", queries: [query], components: [table] })
const action = { kind: "addView", targetId: table.id, position: "before", chartType: "line", title: chart.title }
const plan = editPlanSchema.parse({ actions: [action] })

async function run(component: object) {
    const assistant = new WorkspaceAssistant(sources, () => ({
        async planEdit(input) {
            assert.ok(!JSON.stringify(input).includes(sql))
            return toolCall("plan_workspace", { actions: [action] })
        },
        async request(input) {
            assert.ok(!JSON.stringify(input).includes(sql))
            const { results } = input as MockContext
            if (!results.length) return toolCall("describe_workspace", {})
            if (results.at(-1)?.tool === "propose_workspace") return finishDraft(results.at(-1)!.ref)
            return toolCall("propose_workspace", {
                mode: "operations", presentation: "live",
                candidate: { operations: [{ type: "component.add", component, beforeId: table.id }] },
            })
        },
    }))
    return assistant.turn(assistantInput({ current, datasourceIds: [id], instruction: "保留表格，在表格上面增加每日趋势折线图" }), turnOptions)
}

test("table addView keeps the original SQL, title and table configuration and inserts a chart at the requested position", async () => {
    assert.equal(preflightEdit(current, plan), undefined)
    const [result] = await run(chart)
    assert.ok(result?.kind === "draft", JSON.stringify(result))
    assert.deepEqual(result.document, workspaceV2DocumentSchema.parse({ ...current, components: [chart, table] }))
    assert.ok(matchesPlan(current, result.document, plan))
})

test("a second view cannot replace the table, alter its query or bind a copied query", () => {
    const change = editPlanSchema.parse({ actions: [{ kind: "changeView", targetId: table.id, chartType: "line" }] })
    assert.equal(preflightEdit(current, change)?.kind, "question")
    const accept = (components: object[], queries: object[] = current.queries) =>
        matchesPlan(current, workspaceV2DocumentSchema.parse({ ...current, components, queries }), plan)
    assert.ok(accept([chart, table]))
    for (const components of [
        [table, chart], [chart], [{ ...chart, title: "错误标题" }, table], [chart, { ...table, title: "错误标题" }],
        [{ ...chart, chartType: "bar" }, table], [chart, table, { ...chart, id: "duplicate" }],
    ]) assert.ok(!accept(components))
    assert.ok(!accept([chart, table], [{ ...query, sql: sql + " DESC" }]))
    assert.ok(!accept([{ ...chart, queryId: "other" }, table], [query, { ...query, id: "other" }]))
    const nested = workspaceV2DocumentSchema.parse({
        version: 2, title: "关联表", queries: [
            { id: "parent", datasourceId: id, table: "customers", fields: ["id"] },
            { id: "child", datasourceId: id, table: "orders", fields: ["customer_id", "amount"] },
        ],
        components: [
            { id: "parent", type: "table", queryId: "parent", title: "客户" },
            { id: table.id, type: "table", queryId: "child", title: "订单", rowsFrom: {
                componentId: "parent", keyField: "id", childField: "customer_id", keyType: "integer",
                relationId: randomUUID(), mappingFingerprint: "a".repeat(43),
            } },
        ],
    })
    assert.equal(preflightEdit(nested, plan)?.kind, "question")
})

test("table addView requires explicit axes bound to the retained SQL output", async () => {
    for (const invalid of [{ ...chart, yField: undefined }, { ...chart, yField: "amount" }, { ...chart, xField: "day" }]) {
        await assert.rejects(run(invalid), { reason: "ai_invalid_workspace" })
    }
})
