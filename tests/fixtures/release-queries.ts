import assert from "node:assert/strict"
import type { DatasourceService } from "../../server/datasources/service.js"
import { executeWorkspaceComponent } from "../../server/workspaces/runtime.js"
import { workspaceDocumentSchema, type WorkspaceDocument, type WorkspaceQuery } from "../../shared/schemas/workspace.js"
import type { workspaceAggregateFunctions } from "../../shared/schemas/workspace-query.js"
import type { ReleaseCase } from "../release-cases.js"
import type { ReleaseDataset } from "./release-data.js"
import { sqlFields } from "./release-sql.js"

type ReadSpec = {
    category: "lookup" | "filter" | "aggregate" | "relation" | "component"
    request: string
    test: string
    query: Partial<WorkspaceQuery> & { fields: string[] }
    projection?: string
    tail?: string
    sorted?: boolean
    chart?: "bar" | "line"
}

function lookups(d: ReleaseDataset): ReadSpec[] {
    const { code, status, amount, owner } = d
    return [
        { category: "lookup", request: `以表格列出所有编号、状态和金额`, test: `逐条展示编号、状态与金额三列`,
            query: { fields: [code, status, amount] } },
        { category: "lookup", request: "精确查编号 A01，只显示编号和金额", test: "我要 A01 本身，别带出前缀相同的其他记录，保留编号和金额",
            query: { fields: [code, amount], filters: [{ field: code, operator: "eq", value: "A01" }] }, tail: `AND ${code}='A01'` },
        { category: "lookup", request: "列出所有归属人员编号，每人只出现一次", test: "给我一张去重后的归属人员编号表，一列即可",
            query: { fields: [owner], distinct: true }, projection: "DISTINCT " + owner },
        { category: "lookup", request: "编号恰好是 Z00 的记录，只要编号和状态", test: "用 Z00 做完整编号匹配，结果保留编号、状态",
            query: { fields: [code, status], filters: [{ field: code, operator: "eq", value: "Z00" }] }, tail: `AND ${code}='Z00'` },
        { category: "lookup", request: "按编号从大到小列出全部编号和开始日期 opened_on", test: "列两列，编号、opened_on，按编号降序",
            query: { fields: [code, "opened_on"], orderBy: { field: code, direction: "desc" } }, tail: `ORDER BY ${code} DESC`, sorted: true },
    ]
}

function filters(d: ReleaseDataset): ReadSpec[] {
    const { code, amount, status, factor } = d
    const fields = [code, amount]
    const min = 5 * factor
    const max = 10 * factor
    return [
        { category: "filter", request: `金额至少 ${min}，按金额降序展示编号和金额`, test: `不低于 ${min} 的按金额由高到低排好，仅编号与金额`,
            query: { fields, filters: [{ field: amount, operator: "gte", value: min }], orderBy: { field: amount, direction: "desc" } },
            tail: `AND ${amount} >= ${min} ORDER BY ${amount} DESC`, sorted: true },
        { category: "filter", request: "金额为零的编号和金额", test: "只要金额正好为 0 的记录，列出编号、金额",
            query: { fields, filters: [{ field: amount, operator: "eq", value: 0 }] }, tail: `AND ${amount}=0` },
        { category: "filter", request: `只看状态 ok 且金额低于 ${max} 的编号和金额`, test: `限定 ok，再挑出不足 ${max} 的，给出编号与金额`,
            query: { fields, filters: [{ field: status, operator: "eq", value: "ok" }, { field: amount, operator: "lt", value: max }] },
            tail: `AND ${status}='ok' AND ${amount}<${max}` },
        { category: "filter", request: "按金额从高到低取前两条，只显示编号和金额", test: "按金额降序的榜首与次席，显示编号、金额即可",
            query: { fields, orderBy: { field: amount, direction: "desc" }, limit: 2 }, tail: `ORDER BY ${amount} DESC LIMIT 2`, sorted: true },
    ]
}

function relations(d: ReleaseDataset): ReadSpec[] {
    const { code, amount, status, name, relationId } = d
    function joined(field: string) {
        return { relationId, fields: [{ field, as: "linked" }] }
    }
    return [
        { category: "relation", request: "关联归属人员，显示每条编号和姓名", test: "一行一个编号，旁边带上对应人员的姓名",
            query: { fields: [code, "linked"], lookup: joined(name) }, projection: code + "," + name },
        { category: "relation", request: "状态为 ok 的编号以及对应人员的 region", test: "只看 ok，把编号和所属人员所在地区 region 放在一起",
            query: { fields: [code, "linked"], lookup: joined("region"), filters: [{ field: status, operator: "eq", value: "ok" }] },
            projection: code + ",region", tail: `AND ${status}='ok'` },
        { category: "relation", request: "按金额降序显示编号、金额、关联人员姓名", test: "从大额到小额排，列出编号、金额和对应人员姓名",
            query: { fields: [code, amount, "linked"], lookup: joined(name), orderBy: { field: amount, direction: "desc" } },
            projection: [code, amount, name].join(","), tail: `ORDER BY ${amount} DESC`, sorted: true },
    ]
}

