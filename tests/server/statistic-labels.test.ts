import { readableField } from "../fixtures/native-query.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { prepareWorkspaceEdit } from "../../server/workspaces/editing/workspace-edit.js"
import { versionLayout } from "../../server/workspaces/version-preview.js"
import { describeVersionChanges } from "../../server/workspaces/version-changes.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { compileStatisticLabels, prepareStatisticLabels } from "../../server/ai/statistic-labels.js"
import { rejectionFeedback } from "../../server/ai/validation-feedback.js"
import { assistantInput, toolCall, turnOptions, unavailableExplanation } from "../fixtures/assistant-input.js"
import { matchesEdit } from "../../server/workspaces/editing/operations.js"

const chart = { id: "trend", type: "chart", title: "趋势", chartType: "line", queryId: "q", xField: "day", yField: "total" }
const original = workspaceDocumentSchema.parse({
    version: 3, title: "统计",
    queries: [{
        id: "q",
        datasourceId: randomUUID(),
        table: "data",
        fields: ["day", "total"],
        filters: [],
        operation: { id: "data.query", version: 2 } as const,
        sql: "SELECT DATE(created) AS day, COUNT(DISTINCT \"user\") AS total FROM data WHERE state = :p0 GROUP BY DATE(created)",
        parameters: {"p0":"private-value"},
        timeAxis: { field: "created", as: "day", unit: "day" },
        annotations: { measures: [{ field: "user", fn: "countDistinct", as: "total" }], dimensions: ["day"] },
    }],
    components: [chart, { ...chart, chartType: "bar", id: "bars" },
        { id: "metric", queryId: "q", type: "metric", field: "total", title: "每日统计" },
        { id: "table", type: "table", title: "表格", queryId: "q" }],
})
const fieldLabels = ["created", "day", "user", "total"].map((field, i) =>
    ({ field, label: ["创建时间", "日期", "用户编号", "人数"][i]! }))
const change = (componentId: string, labels: unknown) => ({ type: "component.update", componentId, changes: { fieldLabels: labels } })

test("shared statistics retain query bindings and historical previews omit labels for redacted filters", () => {
    const edit = prepareWorkspaceEdit(original, { operations: ["trend", "bars", "metric"].map((id) => change(id, fieldLabels)) })
    assert.ok(edit)
    const saved = workspaceDocumentSchema.parse(edit.document)
    assert.ok(matchesEdit(original, saved, edit.target))
    assert.deepEqual(saved.queries, original.queries)
    assert.deepEqual(saved.components.at(-1), original.components.at(-1))
    assert.equal(describeVersionChanges(original, saved).filter((line) => line.includes("字段显示名")).length, 3)
    assert.doesNotMatch(JSON.stringify(describeVersionChanges(original, saved)), /状态|private-value/)
    const preview = versionLayout(saved)
    assert.doesNotMatch(JSON.stringify(preview.document), /private-value|state/)
    assert.ok(workspaceDocumentSchema.safeParse(preview.document).success)
})

test("labels cannot change a binding, reference an unknown field, duplicate a key or attach to a table", () => {
    assert.equal(prepareWorkspaceEdit(original, { operations: [change("table", fieldLabels)] }), undefined)
    for (const labels of [[], [fieldLabels[0], fieldLabels[0]], [{ field: "created", label: " " }],
        [{ field: "outside", label: "未授权" }], [{ field: "day", label: "日期", value: 1 }]]) {
        const edit = prepareWorkspaceEdit(original, { operations: [change("trend", labels)] })
        assert.ok(!edit || !workspaceDocumentSchema.safeParse(edit.document).success)
    }
})

const id = original.queries[0]!.datasourceId
const source = {
    getPublic: () => ({ id, name: "test", engine: "sqlite" as const }),
    isScopeCurrent: () => true,
    describe: async () => ({
        preferences: { ...emptyDatasourcePreferences(), access: { version: 3 as const, tables: [{ name: "data", columns: ["created","user","state","unused"].map(readableField) }] } }, warnings: [],
        tables: [{ name: "data", columns: [
            { name: "created", type: "DATE" }, { name: "user", type: "INTEGER" }, { name: "state", type: "TEXT" },
            { name: "unused", type: "TEXT" },
        ] }],
    }),
}
const all = { type: "fields.label", scope: "statistics", language: "zh" } as const
const selected = { ...all, scope: "selected" as const, targetIds: ["trend"] }

