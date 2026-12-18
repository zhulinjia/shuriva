import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { describeForModel, prepareEditor } from "../../server/ai/candidates.js"
import { unconfirmedChartValues } from "../../server/ai/chart-config.js"
import { displayScope } from "../../server/ai/display-scope.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { assistantInput, scriptedDraft, toolCall, turnOptions, type MockContext } from "../fixtures/assistant-input.js"

const id = randomUUID()
const source = {
    getPublic: () => ({ id, name: "独立验收", engine: "sqlite" as const }),
    isScopeCurrent: () => true,
    describe: async () => ({
        preferences: emptyDatasourcePreferences(), warnings: [],
        tables: [{ name: "orders", columns: [{ name: "amount", type: "INTEGER" }, { name: "qty", type: "INTEGER" }] }],
    }),
}
const query = { id: "q", datasourceId: id, table: "orders", fields: ["amount", "qty"] }
const kpi = { target: 913471, baseline: 831257, warning: { operator: "lt", value: 721367 } }
const privateValues = /913,?471|831,?257|721,?367/
const metric = { type: "metric", id: "sales", title: "金额", queryId: "q", field: "amount", kpi }
const count = { type: "count", id: "total", title: "笔数", queryId: "q", kpi }
const table = { type: "table", id: "list", title: "记录", queryId: "q", panel: { id: "rows", title: "明细", mode: "drawer" } }
const current = workspaceDocumentSchema.parse({ version: 2, title: "指标", queries: [query], components: [metric, count, table] })
const task = { current, datasourceIds: [id], instruction: "将基准值改为 25" }

test("history redaction independently protects metric and count settings even outside the selected table", () => {
    for (const component of [metric, count]) {
        const full = workspaceDocumentSchema.parse({ ...current, components: [component, table] })
        const { project } = displayScope(undefined, undefined, full)
        for (const text of ["目标线 913,471", "基准 831257", "预警 ７２１，３６７"]) {
            assert.equal(project(text), undefined)
        }
        assert.equal(project("把明细改成抽屉"), "把明细改成抽屉")
    }
})

test("KPI projection hides saved values and a full replacement retains thresholds without modifying the original", async () => {
    const snapshot = structuredClone(current)
    const visible = describeForModel(current)
    assert.doesNotMatch(JSON.stringify(visible), privateValues)
    assert.equal(Object.hasOwn(visible.components[0]!, "kpi"), false)
    assert.equal(Object.hasOwn(visible.components[1]!, "kpi"), false)
    const replacement = await scriptedDraft(source, { ...task, instruction: "金额标题改为销售额" }, "replace", context => {
        assert.doesNotMatch(JSON.stringify(context), privateValues)
        const projected = context as typeof visible
        return { ...projected, components: projected.components.map(c => c.id === "sales" ? { ...c, title: "销售额" } : c) }
    })
    assert.deepEqual(replacement, { ...current, components: [{ ...metric, title: "销售额" }, count, table] })
    assert.deepEqual(current, snapshot)
})

test("incremental metric edits retain private settings without sending them through planning or previous instructions", async () => {
    const assistant = new WorkspaceAssistant(source, () => ({
        async planEdit(input) {
            assert.doesNotMatch(JSON.stringify(input), privateValues)
            return toolCall("plan_workspace", { actions: [{ kind: "update", targetId: metric.id, aspect: "presentation" }] })
        },
        async request(input) {
            assert.doesNotMatch(JSON.stringify(input), privateValues)
            if (!(input as MockContext).results.length) return toolCall("describe_workspace", {})
            return toolCall("propose_workspace", { mode: "operations", candidate: { operations: [
                { type: "component.update", componentId: metric.id, changes: { kpi: { baseline: 25 } } },
            ] } })
        },
    }))
    const [block] = await assistant.turn({
        ...assistantInput(task), continuation: { previousInstruction: "目标 913,471，基准 831,257，预警 721,367" },
    }, turnOptions)
    assert.ok(block?.kind === "draft")
    assert.deepEqual(block.document.components, [{ ...metric, kpi: { ...metric.kpi, baseline: 25 } }, count, table])
})

test("a selected count accepts a partial KPI update or explicit removal and never exposes other components", async () => {
    const selected = { ...task, targetComponentId: count.id }
    const result = await scriptedDraft(source, selected, "count", context => {
        assert.doesNotMatch(JSON.stringify(context), privateValues)
        assert.doesNotMatch(JSON.stringify(context), /金额|明细/)
        return { kpi: { baseline: 25 } }
    })
    assert.deepEqual(result.components, [metric, { ...count, kpi: { ...kpi, baseline: 25 } }, table])
    const removed = await scriptedDraft(source, { ...selected, instruction: "清空指标设置" }, "count", () => ({ kpi: null }))
    assert.deepEqual(removed.components, [metric, { type: "count", id: "total", title: "笔数", queryId: "q" }, table])
})