function aggregates(d: ReleaseDataset): ReadSpec[] {
    const { amount, status, owner, code } = d
    function grouped(group: string, fn: typeof workspaceAggregateFunctions[number], field: string,
        request: string, test: string, chart?: ReadSpec["chart"]): ReadSpec {
        const sql = fn === "countDistinct" ? `COUNT(DISTINCT ${field})` : `${fn}(${field})`
        return {
            category: chart ? "component" : "aggregate", request, test, chart,
            query: { groupBy: [group], fields: [group, "value"], aggregates: [{ fn, field, as: "value" }] },
            projection: group + "," + sql, tail: "GROUP BY " + group,
        }
    }
    return [
        grouped(status, "sum", amount, "按状态分组求金额总和", "各状态各有多少金额，分状态合计"),
        grouped(status, "countDistinct", owner, "按状态分别统计归属人员去重数", "各状态涉及多少不同的人员，以归属人员编号去重"),
        grouped(owner, "max", amount, "每个归属人员编号对应的最高金额", "以人员编号分组，算各自的金额峰值"),
        grouped(status, "count", amount, "分别统计每个状态中金额非空的笔数", "各状态里填写了金额的有几笔，零算，空值不算"),
        grouped(owner, "min", amount, "按归属人员编号求最低金额", "每人金额最小的一笔是多少，按人员编号分组"),
        grouped(status, "sum", amount, "用柱状图看各状态的金额合计", "柱状图横轴用状态，纵轴用总金额", "bar"),
        grouped(status, "count", code, "做各状态的笔数柱状图，按编号计数", "各状态各有几笔，拿编号计数画成柱形", "bar"),
        grouped("opened_on", "sum", amount, "按 opened_on 的日期做每日总金额折线图", "每天合计金额的折线趋势图，日期取 opened_on", "line"),
        grouped("opened_on", "countDistinct", owner, "按 opened_on 画每日归属人员去重数折线图", "每天有多少名不同的归属人员，按 opened_on 画折线", "line"),
    ]
}

function resultFields(d: ReleaseDataset, actual: WorkspaceQuery, expected: ReadSpec["query"]) {
    const measure = expected.aggregates?.[0]
    const link = expected.lookup
    const fields = [...expected.fields]
    // Empty or coincidentally identical result sets alone cannot identify the requested filter.
    const sql = actual.sql ? sqlFields(d, actual, expected) : undefined
    const filters = sql?.filters ?? actual.filters
    assert.equal(filters.length, expected.filters?.length ?? 0)
    for (const { field, operator, value } of expected.filters ?? []) {
        assert.ok(filters.some(f => f.field === field))
        assert.ok(filters.some(f => f.field === field && f.operator === operator))
        assert.ok(filters.some(f => f.field === field && f.operator === operator && f.value === value))
    }
    assert.equal(actual.offset, 0)
    if (sql) return sql.fields
    if (expected.orderBy) assert.deepEqual(actual.orderBy, expected.orderBy)
    if (expected.limit) assert.equal(actual.limit, expected.limit)
    if (measure) {
        const [metric] = actual.aggregates ?? []
        assert.equal(metric?.fn, measure.fn)
        assert.equal(metric?.field, measure.field)
        if (actual.timeBucket) {
            assert.equal(actual.timeBucket.field, fields[0])
            fields[0] = actual.timeBucket.as
        }
        assert.deepEqual(actual.groupBy, [fields[0]])
        fields[1] = metric!.as
    }
    if (link) {
        assert.equal(actual.lookup?.relationId, link.relationId)
        assert.equal(actual.lookup?.fields[0]?.field, link.fields[0]?.field)
        fields[fields.length - 1] = actual.lookup!.fields[0]!.as
    }
    assert.deepEqual([...actual.fields].sort(), [...fields].sort())
    return fields
}

export function readCases(sources: DatasourceService, d: ReleaseDataset): ReleaseCase[] {
    const specs = [...lookups(d), ...filters(d), ...relations(d), ...aggregates(d)]
    return specs.map((spec, index) => {
        const { category, query, chart } = spec
        const binding = { ...query, table: d.table, datasourceId: d.id, id: "q" }
        const component = chart
            ? { type: "chart", chartType: chart, xField: query.fields[0], yField: query.fields[1] }
            : { type: "table" }
        const reference = workspaceDocumentSchema.parse({
            version: 2, title: d.label, queries: [binding],
            components: [{ ...component, queryId: "q", id: "view", title: "结果" }],
        })
        const expected = d.expected(spec.projection ?? query.fields.join(","), spec.tail, !!query.lookup)
        const verify = async (document: WorkspaceDocument) => {
            assert.equal(document.components.length, 1)
            assert.equal(document.queries.length, 1)
            assert.ok(!document.actions?.length && !document.sqlActions && !document.apiActions)
            const [view] = document.components
            const [actual] = document.queries
            assert.ok(actual && actual.datasourceId === d.id && actual.table === d.table)
            assert.ok(view && (view.type === "table" || view.type === "chart") && view.queryId === actual.id)
            const fields = resultFields(d, actual, query)
            if (view.type === "chart") {
                assert.equal(view.chartType, chart)
                assert.deepEqual([view.xField, view.yField], fields)
                if (query.groupBy?.[0] === "opened_on") {
                    assert.equal(view.time?.unit ?? actual.timeBucket?.unit ?? "day", "day")
                    assert.equal(view.time?.range, undefined)
                }
            } else assert.ok(!chart)
            const rows = await executeWorkspaceComponent(sources, document, view.id)
            const values = rows.map(row => fields.map(key => row[key]))
            const comparable = (items: unknown[]) => spec.sorted ? items : items.map(row => JSON.stringify(row)).sort()
            assert.deepEqual(comparable(values), comparable(expected))
            d.assertUnchanged()
        }
        return {
            id: [category, d.table, index + 1].join("-"), category, holdout: d.holdout,
            input: {
                instruction: d.label + "业务，" + (d.holdout ? spec.test : spec.request)
                    + (chart ? "。只做这一张图。" : "。结果用一张表格展示。"),
                datasourceIds: [d.id],
            },
            async checkFixture() {
                await verify(reference)
                if (expected.length === 0) {
                    const wrong = structuredClone(reference)
                    wrong.queries[0]!.filters[0]!.value = "Z01"
                    await assert.rejects(verify(wrong), assert.AssertionError)
                }
            },
            verify,
        }
    })
}