test("the same measure can have independent names on each component without exposing private date captions", () => {
    const document = workspaceDocumentSchema.parse({
        ...original, components: [{ ...chart, title: "2025-02-01 趋势",
            time: { range: { type: "fixed", from: "2025-02-01", to: "2025-02-28" }, unit: "week", fill: "zero" },
            fieldLabels: [{ field: "total", label: "2月人数 2025-02-28" }] }, ...original.components.slice(1)],
    })
    const requirement = "折线图的 total 叫每日人数，柱状图叫当日人数。"
    const task = prepareStatisticLabels(document, { ...{ ...all, scope: "charts", language: "custom", requirement }, kind: "labelFields" })
    assert.equal(task.kind, "labels")
    assert.doesNotMatch(JSON.stringify(task.prompt), /2025-02|private-value/)
    assert.equal(task.prompt.instruction, requirement)
    for (const value of ["2025-02-01", "private-value", id]) {
        assert.equal(prepareStatisticLabels(document, { ...{ ...selected, requirement: "引用" + value }, kind: "labelFields" }).kind, "question")
    }
    const labels = task.prompt.groups.map((group, index) => ({
        ref: group.fields.find(({ field }) => field === "total")!.ref, label: ["每日人数", "当日人数"][index],
    }))
    assert.equal(new Set(labels.map(l => l.ref)).size, 2)
    const result = compileStatisticLabels(task, { labels })
    assert.equal(result.kind, "call")
    assert.deepEqual(result.args.candidate.operations, [
        change("trend", [{ field: "total", label: "每日人数" }]),
        change("bars", [{ field: "total", label: "当日人数" }]),
    ])
})

test("batch labeling and explicit selections cannot inspect or rename private statistics", () => {
    const subview = { event: "point", ownerId: "trend", title: "私有", mode: "drawer" }
    const privateItems = [chart, original.components[2]!].map((item, index) => ({
        ...item, id: "private" + index, queryId: "hidden" + index, title: "私有", subview,
    }))
    const document = workspaceDocumentSchema.parse({
        ...original, components: [...original.components, ...privateItems],
        queries: [...original.queries, ...privateItems.map(({ queryId }) => ({
            ...original.queries[0], id: queryId, sql: "SELECT user FROM data WHERE private_filter = :hidden", parameters: { hidden: "secret" },
        }))],
    })
    for (const scope of ["metrics", "charts", "statistics"] as const) {
        const task = prepareStatisticLabels(document, { ...{ ...all, scope }, kind: "labelFields" })
        assert.equal(task.kind, "labels")
        assert.doesNotMatch(JSON.stringify(task.prompt), /私有|private_filter|secret/)
        const labels = task.prompt.groups.flatMap(group => group.fields.map(({ ref }) => ({ ref, label: "显示" + ref })))
        const result = compileStatisticLabels(task, { labels })
        assert.ok(result?.kind === "call")
        const ids = result.args.candidate.operations.map(o => o.componentId)
        assert.deepEqual(ids, scope === "metrics" ? ["metric"] : scope === "charts" ? ["trend", "bars"] : ["trend", "bars", "metric"])
    }
    for (const targetIds of [["private0"], ["metric", "private1"]]) {
        assert.equal(prepareStatisticLabels(document, { ...{ ...selected, targetIds }, kind: "labelFields" }).kind, "question")
    }
})

