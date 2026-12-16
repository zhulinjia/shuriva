import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { matchesPlan } from "../../server/ai/edit-result.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { prepareWorkspaceEdit } from "../../server/ai/workspace-edit.js"
import { mergeInsertion } from "../../server/workspaces/editing/insertion.js"
import { describeVersionChanges } from "../../server/workspaces/version-changes.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { workspaceV2DocumentSchema } from "../../shared/schemas/workspace.js"
import { assistantInput, scriptedDraft, toolCall, turnOptions } from "../fixtures/assistant-input.js"

const id = randomUUID()
const source = {
    getPublic: () => ({ id, name: "test", engine: "sqlite" as const }),
    isScopeCurrent: () => true,
    describe: async () => ({
        preferences: emptyDatasourcePreferences(), warnings: [],
        tables: [{ name: "data", columns: [{ name: "city", type: "TEXT" }, { name: "amount", type: "INTEGER" }] }],
    }),
}
const grouped = {
    id: "q", datasourceId: id, table: "data", fields: ["city", "total"], groupBy: ["city"],
    aggregates: [{ field: "amount", fn: "sum", as: "total" }],
}
const rows = { id: "rows", datasourceId: id, table: "data", fields: ["city", "amount"] }
const chart = { id: "sales", title: "地区销售", type: "chart", chartType: "bar", queryId: "q", xField: "city", yField: "total",
    appearance: { grid: false, xTitle: "private-caption" }, analysis: { summary: true } }
const table = { id: "list", type: "table", title: "明细", queryId: "rows" }
const peer = { ...chart, id: "peer", chartType: "line", title: "走势" }
const links = ["list", "peer"]
const original = workspaceV2DocumentSchema.parse({
    version: 2, title: "销售", queries: [grouped, rows], components: [{ ...chart, links }, table, peer],
})
const task = { datasourceIds: [id], current: original, instruction: "只保留和明细的联动" }
const patch = (links: unknown, componentId = "sales") => ({
    operations: [{ type: "component.update", componentId, changes: { links } }],
})
const action = { kind: "update", targetId: "sales", aspect: "links" } as const

test("the model cannot add chart targets through creation or an incremental plan", async () => {
    await assert.rejects(scriptedDraft(source, { datasourceIds: [id], instruction: "按地区显示销售额，点击联动明细和走势" },
        "create", () => original, "data"))
    const assistant = new WorkspaceAssistant(source, () => ({
        async planEdit(input) {
            assert.doesNotMatch(JSON.stringify(input), /private-caption|linkTargets/)
            return toolCall("plan_workspace", { actions: [action] })
        },
        async request() { throw Error("No generic fallback") },
    }))
    const [block] = await assistant.turn(assistantInput(task), turnOptions)
    assert.equal(block?.kind, "question")
    for (const empty of [null, []]) {
        const cleared = prepareWorkspaceEdit(original, patch(empty))
        assert.ok(cleared && matchesPlan(original, cleared.document, { actions: [action] }))
        assert.deepEqual(cleared.document, { ...original, components: [chart, table, peer] })
        assert.deepEqual(describeVersionChanges(original, cleared.document), ["「地区销售」取消图表联动"])
    }
})

test("row details keep legacy documents readable and cannot redirect another block", async () => {
    const keyed = { ...source, describe: async () => ({
        ...await source.describe(),
        tables: [{ name: "data", columns: [{ name: "city", type: "TEXT", primaryKeyPosition: 1 }, { name: "amount", type: "INTEGER" }] }],
    }) }
    for (const linkFromId of [undefined, chart.id, peer.id]) {
        const before = linkFromId ? [peer.id] : links
        const current = workspaceV2DocumentSchema.parse({ ...original, components: [{ ...chart, links: before }, table, peer] })
        const assistant = new WorkspaceAssistant(keyed, () => ({
            async planEdit() { return toolCall("plan_workspace", { actions: [{ kind: "addRowDetail", targetId: table.id, linkFromId }] }) },
            async request() { throw Error("No independent query or second model decision is needed") },
        }))
        const [block] = await assistant.turn(assistantInput({ ...task, current, instruction: "联动地区明细并能查看所选行" }), turnOptions)
        if (linkFromId) {
            assert.equal(block?.kind, "question")
            continue
        }
        assert.ok(block?.kind === "draft" && block.document.version === 2)
        assert.deepEqual(block.document.queries, original.queries)
        assert.deepEqual(block.document.components.slice(0, 3), [
            { ...chart, links: linkFromId ? [peer.id, table.id] : links }, table, peer,
        ])
        const detail = block.document.components.at(-1)
        assert.ok(detail?.type === "detail" && detail.queryId === table.queryId)
        assert.deepEqual(detail.rowFrom, { componentId: table.id, keyField: "city" })
    }
})

