import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { describeForModel } from "../../server/ai/candidate-editor.js"
import { chartAppearanceIssues } from "../../server/ai/chart-config.js"
import { matchesEdit } from "../../server/workspaces/editing/operations.js"
import { prepareWorkspaceEdit } from "../../server/workspaces/editing/workspace-edit.js"
import { describeVersionChanges } from "../../server/workspaces/version-changes.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { fixturePrepareRead, fixtureSchema } from "../fixtures/assistant-input.js"
import { assistantInput, scriptedDraft, toolCall, turnOptions, type MockContext } from "../fixtures/assistant-input.js"

const id = randomUUID()
const source = {
    getPublic: () => ({ id, name: "test", engine: "sqlite" as const }),
    isScopeCurrent: () => true,
    prepareRead: fixturePrepareRead,
    describe: async () => fixtureSchema({
        warnings: [],
        tables: [{ name: "data", columns: [{ name: "step", type: "INTEGER" }, { name: "users", type: "INTEGER" }] }],
    }),
}
const appearance = {
    legend: true, grid: true, labels: true, smooth: true, height: 300, palette: "ocean",
    xTitle: "private-x", yTitle: "private-y",
}
const chart = { id: "trend", title: "分析", type: "chart", chartType: "line", queryId: "q", xField: "step", yField: "users" }
const original = workspaceDocumentSchema.parse({
    version: 3, title: "图表", queries: [{
        id: "q",
        datasourceId: id,
        table: "data",
        fields: ["step", "users"],
        operation: { id: "data.query", version: 2 } as const,
        sql: "SELECT step, users FROM data",
    }],
    components: [{ ...chart, appearance }, { type: "table", title: "详情", queryId: "q", id: "table" }],
})
const task = { datasourceIds: [id], current: original, instruction: "改暖色，关闭网格，清除横轴标题" }
const patch = (appearance: unknown, componentId = "trend") => ({
    operations: [{ type: "component.update", componentId, changes: { appearance } }],
})

test("a chart exposes only applicable styles and keeps saved, dormant choices on unrelated edits", async () => {
    const current = workspaceDocumentSchema.parse({ ...original, components: [{ ...chart, chartType: "pie", appearance }] })
    const visible = describeForModel(current).components[0]!
    assert.ok(visible.type === "chart")
    assert.deepEqual(visible.appearance, { palette: "ocean" })
    const changed = await scriptedDraft(source, { ...task, current }, "replace", copy => ({
        ...(copy as object), queries: [{ id: "q" }], title: "分类",
    }))
    assert.deepEqual(changed, { ...current, title: "分类" })
})

test("inactive styles are rejected together on new charts, not on restored documents or resets", () => {
    const pie = workspaceDocumentSchema.parse({ ...original, components: [{ ...chart, chartType: "pie", appearance }] })
    const issues = chartAppearanceIssues(pie, null)
    assert.deepEqual(issues.map(issue => issue.path), ["grid", "labels", "height", "smooth", "legend"].map(key =>
        ["components", 0, "appearance", key]))
    assert.doesNotMatch(JSON.stringify(issues), /private-/)
    assert.deepEqual(chartAppearanceIssues(pie, pie), [])
    const reset = prepareWorkspaceEdit(pie, patch({ grid: null }))!
    assert.deepEqual(chartAppearanceIssues(reset.document, pie), [])
    const changed = prepareWorkspaceEdit(pie, patch({ grid: false }))!
    assert.deepEqual(chartAppearanceIssues(changed.document, pie).map(issue => issue.path), [["components", 0, "appearance", "grid"]])
})

test("an unsupported bar style gives actionable field feedback and a corrected patch can finish", async () => {
    const current = workspaceDocumentSchema.parse({ ...original, components: [{ ...chart, chartType: "bar" }] })
    let attempts = 0
    const assistant = new WorkspaceAssistant(source, () => ({
        async request(input) {
            if (!attempts++) return toolCall("propose_workspace", patch({ smooth: true, labels: true }))
            const { validation } = input as { validation: { path: unknown[]; reason: string }[] }
            assert.deepEqual(validation[0]?.path, ["candidate", "operations", 0, "changes", "appearance", "smooth"])
            assert.match(validation[0]!.reason, /柱状图.*平滑曲线/)
            return toolCall("propose_workspace", patch({ labels: true }))
        },
    }))
    const [block] = await assistant.turn(assistantInput({ ...task, current, instruction: "显示柱状图的数值标签" }), turnOptions)
    assert.ok(block?.kind === "draft")
    assert.equal(attempts, 2)
    assert.deepEqual(block.document.components[0], { ...chart, chartType: "bar", appearance: { labels: true } })
})