test("a misclassified chart analysis can be replanned once into a single verified count KPI", async () => {
    let steps = 0
    const assistant = new WorkspaceAssistant(source, () => ({
        async planEdit(input) {
            assert.doesNotMatch(JSON.stringify(input), privateValues)
            if (steps++) assert.equal((input as { invalidPlan?: string }).invalidPlan, "chart_analysis_only")
            return toolCall("plan_workspace", { actions: [{ kind: "update", targetId: "total",
                aspect: steps === 1 ? "analysis" : "presentation" }] })
        },
        async request() {
            return toolCall("propose_workspace", { mode: "count", candidate: { title: "笔数", kpi: { baseline: 25 } } })
        },
    }))
    const [block] = await assistant.turn(assistantInput(task), turnOptions)
    assert.equal(steps, 2)
    assert.ok(block?.kind === "draft")
    assert.deepEqual(block.document.components, [metric, { ...count, kpi: { ...kpi, baseline: 25 } }, table])
})

test("repeating the same KPI baseline is a successful no-op with no new draft", async () => {
    const assistant = new WorkspaceAssistant(source, () => ({
        async planEdit() {
            return toolCall("plan_workspace", { actions: [{ kind: "update", targetId: metric.id, aspect: "presentation" }] })
        },
        async request() {
            return toolCall("propose_workspace", { mode: "operations", candidate: { operations: [
                { type: "component.update", componentId: metric.id, changes: { kpi: { baseline: kpi.baseline } } },
            ] } })
        },
    }))
    const [block] = await assistant.turn(assistantInput({ ...task, instruction: "还是用基准值 831257" }), turnOptions)
    assert.ok(block?.kind === "text" && block.text.includes("未重复保存"))
})

test("invented KPI values prompt for evidence on both full-workspace and targeted count edits", async () => {
    for (const settings of [{ target: 25 }, { baseline: 25 }, { warning: { operator: "gt", value: 25 } }]) {
        for (const targeted of [true, false]) {
            const assistant = new WorkspaceAssistant(source, () => ({
                async request() {
                    return toolCall("propose_workspace", targeted ? { mode: "count", candidate: { kpi: settings } } : {
                        mode: "operations", candidate: { operations: [
                            { type: "component.update", componentId: metric.id, changes: { kpi: settings } },
                        ] },
                    })
                },
            }))
            const [block] = await assistant.turn(assistantInput({
                ...task, instruction: "优化指标卡，保留最近 25 天", targetComponentId: targeted ? count.id : undefined,
            }), turnOptions)
            assert.ok(block?.kind === "question")
            assert.match(block.text, /目标值|基准值|预警值/)
            assert.doesNotMatch(block.text, privateValues)
        }
    }
})

test("multiple cards cannot borrow the first named target, baseline or warning", () => {
    const config = (second: number) => workspaceDocumentSchema.parse({ ...current, components: [
        { ...metric, title: "金额", kpi: { target: 100, baseline: 80, warning: { operator: "gt", value: 110 } } },
        { ...metric, id: "score", field: "qty", title: "积分", kpi: { target: second, baseline: 120, warning: { operator: "lt", value: 60 } } },
    ] })
    const request = { instruction: "金额目标100，积分目标200，金额基准80，积分基准120，金额高于110预警，积分低于60预警" }
    assert.equal(unconfirmedChartValues(config(200), null, request), undefined)
    assert.deepEqual(unconfirmedChartValues(config(100), null, request)?.path, ["components", 1, "kpi", "target"])
})

test("retained KPI evidence is bound to the original field, source, count filters and warning direction", () => {
    const request = { instruction: "调整展示" }
    assert.equal(unconfirmedChartValues(current, current, request), undefined)
    const changed = [
        { ...current, components: [{ ...metric, field: "qty" }, count, table] },
        { ...current, queries: [{ ...query, datasourceId: randomUUID() }] },
        { ...current, components: [metric, { ...count, filters: [{ field: "qty", operator: "eq", value: 1 }] }, table] },
        { ...current, components: [metric, { ...count, kpi: { ...kpi, warning: { ...kpi.warning, operator: "gt" } } }, table] },
    ]
    for (const input of changed) {
        const issue = unconfirmedChartValues(workspaceDocumentSchema.parse(input), current, request)
        assert.equal(issue?.code, "unconfirmed_query_value")
        assert.equal(issue.path[2], "kpi")
    }
})

test("single-table AI scope isolates cards from other tables and rejects retired panel links", () => {
    assert.equal(workspaceDocumentSchema.safeParse({ ...current, components: [
        { ...metric, kpi: { ...kpi, openPanel: "rows" } }, count, table,
    ] }).success, false)
    const selection = { sourceId: id, tableName: query.table }
    const local = prepareEditor(assistantInput(task).editor, selection)
    assert.deepEqual(local.original, current)
    const mixed = workspaceDocumentSchema.parse({
        ...current, queries: [query, { ...query, id: "other", table: "other_orders" }],
        components: [metric, count, { ...table, queryId: "other" }],
    })
    const editor = assistantInput({ ...task, current: mixed }).editor
    assert.deepEqual(prepareEditor(editor, selection).original?.components.map(c => c.id), ["sales", "total"])
    const other = prepareEditor(editor, { ...selection, tableName: "other_orders" })
    assert.deepEqual(other.original?.components.map(c => c.id), ["list"])
    assert.doesNotMatch(JSON.stringify(other.protectedDraft.current), privateValues)
})