async function labelTurn(action: object, current = original, failures = 0, revoke = false) {
    let naming = 0
    let taskStart = 0
    let receivedCorrection = false
    let repair
    const assistant = new WorkspaceAssistant(source, () => ({
        async request(input, options) {
            if (options.finishMode === "explanation") {
                if (!naming) return unavailableExplanation(input, options)
            assert.equal(failures, Infinity)
            assert.equal(options.finishMode, "explanation")
            assert.deepEqual(options.tools, {})
            assert.partialDeepStrictEqual(input, { failedCheck: { tool: "name_fields", code: "label_refs" } })
            assert.doesNotMatch(JSON.stringify(input), /private-value|unused|instruction|groups|datasourceId|sourceId|queryId/)
            return { kind: "finish", blocks: [{ kind: "explanation", text: "命名结果未通过校验，未应用改动。" }] }
            }
            const context = input as { purpose?: string; surface?: string; groups: { fields: { ref: string; field: string }[] }[] }
            assert.equal("bindings" in context, context.surface === "edit")
            if (context.surface === "edit") {
                assert.match(JSON.stringify(context), /private-value/)
                assert.doesNotMatch(JSON.stringify(context), /unused|missing_ref/)
                if (naming) assert.partialDeepStrictEqual(context, { validation: [{ tool: "name_fields", code: "label_refs" }] })
                taskStart = naming
                return toolCall("propose_workspace", { operations: [action] })
            }
            assert.doesNotMatch(JSON.stringify(context), /private-value|unused|datasourceId|sourceId|queryId/)
            if (naming === taskStart) assert.equal("validation" in context, false)
            else {
                assert.match(JSON.stringify(context), /missing_ref/)
                receivedCorrection = true
            }
            assert.deepEqual(Object.keys(options.tools), ["name_fields"])
            assert.equal(context.purpose, "statistic_labels")
            assert.equal(context.groups.length, Reflect.get(action, "scope") === "selected" ? 1 : 3)
            const fields = context.groups.flatMap(group => group.fields)
            assert.equal(fields.length, fieldLabels.length * context.groups.length)
            assert.equal(new Set(fields.map(({ ref }) => ref)).size, fields.length)
            const labels = fields.map(({ field, ref }) => ({ ref, label: fieldLabels.find((item) => item.field === field)?.label }))
            naming++
            return toolCall("name_fields", { labels: naming <= failures ? labels.slice(0, 2) : labels })
        },
    }))
    const [block] = await assistant.turn(assistantInput({ current, datasourceIds: [id], instruction: "统计里面的字段使用中文" }), {
        ...turnOptions,
        assertCurrent() { if (revoke && naming === 2) throw Error("revoked") },
        onUsage(usage) { repair = usage.repair },
    })
    return { block, naming, repair, receivedCorrection, replanned: taskStart > 0 }
}

test("a partial translation is corrected before validation, then identical requests are a no-op", async () => {
    const { block, naming, repair } = await labelTurn(all, original, 1)
    assert.equal(naming, 2)
    assert.equal(repair, "accepted")
    assert.ok(block?.kind === "draft" && block.document.version === 3)
    const updated = block.document
    assert.deepEqual(updated.queries, original.queries)
    assert.deepEqual(updated.components.at(-1), original.components.at(-1))
    for (const item of updated.components.slice(0, 3)) {
        assert.ok(item.type === "metric" || item.type === "chart")
        assert.deepEqual(new Set(item.fieldLabels), new Set(fieldLabels))
    }
    const again = await labelTurn(all, updated)
    assert.equal(again.block?.kind, "text")
    assert.equal(again.naming, 1)
})

