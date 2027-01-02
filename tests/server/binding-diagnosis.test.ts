import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { bindingKindSchema, queryOperation, workspaceDocumentSchema } from "../../shared/schemas/workspace.js"

const query = { id: "private_query", datasourceId: randomUUID(), operation: queryOperation, table: "tickets",
    fields: ["id", "name", "amount"], sql: "SELECT id, name, amount FROM tickets" }
const table = { id: "private_table", title: "列表", type: "table", queryId: query.id }
const chart = { id: "private_chart", title: "统计", type: "chart", queryId: query.id, chartType: "bar", xField: "name", yField: "amount" }
const detail = { id: "private_detail", title: "详情", type: "detail", queryId: query.id }
const document = { version: 3, title: "测试", queries: [query], components: [table] }

function issues(components: object[], queries = [query]) {
    const result = workspaceDocumentSchema.safeParse({ ...document, queries, components })
    assert.ok(!result.success)
    assert.doesNotMatch(JSON.stringify(result.error.issues), /private_/)
    return result.error.issues.map(issue => {
        assert.equal(issue.code, "custom")
        assert.equal(issue.params?.publicReason, issue.message)
        const kind = issue.params?.bindingKind
        return [kind === undefined ? undefined : bindingKindSchema.parse(kind), ...issue.path]
    })
}

test("binding failures distinguish the unused query from the component with an unknown reference", () => {
    assert.deepEqual(issues([{ ...table, queryId: "private_unknown" }]), [
        ["unknown_query", "components", 0, "queryId"],
        ["unused_query", "queries", 0],
    ])
})

test("query IDs must be unique across sources and only repeated declarations are flagged", () => {
    const other = { ...query, datasourceId: randomUUID() }
    assert.deepEqual(issues([table], [query, other, query]), [
        ["duplicate_query", "queries", 1, "id"],
        ["duplicate_query", "queries", 2, "id"],
    ])
    const id = "private_other"
    workspaceDocumentSchema.parse({ ...document, queries: [query, { ...other, id }],
        components: [table, chart, { ...detail, queryId: id }] })
})

test("missing outputs identify only the invalid metric, chart, table and detail fields", () => {
    assert.deepEqual(issues([
        { ...table, id: "private_metric", type: "metric", field: "private_metric_field" },
        { ...chart, xField: "private_x", yField: "private_y", series: [{ field: "id" }, { field: "private_series" }] },
        { ...table, columns: [{ field: "name", label: "名称" }, { field: "private_column", label: "数值" }] },
        { ...detail, sections: [{ title: "一", fields: [{ field: "id" }] },
            { title: "二", fields: [{ field: "name" }, { field: "private_section" }] }] },
    ]), [
        ["output_field", "components", 0, "field"],
        ["output_field", "components", 1, "xField"],
        ["output_field", "components", 1, "yField"],
        ["output_field", "components", 1, "series", 1, "field"],
        ["output_field", "components", 2, "columns", 1, "field"],
        ["output_field", "components", 3, "sections", 1, "fields", 1, "field"],
    ])
})

test("axis collisions do not guess a faulty axis or invent a series, repeated series name the conflicting entry", () => {
    assert.deepEqual(issues([{ ...chart, xField: chart.yField }]), [["chart_fields", "components", 0]])
    assert.deepEqual(issues([{ ...chart, series: [{ field: "id" }, { field: "id" }, { field: chart.yField }] }]), [
        ["chart_fields", "components", 0, "series", 1, "field"],
        ["chart_fields", "components", 0, "series", 2, "field"],
    ])
})

test("visibility, duplicate detail fields and grouping constraints remain separate from missing outputs", () => {
    assert.deepEqual(issues([
        { ...table, columns: query.fields.map(field => ({ field, hidden: true })) },
        { ...detail, sections: [{ title: "一", fields: [{ field: "id" }] }, { title: "二", fields: [{ field: "id" }] }] },
        { ...chart, splitBy: "id" },
    ]), [
        [undefined, "components", 0, "columns"],
        [undefined, "components", 1, "sections"],
        [undefined, "components", 2, "splitBy"],
    ])
})