test("removing a target retires only its own links and never rewrites surviving bindings", async () => {
    const remove = (targetId: string) => ({ kind: "remove", targetId } as const)
    for (const targets of [["peer"], ["peer", "list"], ["sales"]]) {
        const actions = targets.map(remove)
        const assistant = new WorkspaceAssistant(source, () => ({
            async planEdit() { return toolCall("plan_workspace", { actions }) },
            async request() {
                const operations = targets.map((componentId) => ({ type: "component.remove", componentId }))
                return toolCall("propose_workspace", { mode: "operations", candidate: { operations } })
            },
        }))
        const [block] = await assistant.turn(assistantInput({ ...task, instruction: "删除指定组件" }), turnOptions)
        assert.ok(block?.kind === "draft")
        const document = block.document
        const expected = targets.includes("sales") ? [table, peer] : targets.length === 2 ? [chart] : [{ ...chart, links: ["list"] }, table]
        assert.deepEqual(document.components, expected)
        assert.deepEqual(document.queries, targets.includes("list") ? [original.queries[0]] : original.queries)
        if (targets.length === 1 && targets[0] === "peer") {
            const lost = workspaceV2DocumentSchema.parse({ ...original, components: [chart, table] })
            assert.ok(!matchesPlan(original, lost, { actions }))
        }
    }
    assert.deepEqual(original.components[0], { ...chart, links })
})

test("copies drop outgoing links, replacements preserve omitted links, insertion remaps local collisions", async () => {
    const assistant = new WorkspaceAssistant(source, () => ({
        async planEdit() { return toolCall("plan_workspace", { actions: [{ kind: "copy", targetId: "sales" }] }) },
        async request() { throw Error("Copy is compiled locally") },
    }))
    const [copy] = await assistant.turn(assistantInput({ ...task, instruction: "复制地区销售" }), turnOptions)
    assert.ok(copy?.kind === "draft")
    const copied = copy.document.components[1]
    assert.ok(copied?.type === "chart")
    assert.deepEqual(copied, { ...chart, title: copied.title, id: copied.id })
    const renamed = await scriptedDraft(source, task, "replace", (visible) => {
        const document = visible as typeof original
        const item = document.components[0]!
        assert.ok(item.type === "chart")
        delete item.links
        item.title = "销售额"
        return document
    })
    assert.deepEqual(renamed.components[0], { ...chart, links, title: "销售额" })
    const merged = mergeInsertion(original, original, "end")
    assert.ok(merged?.version === 2)
    assert.deepEqual(merged.components.slice(0, 3), original.components)
    const added = merged.components[3]
    assert.ok(added?.type === "chart")
    assert.deepEqual(added.links, merged.components.slice(4).map(({ id }) => id))
    assert.notDeepEqual(added.links, links)
})

test("link updates reject non-chart origins, duplicate, hidden, self and chained targets", async () => {
    assert.equal(prepareWorkspaceEdit(original, patch(["peer"], "list")), undefined)
    for (const ids of [["list", "list"], ["missing"], ["sales"], Array(7).fill("list")]) {
        const edit = prepareWorkspaceEdit(original, patch(ids))
        assert.ok(!edit || !workspaceV2DocumentSchema.safeParse(edit.document).success)
    }
    const assistant = new WorkspaceAssistant(source, () => ({
        async planEdit() { return toolCall("plan_workspace", { actions: [{ ...action, targetId: "peer" }] }) },
        async request() { throw Error("An incoming link cannot be chained") },
    }))
    const [block] = await assistant.turn(assistantInput({ ...task, instruction: "走势再联动明细" }), turnOptions)
    assert.ok(block?.kind === "question")
    assert.match(block.text, /单独/)
    for (const changes of [{ datasourceId: randomUUID() }, { table: "elsewhere" }]) {
        const initial = workspaceV2DocumentSchema.parse({ ...original, queries: [grouped, { ...rows, ...changes }],
            components: [chart, table, peer] })
        const edit = prepareWorkspaceEdit(initial, patch(["list"]))
        assert.ok(!edit || !workspaceV2DocumentSchema.safeParse(edit.document).success)
    }
})