test("mixed scripts and non-Chinese names are included in translation and checked by reference coverage", () => {
    const fields = ["売上金額", "收入Amount", "SKU"]
    const query = { id: "q", datasourceId: id, table: "data", fields, sql: 'SELECT "売上金額", "收入Amount", "SKU" FROM data', operation: { id: "data.query", version: 2 } }
    const document = workspaceDocumentSchema.parse({ version: 3, title: "统计", queries: [query],
        components: fields.map((field, i) => ({ type: "metric", queryId: "q", title: "统计", id: "c" + i, field })) })
    const task = prepareStatisticLabels(document, { ...all, kind: "labelFields" })
    assert.equal(task.kind, "labels")
    const refs = task.prompt.groups.flatMap(group => group.fields)
    assert.deepEqual(refs.map(f => f.field), fields)
    const labels = refs.map(({ ref }, i) => ({ ref, label: ["销售额", "收入", "SKU"][i] }))
    assert.throws(() => compileStatisticLabels(task, { labels: [labels[0], labels[0], { ref: "private-ref", label: "错误" }] }),
        (error: unknown) => {
            const issues = rejectionFeedback(error)
            assert.doesNotMatch(JSON.stringify(issues), /private-ref|错误/)
            assert.deepEqual(issues?.map(issue => [issue.code, issue.path]), [
                ["missing_ref", ["labels"]], ["duplicate_ref", ["labels", 1, "ref"]], ["unknown_ref", ["labels", 2, "ref"]],
            ])
            return true
        })
    const complete = compileStatisticLabels(task, { labels })
    assert.equal(complete?.kind, "call")
    const edit = prepareWorkspaceEdit(document, complete.args.candidate)
    assert.ok(edit && matchesEdit(document, edit.document, edit.target))
    assert.deepEqual(edit.document.queries, document.queries)
})

test("selected statistics change only labels, never titles, layout, scope, or other views of the same query", async () => {
    const { block } = await labelTurn(selected)
    assert.ok(block?.kind === "draft" && block.document.version === 3)
    const document = block.document
    assert.deepEqual(document.components.slice(1), original.components.slice(1))
    const edited = document.components[0]
    assert.ok(edited?.type === "chart" && edited.fieldLabels)
    assert.deepEqual(edited, { ...original.components[0], fieldLabels: edited.fieldLabels })
    assert.deepEqual(document.queries, original.queries)
    for (const targetIds of [undefined, ["table"], ["trend", "unknown"]]) {
        const missing = await labelTurn({ ...selected, targetIds })
        assert.equal(missing.block?.kind, "question")
        assert.equal(missing.naming, 0)
    }
})

test("incomplete names never lead to a partial write, and authorization is rechecked on retry", async () => {
    const failed = await labelTurn(all, original, Infinity)
    assert.ok(failed.receivedCorrection && failed.replanned)
    assert.ok(failed.block?.kind === "text" && failed.block.modelText && failed.block.privateContext && failed.block.blocked)
    await assert.rejects(labelTurn(all, original, 1, true), /revoked/)
})

test("an incomplete list cannot silently narrow the requested scope or pass the final document check", async () => {
    for (const scope of ["statistics", "charts"]) {
        const conflict = await labelTurn({ ...all, scope, targetIds: ["trend"] })
        assert.equal(conflict.block?.kind, "question")
        assert.equal(conflict.naming, 0)
    }
    const { block } = await labelTurn(selected)
    assert.ok(block?.kind === "draft")
    assert.deepEqual(block.document.components.slice(1), original.components.slice(1))
    const complete = await labelTurn({ ...all, targetIds: ["trend", "metric", "bars"] })
    assert.equal(complete.block?.kind, "draft")
})

test("a partial name change alongside a title edit preserves every other field label", () => {
    const labeled = prepareWorkspaceEdit(original, { operations: [change("trend", fieldLabels)] })
    assert.ok(labeled)
    const patch = { ...change("trend", []), changes: { title: "新标题", fieldLabels: [{ field: "day", label: "登记日" }] } }
    const revised = prepareWorkspaceEdit(labeled.document, { operations: [patch] })
    assert.ok(revised)
    const item = revised.document.components[0]
    assert.ok(item?.type === "chart")
    assert.equal(item.title, "新标题")
    assert.deepEqual(item.fieldLabels, fieldLabels.map((entry) => entry.field === "day" ? { ...entry, label: "登记日" } : entry))
    assert.deepEqual(revised.document.queries, original.queries)
})

