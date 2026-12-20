import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { unconfirmedChartValues } from "../../server/ai/chart-config.js"
import { confirmedThreshold } from "../../server/ai/chart-thresholds.js"
import { preflightEdit } from "../../server/ai/edit-preflight.js"
import { matchesPlan } from "../../server/ai/edit-result.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { prepareWorkspaceEdit } from "../../server/ai/workspace-edit.js"
import { describeVersionChanges } from "../../server/workspaces/version-changes.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { assistantInput, scriptedDraft, toolCall, turnOptions, type MockContext } from "../fixtures/assistant-input.js"

const id = randomUUID()
const source = {
    getPublic: () => ({ id, name: "test", engine: "sqlite" as const }),
    isScopeCurrent: () => true,
    describe: async () => ({
        preferences: emptyDatasourcePreferences(), warnings: [],
        tables: [{ name: "data", columns: [
            { name: "created", type: "DATETIME" }, { name: "amount", type: "INTEGER" }, { name: "user", type: "INTEGER" },
        ] }],
    }),
}
const query = {
    id: "q", datasourceId: id, table: "data", fields: ["day", "total"],
    timeBucket: { field: "created", as: "day", unit: "day" }, groupBy: ["day"],
    aggregates: [{ field: "amount", fn: "sum", as: "total" }], orderBy: { field: "day", direction: "asc" },
}
const chart = {
    id: "trend", title: "销售", type: "chart", chartType: "line", queryId: "q", xField: "day", yField: "total",
    time: { range: { type: "rolling", unit: "day", count: 30 }, unit: "day", fill: "zero" },
}
const analysis = { target: 923456.75, warning: 812345.25, summary: true }
const privateValues = /923,?456|812,?345/
const original = workspaceDocumentSchema.parse({
    version: 2, title: "销售", queries: [query], components: [{ ...chart, analysis }],
})
const task = { datasourceIds: [id], current: original, instruction: "改为近90天，与上年同期对比，加7天移动平均，显示累计和异常标记" }
const action = { kind: "update", aspect: "analysis", targetId: "trend" } as const
const patch = (analysis: unknown, time?: object) => ({
    operations: [{ type: "component.update", componentId: "trend", changes: { analysis, ...(time && { time }) } }],
})

test("multiple local chart edits require exactly the planned aspects on the same component", async () => {
    const changes = { time: { unit: "week" }, appearance: { legend: false } }
    const time = { ...action, aspect: "time" } as const
    const style = { ...action, aspect: "appearance" } as const
    const actions = [time, style]
    const assistant = new WorkspaceAssistant(source, () => ({
        async planEdit() { return toolCall("plan_workspace", { actions }) },
        async request() {
            return toolCall("propose_workspace", { mode: "operations", candidate: {
                operations: [{ type: "component.update", componentId: "trend", changes }],
            } })
        },
    }))
    const [block] = await assistant.turn(assistantInput({ ...task, instruction: "改为按周显示，隐藏图例" }), turnOptions)
    assert.ok(block?.kind === "draft")
    const updated = { ...chart, time: { ...chart.time, ...changes.time }, appearance: changes.appearance, analysis }
    assert.deepEqual(block.document, { ...original, components: [updated] })
    assert.ok(matchesPlan(original, block.document, { actions: [style, time] }))
    assert.ok(!matchesPlan(original, block.document, { actions: [...actions, action] }))
    assert.ok(!matchesPlan(original, block.document, { actions: [style] }))
    assert.ok(preflightEdit(original, { actions: [style, style] }))
    for (const extra of [{ title: "其他标题" }, { valueFormat: { format: "number" } }, { chartType: "area" },
        { analysis: { ...analysis, movingAverage: 7 } }, { appearance: undefined }]) {
        const next = workspaceDocumentSchema.parse({ ...original, components: [{ ...updated, ...extra }] })
        assert.ok(!matchesPlan(original, next, { actions }))
    }
    const retimed = workspaceDocumentSchema.parse({ ...original, components: [updated], queries: [{ ...query, limit: 20 }] })
    assert.ok(!matchesPlan(original, retimed, { actions }))
    const full = workspaceDocumentSchema.parse({ ...original, components: [{
        ...updated, chartType: "bar", analysis: { ...analysis, movingAverage: 7 },
    }, { ...chart, id: "peer" }] })
    const paired = workspaceDocumentSchema.parse({ ...original, components: [...original.components, { ...chart, id: "peer" }] })
    const combined = [...actions, action,
        { kind: "changeView", targetId: "trend", chartType: "bar" } as const]
    assert.equal(preflightEdit(paired, { actions: combined }), undefined)
    assert.ok(matchesPlan(paired, full, { actions: combined }))
})

