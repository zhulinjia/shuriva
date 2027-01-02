import { readableField } from "../fixtures/native-query.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { separatePointDetails } from "../../server/ai/candidate-point-detail.js"
import { restoreViewRanges } from "../../server/ai/time-projection.js"
import { matchesTableView } from "../../server/ai/table-chart-view.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import {
    assertClarification, assistantInput, finishDraft, fixturePrepareRead, toolCall, turnOptions, unavailableExplanation, type MockContext,
} from "../fixtures/assistant-input.js"

const id = randomUUID()
const sources = {
    getPublic: () => ({ id, name: "source", engine: "sqlite" as const }),
    isScopeCurrent: () => true,
    prepareRead: fixturePrepareRead,
    describe: async () => ({
        warnings: [], preferences: { ...emptyDatasourcePreferences(), access: { version: 3 as const, tables: [{ name: "orders", columns: ["day","amount"].map(readableField) }] } },
        tables: [{ name: "orders", kind: "table" as const, columns: [
            { name: "day", type: "TEXT" }, { name: "amount", type: "INTEGER" },
        ] }],
    }),
}
const sql = "SELECT day AS period, SUM(amount) AS total FROM orders GROUP BY day ORDER BY period"
const query = { id: "q", datasourceId: id, table: "orders", fields: ["period", "total"], sql, operation: { id: "data.query", version: 2 } as const }
const table = { id: "main", type: "table", title: "每日统计", queryId: "q", columns: [{ field: "total", label: "总金额", width: 130 }] }
const chart = { id: "extra", type: "chart", title: "每日趋势", queryId: "q", chartType: "line", xField: "period", yField: "total" }
const current = workspaceDocumentSchema.parse({ version: 3, title: "日报", queries: [query], components: [table] })

async function run(component: object) {
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(input, options) {
            if (options.finishMode === "explanation") return unavailableExplanation(input, options)
            assert.ok(JSON.stringify(input).includes(sql))
            const { results } = input as MockContext
            if (!results.length) return toolCall("describe_workspace", {})
            if (results.at(-1)?.tool === "propose_workspace") return finishDraft(results.at(-1)!.ref)
            return toolCall("propose_workspace", { operations: [{ type: "component.add", component, beforeId: table.id, deriveFrom: table.id }] })
        },
    }))
    return assistant.turn(assistantInput({ current, datasourceIds: [id], instruction: "保留表格，在表格上面增加每日趋势折线图" }), turnOptions)
}

test("table addView keeps the original SQL, title and table configuration and inserts a chart at the requested position", async () => {
    const [result] = await run(chart)
    assert.ok(result?.kind === "draft", JSON.stringify(result))
    assert.deepEqual(result.document, workspaceDocumentSchema.parse({ ...current, components: [chart, table] }))
})

test("a second view preserves the original query and must bind the same source and table", () => {
    const accept = (components: object[], queries: object[] = current.queries) => {
        const result = workspaceDocumentSchema.parse({ ...current, components, queries })
        const source = current.components[0]
        const view = result.components.find(c => c.type === "chart")
        return source?.type === "table" && view && matchesTableView(source, current.queries[0]!, view, current, result)
    }
    assert.ok(accept([chart, table]))
    assert.ok(accept([table, { ...chart, title: "另一个标题", chartType: "bar" }]))
    assert.ok(accept([{ ...chart, queryId: "other" }, table], [query, { ...query, id: "other" }]))
    assert.ok(!accept([{ ...chart, queryId: "other" }, table], [query, { ...query, id: "other", datasourceId: randomUUID() }]))
    const nested = workspaceDocumentSchema.parse({
        version: 3, title: "关联表", queries: [
            { id: "parent", datasourceId: id, table: "customers", identity: "id", fields: ["id"], operation: { id: "data.query", version: 2 } as const, sql: "SELECT id FROM customers" },
            {
                id: "child",
                datasourceId: id,
                table: "orders",
                fields: ["customer_id", "amount"],
                operation: { id: "data.query", version: 2 } as const,
                sql: "SELECT customer_id, amount FROM orders",
            },
        ],
        components: [
            { id: "parent", type: "table", queryId: "parent", title: "客户" },
            { id: table.id, type: "table", queryId: "child", title: "订单", rowsFrom: {
                componentId: "parent", keyField: "id", childField: "customer_id", keyType: "integer",
                relationId: randomUUID(), mappingFingerprint: "a".repeat(43),
            } },
        ],
    })
    const related = nested.components[1]!
    assert.ok(related.type === "table" && related.rowsFrom)
    assert.ok(!matchesTableView(related, nested.queries[1]!, workspaceDocumentSchema.parse({ ...current, components: [chart] }).components.find(c => c.type === "chart")!, nested, current))
})

test("table addView requires explicit axes bound to the retained SQL output", async () => {
    for (const invalid of [{ ...chart, yField: undefined }, { ...chart, yField: "amount" }, { ...chart, xField: "day" }]) {
        assertClarification(await run(invalid))
    }
})

test("identical charts inherit only the fixed range belonging to their explicit source", () => {
    const from = (id: string, day: string) => ({
        ...chart, id, period: { field: "period", range: { type: "fixed", from: day, to: day } },
    })
    const first = from("first", "2025-01-10")
    const second = from("second", "2025-01-15")
    const document = workspaceDocumentSchema.parse({ ...current, components: [first, second] })
    const add = (id: string, deriveFrom?: string) => ({ type: "component.add",
        ...(deriveFrom && { deriveFrom }), component: { ...chart, id, period: { field: "period", range: { type: "fixed" } } } })
    const operations = [add("b", second.id), add("unrelated"), add("a", first.id)]
    const { proposal, origin, issues } = separatePointDetails({ mode: "operations", candidate: { operations } }, document)
    assert.deepEqual(issues, [])
    assert.ok(origin)
    const result = restoreViewRanges(document, proposal.candidate, origin)
    assert.partialDeepStrictEqual(result, { operations: [
        { component: { period: second.period } }, operations[1], { component: { period: first.period } },
    ] })
    assert.deepEqual(operations[1]?.component.period.range, { type: "fixed" })
})