for (const count of [20, 21, 40]) test("name all fields of " + count + " statistics with model-selected groups", async () => {
    const components = Array.from({ length: count }, (_, i) => ({
        id: "m" + i, type: "metric", queryId: "q", field: "total", title: "指标" + i,
    }))
    const current = workspaceDocumentSchema.parse({ ...original, components })
    let plans = 0
    const seen = new Set<string>()
    const groupSizes: number[] = []
    const assistant = new WorkspaceAssistant(source, () => ({
        async request(input) {
            const context = input as { purpose?: string; surface?: string; validation?: unknown; groups: { fields: { ref: string }[] }[] }
            if (context.surface === "edit") {
                plans++
                if (plans === 1) return toolCall("propose_workspace", { operations: [all] })
                assert.equal(plans, 2)
                assert.match(JSON.stringify(context.validation), /groups/)
                const groups = [1, 0].map(parity => components.filter((_, i) => i % 2 === parity).map(c => c.id))
                return toolCall("propose_workspace", { operations: [{ ...all, groups }] })
            }
            assert.equal(context.purpose, "statistic_labels")
            assert.doesNotMatch(JSON.stringify(context), /private-value|datasourceId|queryId/)
            groupSizes.push(context.groups.length)
            const labels = context.groups.flatMap(group => group.fields.map(({ ref }) => {
                assert.ok(!seen.has(ref))
                seen.add(ref)
                return { ref, label: "统计" + ref }
            }))
            return toolCall("name_fields", { labels })
        },
    }))
    const blocks = await assistant.turn(assistantInput({ current, datasourceIds: [id], instruction: "统计字段改为中文" }), turnOptions)
    assert.equal(plans, count > 20 ? 2 : 1)
    assert.deepEqual(groupSizes, count > 20 ? [Math.floor(count / 2), Math.ceil(count / 2)] : [count])
    const draft = blocks.find(b => b.kind === "draft")
    assert.ok(draft)
    assert.deepEqual(draft.document.queries, current.queries)
    assert.equal(draft.document.components.length, count)
    for (const c of draft.document.components) assert.ok(c.type === "metric" && c.fieldLabels?.length === 4)
})

test("a bad naming partition or revoked second group never delivers the first group's labels", async () => {
    const before = structuredClone(original)
    for (const groups of [[["trend"], ["trend", "metric"]], [["trend"], ["bars"]], [["bars", "metric"], ["trend"]]]) {
        let names = 0
        const assistant = new WorkspaceAssistant(source, () => ({
            async request(input, options) {
                if (options.finishMode === "explanation") return { kind: "finish", blocks: [{ kind: "explanation", text: "无法核实完整范围。" }] }
                const context = input as { purpose?: string; surface?: string; groups: { fields: { ref: string }[] }[] }
                if (context.surface === "edit") return toolCall("propose_workspace", { operations: [{ ...all, groups }] })
                names++
                return toolCall("name_fields", { labels: context.groups.flatMap(g => g.fields.map(({ ref }) => ({ ref, label: "中文" }))) })
            },
        }))
        const result = assistant.turn(assistantInput({ current: original, datasourceIds: [id], instruction: "修改统计名称" }),
            { ...turnOptions, assertCurrent() { if (names === 2) throw new Error("revoked") } })
        if (groups[0]!.length === 1) {
            assert.ok(!(await result).some(b => b.kind === "draft"))
            assert.equal(names, 0)
        } else await assert.rejects(result, /revoked/)
        assert.deepEqual(original, before)
    }
})

test("an undecided plan allows explicit title operations without inferring a labeling task", async () => {
    const before = structuredClone(original)
    const assistant = new WorkspaceAssistant(source, () => ({
        async request() {
            return toolCall("propose_workspace", { operations: ["trend", "bars", "metric"].map((componentId) => ({ type: "component.update", componentId, changes: { title: "新标题" } })) })
        },
    }))
    const [block] = await assistant.turn(assistantInput({ current: original, datasourceIds: [id], instruction: "统计标题用中文" }), turnOptions)
    assert.ok(block?.kind === "draft")
    assert.deepEqual(block.document, { ...original, components: original.components.map(item =>
        ["trend", "bars", "metric"].includes(item.id) ? { ...item, title: "新标题" } : item) })
    assert.deepEqual(original, before)
})