test("threshold evidence converts exact display amounts and rejects mismatched or ambiguous units", async () => {
    const cents = { format: "currency", currency: "CNY", scale: "cents" } as const
    const current = workspaceDocumentSchema.parse({ ...original, components: [{ ...chart, valueFormat: cents }] })
    const submit = async (instruction: string, target: number) => {
        const assistant = new WorkspaceAssistant(source, () => ({
            async planEdit() { return toolCall("plan_workspace", { actions: [action] }) },
            async request() { return toolCall("propose_workspace", { mode: "operations", candidate: patch({ target }) }) },
        }))
        return (await assistant.turn(assistantInput({ ...task, instruction, current }), turnOptions))[0]
    }
    const converted = await submit("目标线设为100元", 10000)
    assert.ok(converted?.kind === "draft")
    assert.deepEqual(converted.document.components[0], { ...chart, valueFormat: cents, analysis: { target: 10000 } })
    assert.equal((await submit("目标线设为100元", 100))?.kind, "question")
    assert.equal((await submit("目标线设为100", 100))?.kind, "question")
    assert.equal((await submit("目标线原值设为100", 100))?.kind, "draft")
    for (const [instruction, format, expected, incorrect] of [
        ["预警线 0.29 元", cents, 29, 0.29],
        ["预警线 -1,000 分", cents, -1000, -100000],
        ["预警线 2.6 万元", { format: "currency", scale: "wan" }, 26000, 2.6],
        ["预警值 2 万", { format: "number", scale: "wan" }, 20000, 2],
        ["预警值 50%", { format: "percent" }, 0.5, 50],
        ["预警值 50 %", { format: "percent", scale: "percent" }, 50, 0.5],
        ["预警值原始值 .5", { format: "percent" }, 0.5, 50],
    ] as const) {
        assert.ok(confirmedThreshold({ instruction }, "warning", expected, format), instruction)
        assert.ok(!confirmedThreshold({ instruction }, "warning", incorrect, format), instruction)
    }
    for (const instruction of ["目标线 100 美元", "目标线 100%", "目标线 100 分钟", "目标线 100万亿", "目标线 100 天"]) {
        assert.ok(!confirmedThreshold({ instruction }, "target", 100, cents))
    }
    assert.ok(!confirmedThreshold({ instruction: "目标线 100 元" }, "target", 100, { format: "currency", currency: "USD" }))
    assert.ok(!confirmedThreshold({ instruction: "目标线 100 元" }, "target", 100))
    assert.ok(confirmedThreshold({ instruction: "原值 100", goal: "加一条目标线" }, "target", 100, cents))
    assert.ok(confirmedThreshold({ instruction: "1元", goal: "加一条目标线" }, "target", 100, cents))
})

test("comparison and date edits compose without disclosing saved thresholds or changing query scope", async () => {
    const changes = { comparison: "year", movingAverage: 7, cumulative: true, anomaly: true }
    const assistant = new WorkspaceAssistant(source, () => ({
        async planEdit(input) {
            assert.doesNotMatch(JSON.stringify(input), privateValues)
            return toolCall("plan_workspace", { actions: [action, { ...action, aspect: "time" }] })
        },
        async request(input) {
            assert.doesNotMatch(JSON.stringify(input), privateValues)
            const { results } = input as MockContext
            if (!results.length) return toolCall("describe_workspace", {})
            assert.match(JSON.stringify(results), /"summary":true/)
            return toolCall("propose_workspace", { mode: "operations", candidate: patch(changes, { range: { type: "rolling", unit: "day", count: 90 } }) })
        },
    }))
    const [block] = await assistant.turn({ ...assistantInput(task), continuation: {
        previousInstruction: "目标线 923,456.75，预警线 812,345.25",
    } }, turnOptions)
    assert.ok(block?.kind === "draft")
    assert.deepEqual(block.document, { ...original, components: [
        { ...chart, analysis: { ...analysis, ...changes }, time: { ...chart.time, range: { type: "rolling", unit: "day", count: 90 } } },
    ] })
    const report = describeVersionChanges(original, block.document).join(" ")
    assert.match(report, /上年同期/)
    assert.match(report, /累计、移动平均、异常标记/)
    assert.doesNotMatch(report, privateValues)
    assert.deepEqual(original.components[0], { ...chart, analysis })
    assert.ok(!matchesPlan(original, block.document, { actions: [action] }))
    assert.ok(!matchesPlan(original, block.document, { actions: [{ ...action, aspect: "time" }] }))
})

