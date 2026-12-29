import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { publicAnalysis, validateRetainedValues } from "../../server/ai/chart-config.js"
import { preflightEdit } from "../../server/workspaces/editing/edit-preflight.js"
import { matchesEdit } from "../../server/workspaces/editing/operations.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { prepareWorkspaceEdit } from "../../server/workspaces/editing/workspace-edit.js"
import { describeVersionChanges } from "../../server/workspaces/version-changes.js"
import { fixturePrepareRead, fixtureSchema } from "../fixtures/assistant-input.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { assistantInput, scriptedDraft, toolCall, turnOptions, type MockContext } from "../fixtures/assistant-input.js"

const id = randomUUID()
const source = {
    getPublic: () => ({ id, name: "test", engine: "sqlite" as const }),
    isScopeCurrent: () => true,
    prepareRead: fixturePrepareRead,
    describe: async () => fixtureSchema({
        warnings: [],
        tables: [{ name: "data", columns: [
            { name: "created", type: "DATETIME" }, { name: "amount", type: "INTEGER" }, { name: "user", type: "INTEGER" },
        ] }],
    }),
}
const query = {
    id: "q",
    datasourceId: id,
    table: "data",
    fields: ["day", "total"],
    operation: { id: "data.query", version: 2 } as const,
    sql: "SELECT DATE(created) AS day, SUM(amount) AS total FROM data GROUP BY DATE(created) ORDER BY day ASC",
    timeAxis: { field: "created", as: "day", unit: "day" },
    annotations: { measures: [{ field: "amount", fn: "sum", as: "total" }], dimensions: ["day"] },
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

test("one planned aspect can lead to two verified local chart edits", async () => {
    const changes = { time: { unit: "week" }, appearance: { legend: false } }
    const time = { ...action, aspect: "time" } as const
    const style = { ...action, aspect: "appearance" } as const
    const actions = [style]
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
    const edit = prepareWorkspaceEdit(original, { operations: [{ type: "component.update", componentId: "trend", changes }] })
    assert.ok(edit && matchesEdit(original, block.document, edit.target))
    assert.ok(preflightEdit(original, { actions: [style, style] }))
    for (const extra of [{ title: "其他标题" }, { chartType: "area" },
        { analysis: { ...analysis, movingAverage: 7 } }, { appearance: undefined }]) {
        const next = workspaceDocumentSchema.parse({ ...original, components: [{ ...updated, ...extra }] })
        assert.ok(!matchesEdit(original, next, edit.target))
    }
    const retimed = workspaceDocumentSchema.parse({ ...original, components: [updated], queries: [{ ...query, limit: 20 }] })
    assert.ok(!matchesEdit(original, retimed, edit.target))
    const full = workspaceDocumentSchema.parse({ ...original, components: [{
        ...updated, chartType: "bar", analysis: { ...analysis, movingAverage: 7 },
    }, { ...chart, id: "peer" }] })
    const paired = workspaceDocumentSchema.parse({ ...original, components: [...original.components, { ...chart, id: "peer" }] })
    const combined = [...actions, time, action,
        { kind: "changeView", targetId: "trend", chartType: "bar" } as const]
    assert.equal(preflightEdit(paired, { actions: combined }), undefined)
    const expanded = prepareWorkspaceEdit(paired, { operations: [{ type: "component.update", componentId: "trend",
        changes: { ...changes, chartType: "bar", analysis: { movingAverage: 7 } } }] })
    assert.ok(expanded && matchesEdit(paired, full, expanded.target))
})

test("analysis uses the submitted raw values without a second currency or language conversion", async () => {
    const current = workspaceDocumentSchema.parse({ ...original, components: [{ ...chart, analysis }] })
    for (const instruction of ["目标定在一百元", "set the line to one hundred", "Cent yuans", "按上次说的金额"]) {
        const draft = await scriptedDraft(source, { ...task, current, instruction }, "operations", () => patch({ target: 10000 }))
        assert.deepEqual(draft.components[0], { ...current.components[0], analysis: { ...analysis, target: 10000 } })
    }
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
    const [block] = await assistant.turn(assistantInput(task), turnOptions)
    assert.ok(block?.kind === "draft")
    assert.deepEqual(block.document, { ...original, components: [
        { ...chart, analysis: { ...analysis, ...changes }, time: { ...chart.time, range: { type: "rolling", unit: "day", count: 90 } } },
    ] })
    const report = describeVersionChanges(original, block.document).join(" ")
    assert.match(report, /上年同期/)
    assert.match(report, /累计、移动平均、异常标记/)
    assert.doesNotMatch(report, privateValues)
    assert.deepEqual(original.components[0], { ...chart, analysis })
})

test("replacements and copied views retain private values, partial and full clears work independently", async () => {
    const replaced = await scriptedDraft(source, { ...task, instruction: "对比改为上一周期，保留其他设置" }, "replace", (visible) => {
        assert.doesNotMatch(JSON.stringify(visible), privateValues)
        const document = visible as typeof original
        const component = document.components[0]!
        assert.ok(component.type === "chart")
        component.analysis = { comparison: "previous" }
        return { ...document,queries:document.queries.map(({id})=>({id})) }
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
    assert.ok(matchesEdit(original, reset.document, reset.target))
})

test("new and edited thresholds follow the candidate while saved values stay bound to the original measure", async () => {
    const settings = { target: 1234.5, warning: -10.25, top: 10, share: true }
    const instruction = "显示销售前 10 天及占比，目标线设为 1,234.5，预警值为 -10.25"
    const document = { version: 2, title: "销售", queries: [query], components: [{ ...chart, analysis: settings }] }
    const created = await scriptedDraft(source, { datasourceIds: [id], instruction }, "create", () => ({...document,queries:[{id:query.id,datasourceId:id,sql:query.sql,timeAxis:query.timeAxis}]}), "data")
    assert.deepEqual(created, workspaceDocumentSchema.parse(document))
    const zero = await scriptedDraft(source, { ...task, instruction: "预警线改为 0" }, "operations", () => patch({ warning: 0 }))
    assert.deepEqual(zero.components[0], { ...chart, analysis: { ...analysis, warning: 0 } })
    const newMetric = workspaceDocumentSchema.parse({ ...original, queries: [{
        ...query, sql: query.sql.replace("SUM(amount)",'COUNT(DISTINCT "user")'), annotations:{...query.annotations, measures: [{field:"user",fn:"countDistinct",as:"total"}]},
    }] })
    const issue = validateRetainedValues(newMetric, original)
    assert.deepEqual(issue?.path, ["components", 0, "analysis", "target"])
    assert.doesNotMatch(JSON.stringify(issue), privateValues)
})

test("chart warning directions and anomaly sensitivity are editable without exposing or redirecting saved thresholds", async () => {
    const patchValues = { warning: 80, warningOperator: "gt", anomaly: true, anomalyMultiplier: 2.5 }
    const updated = await scriptedDraft(source, { ...task, instruction: "高于80预警，按2.5倍四分位距识别异常" }, "operations", () => patch(patchValues))
    const component = updated.components[0]!
    assert.ok(component.type === "chart")
    assert.deepEqual(component.analysis, { ...analysis, ...patchValues })
    assert.deepEqual(publicAnalysis(component.analysis), { summary: true, anomaly: true, anomalyMultiplier: 2.5 })
    const summary = describeVersionChanges(original, updated).join(" ")
    assert.match(summary, /预警方向.*四分位距倍数/)
    assert.doesNotMatch(summary, privateValues)
    const rerouted = prepareWorkspaceEdit(original, patch({ warningOperator: "gt" }))!
    assert.deepEqual(validateRetainedValues(rerouted.document, original)?.path, ["components", 0, "analysis", "warningOperator"])
    const cleared = prepareWorkspaceEdit(updated, patch({ warning: null, anomaly: null }))!
    assert.deepEqual(cleared.document.components[0], { ...chart, analysis: { target: analysis.target, summary: true } })
    for (const invalid of [
        { warningOperator: "gt" }, { warning: 1, warningOperator: "gte" }, { anomalyMultiplier: 2 },
        { anomaly: false, anomalyMultiplier: 2 }, { anomaly: true, anomalyMultiplier: 0 },
    ]) assert.equal(workspaceDocumentSchema.safeParse({ ...original, components: [{ ...chart, analysis: invalid }] }).success, false)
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
            ...query, sql:query.sql.replace("SUM(amount)",fn === "countDistinct" ? "COUNT(DISTINCT amount)" : fn.toUpperCase()+"(amount)"),annotations:{...query.annotations,measures:[{field:"amount",as:"total",fn}]},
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