test("partial appearance patches keep other styling, queries and hidden captions", async () => {
    const assistant = new WorkspaceAssistant(source, () => ({
        async request(input) {
            assert.doesNotMatch(JSON.stringify(input), /private-/)
            const { results } = input as MockContext
            if (!results.length) return toolCall("describe_workspace", {})
            assert.match(JSON.stringify(results), /"palette":"ocean"/)
            return toolCall("propose_workspace", patch({ palette: "warm", grid: false, xTitle: null }))
        },
    }))
    const [block] = await assistant.turn(assistantInput(task), turnOptions)
    assert.ok(block?.kind === "draft")
    const { xTitle: _x, ...rest } = appearance
    assert.deepEqual(block.document, { ...original, components: [
        { ...chart, appearance: { ...rest, grid: false, palette: "warm" } }, original.components[1],
    ] })
    assert.deepEqual(describeVersionChanges(original, block.document), ["「分析」调整了网格线、配色、横轴标题"])
    assert.deepEqual(original.components[0], { ...chart, appearance })
})

test("whole-document replacements and a second view retain saved captions without exposing them", async () => {
    const replaced = await scriptedDraft(source, task, "replace", (visible) => {
        assert.doesNotMatch(JSON.stringify(visible), /private-/)
        const copy = visible as typeof original
        const item = copy.components[0]!
        assert.ok(item.type === "chart")
        item.appearance = { labels: false, height: 600 }
        return { ...copy,queries:copy.queries.map(({id})=>({id})) }
    })
    assert.deepEqual(replaced.components[0], { ...chart, appearance: { ...appearance, labels: false, height: 600 } })
    const assistant = new WorkspaceAssistant(source, () => ({
        async request(input) {
            assert.doesNotMatch(JSON.stringify(input), /private-/)
            const { results } = input as MockContext
            if (!results.length) return toolCall("describe_workspace", {})
            const component = (results[0]!.data as typeof original).components[0]!
            return toolCall("propose_workspace", { operations: [
                { type: "component.add", deriveFrom:component.id, component: { ...component, id: "second", chartType: "area" } },
                { type: "component.remove", componentId: "table" },
            ] })
        },
    }))
    const [block] = await assistant.turn(assistantInput({ ...task, instruction: "加面积图，删除表格" }), turnOptions)
    assert.ok(block?.kind === "draft")
    assert.deepEqual(block.document.components[1], { ...chart, id: "second", chartType: "area", appearance })
})

test("appearance changes reject invalid styles and cannot modify bindings, numbers or other components", () => {
    for (const bad of [{}, { smooth: 1 }, { height: 179 }, { height: 601 }, { height: 200.5 }, { palette: "custom" },
        { unit: "u".repeat(17) }, { xTitle: "x".repeat(41) }, { yTitle: " " }, { css: "color:red" }]) {
        assert.equal(prepareWorkspaceEdit(original, patch(bad)), undefined)
    }
    assert.equal(prepareWorkspaceEdit(original, patch({ grid: false }, "table")), undefined)
    const reset = prepareWorkspaceEdit(original, patch(null))
    assert.ok(reset)
    assert.deepEqual(reset.document.components[0], chart)
    assert.ok(matchesEdit(original, reset.document, reset.target))
    assert.doesNotMatch(JSON.stringify(describeVersionChanges(original, reset.document)), /private-/)
    for (const extra of [{ title: "新标题" }, { chartType: "area" }]) {
        const next = workspaceDocumentSchema.parse({ ...original, components: [{ ...chart, ...extra }, original.components[1]] })
        assert.ok(!matchesEdit(original, next, reset.target))
    }
})