test("replacements and copied views retain private values, partial and full clears work independently", async () => {
    const replaced = await scriptedDraft(source, task, "replace", (visible) => {
        assert.doesNotMatch(JSON.stringify(visible), privateValues)
        const document = visible as typeof original
        const component = document.components[0]!
        assert.ok(component.type === "chart")
        component.analysis = { comparison: "previous" }
        return document
    })
    assert.deepEqual(replaced.components[0], { ...chart, analysis: { ...analysis, comparison: "previous" } })
    assert.match(describeVersionChanges(original, replaced).join(" "), /上一周期/)
    const assistant = new WorkspaceAssistant(source, () => ({
        async planEdit(input) {
            assert.doesNotMatch(JSON.stringify(input), privateValues)
            return toolCall("plan_workspace", { actions: [{ kind: "addView", targetId: "trend", chartType: "bar" }] })
        },
        async request() { throw Error("Expected a local view edit") },
    }))
    const [block] = await assistant.turn(assistantInput({ ...task, instruction: "另外增加柱状图" }), turnOptions)
    assert.ok(block?.kind === "draft")
    const copy = block.document.components[1]
    assert.ok(copy?.type === "chart")
    assert.deepEqual(copy.analysis, analysis)
    const cleared = prepareWorkspaceEdit(original, patch({ target: null }))
    assert.deepEqual(cleared?.document.components[0], { ...chart, analysis: { warning: analysis.warning, summary: true } })
    const reset = prepareWorkspaceEdit(original, patch(null))
    assert.ok(reset)
    assert.deepEqual(reset.document.components[0], chart)
    assert.deepEqual(describeVersionChanges(original, reset.document), ["「销售」调整了汇总、目标线、预警线"])
    assert.ok(matchesPlan(original, reset.document, { actions: [action] }))
})

test("new and edited thresholds require a user-specified number for that particular line", async () => {
    const settings = { target: 1234.5, warning: -10.25, top: 10, share: true }
    const instruction = "显示销售前 10 天及占比，目标线设为 1,234.5，预警值为 -10.25"
    const document = { version: 2, title: "销售", queries: [query], components: [{ ...chart, analysis: settings }] }
    const created = await scriptedDraft(source, { datasourceIds: [id], instruction }, "create", () => document, "data")
    assert.deepEqual(created, workspaceDocumentSchema.parse(document))
    const zero = await scriptedDraft(source, { ...task, instruction: "预警线改为 0" }, "operations", () => patch({ warning: 0 }))
    assert.deepEqual(zero.components[0], { ...chart, analysis: { ...analysis, warning: 0 } })
    for (const [instruction, settings] of [
        ["近 30 天，设置目标线", { target: 30 }],
        ["7日移动平均，加预警线", { warning: 7 }],
        ["目标 15，预警 20", { target: 20, warning: 15 }],
        ["取消目标 9", { target: 9 }],
    ] as const) {
        const assistant = new WorkspaceAssistant(source, () => ({
            async request() {
                return toolCall("propose_workspace", { mode: "operations", candidate: patch(settings) })
            },
        }))
        const [block] = await assistant.turn(assistantInput({ ...task, instruction }), turnOptions)
        assert.ok(block?.kind === "question")
        assert.match(block.text, /目标值|预警值/)
        assert.doesNotMatch(block.text, privateValues)
    }
    assert.ok(confirmedThreshold({ instruction: "50", goal: "加一条预警线" }, "warning", 50))
    assert.ok(!confirmedThreshold({ instruction: "50", goal: "加目标和预警线" }, "warning", 50))
    const newMetric = workspaceDocumentSchema.parse({ ...original, queries: [{
        ...query, aggregates: [{ field: "user", fn: "countDistinct", as: "total" }],
    }] })
    const issue = unconfirmedChartValues(newMetric, original, { instruction: "改统计用户数" })
    assert.deepEqual(issue?.path, ["components", 0, "analysis", "target"])
    assert.doesNotMatch(JSON.stringify(issue), privateValues)
})

test("analysis patches reject invalid limits, incompatible marks and non-additive metrics", () => {
    function accepted(document: typeof original, settings: object, time?: object) {
        const edit = prepareWorkspaceEdit(document, patch(settings, time))
        return !!edit && workspaceDocumentSchema.safeParse(edit.document).success
    }
    for (const bad of [{}, { movingAverage: 1 }, { movingAverage: 91 }, { top: 0 }, { top: 101 }, { summary: 1 },
        { comparison: "month" }, { target: "100" }, { top: 2, movingAverage: 3 }, { top: 5, comparison: "previous" }]) {
        assert.ok(!accepted(original, bad))
    }
    assert.ok(!accepted(original, { comparison: "year" }, { range: null }))
    for (const comparison of ["previous", "year"]) {
        assert.ok(accepted(original, { comparison }, { unit: "hour" }))
        assert.ok(accepted(original, { comparison }, { unit: "hour", range: { type: "rolling", unit: "minute", count: 90 } }))
        assert.ok(!accepted(original, { comparison }, { unit: "hour", anchor: 1 }))
    }
    for (const fn of ["avg", "countDistinct"]) {
        const nonAdditive = workspaceDocumentSchema.parse({ ...original, queries: [{
            ...query, aggregates: [{ field: "amount", as: "total", fn }],
        }] })
        for (const settings of [{ cumulative: true }, { share: true }]) {
            assert.ok(!accepted(nonAdditive, settings))
        }
    }
    for (const chartType of ["horizontalBar", "pie", "donut"]) {
        const other = workspaceDocumentSchema.parse({ ...original, components: [{ ...chart, chartType }] })
        assert.ok(!accepted(other, { movingAverage: 5 }))
    }
})
