import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { workspaceV2DocumentSchema } from "../../shared/schemas/workspace.js"
import { availableEdits, supportsEdit, type EditCapability } from "../../shared/schemas/workspace-blocks/capabilities.js"

const datasourceId = randomUUID()
const rows = { id: "members", table: "members", datasourceId, fields: ["id", "region"] }
const table = { id: "list", type: "table", title: "会员", queryId: rows.id }
const groups = {
    ...rows, id: "regions", fields: ["region", "total"], groupBy: ["region"],
    aggregates: [{ fn: "count", field: "id", as: "total" }],
}
const chart = {
    id: "regionChart", type: "chart", title: "地区人数", chartType: "bar",
    queryId: groups.id, xField: "region", yField: "total",
}

function check(document: ReturnType<typeof workspaceV2DocumentSchema.parse>, id: string,
    expected: Partial<Record<EditCapability, boolean>>) {
    const component = document.components.find(item => item.id === id)
    assert.ok(component)
    const edits = availableEdits(document.components, document)[id]
    assert.ok(edits)
    for (const operation of Object.keys(expected) as EditCapability[]) {
        assert.equal(edits.includes(operation), expected[operation], `availableEdits: ${id}.${operation}`)
        assert.equal(supportsEdit(component, operation, document), expected[operation], `supportsEdit: ${id}.${operation}`)
    }
}

test("ordinary and aggregated tables advertise edits for their own query shape", () => {
    const summary = { ...table, id: "summary", title: "地区汇总", queryId: groups.id }
    const document = workspaceV2DocumentSchema.parse({
        version: 2, title: "会员", queries: [rows, groups], components: [summary, table],
    })
    check(document, table.id, { addRowDetail: true, appendFields: true, form: true })
    check(document, summary.id, { addRowDetail: false, appendFields: false, form: false, columns: true })
})

test("a related child table and a row detail expose only their supported interactions", () => {
    const orders = { id: "orders", table: "orders", datasourceId, fields: ["id", "memberId"] }
    const child = {
        ...table, id: "child", title: "关联订单", queryId: orders.id,
        rowsFrom: {
            componentId: table.id, relationId: randomUUID(), keyField: "id", childField: "memberId",
            keyType: "integer", mappingFingerprint: "b".repeat(43),
        },
    }
    const detail = {
        id: "detail", type: "detail", title: "会员详情", queryId: rows.id,
        rowFrom: { componentId: table.id, keyField: "id" },
    }
    const document = workspaceV2DocumentSchema.parse({
        version: 2, title: "会员与订单", queries: [rows, orders], components: [table, child, detail],
    })
    check(document, child.id, { form: false, appendFields: false, addView: false, addRowDetail: false, columns: true })
    check(document, detail.id, { move: false, resize: false, panel: false, pageFilters: false, sections: true })
})

test("chart capabilities distinguish a grouped category, a time axis and a scripted metric", () => {
    const days = {
        ...groups, id: "days", fields: ["day", "total"], groupBy: ["day"],
        timeBucket: { field: "createdAt", unit: "day", as: "day" },
    }
    const daily = { ...chart, id: "daily", title: "每日人数", queryId: days.id, xField: "day" }
    const scripted = {
        ...chart, id: "scripted", title: "显示脚本",
        transforms: [{
            version: 1, kind: "browser-js", id: randomUUID(), target: "total", scope: "value", output: "number",
            digest: "d".repeat(43), bindingFingerprint: "f".repeat(43),
        }],
    }
    const document = workspaceV2DocumentSchema.parse({
        version: 2, title: "会员分析", queries: [rows, groups, days], components: [table, chart, daily, scripted],
    })
    check(document, chart.id, { links: true, time: false, analysis: true })
    check(document, daily.id, { time: true })
    check(document, scripted.id, { analysis: false, appearance: true })
})
