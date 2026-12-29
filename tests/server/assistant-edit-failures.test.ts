import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { matchesEdit } from "../../server/workspaces/editing/operations.js"
import { compilePresentation } from "../../server/workspaces/editing/presentation-plan.js"
import { prepareWorkspaceEdit, reviewWorkspaceEdit } from "../../server/workspaces/editing/workspace-edit.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { assertDraft, assistantInput, fixturePrepareRead, fixtureSchema, toolCall, turnOptions } from "../fixtures/assistant-input.js"

const id = randomUUID()
const current = workspaceDocumentSchema.parse({
    version: 2, title: "订单",
    queries: [{ id: "q", datasourceId: id, table: "orders", fields: ["id"], operation: { id: "data.query", version: 2 },
        sql: "SELECT id FROM orders" }],
    components: [{ type: "table", id: "list", title: "明细", queryId: "q", columns: [{ field: "id", label: "编号" }] }],
})
const rename = { type: "workspace.rename", title: "新订单" }
const sameTitle = { type: "workspace.rename", title: current.title }
const sameComponent = { type: "component.rename", componentId: "list", title: "明细" }
const column = { type: "table.columns", componentId: "list", columns: [{ field: "id", label: "编号" }] }
const missing = { ...sameComponent, componentId: "private_target" }
const wrongField = { ...column, columns: [{ field: "private_field", label: "新列" }] }

function propose(...operations: object[]) {
    return toolCall("propose_workspace", { mode: "operations", candidate: { operations } })
}

async function run(...steps: object[]) {
    const prompts: { validation?: { path: unknown[]; reason: string }[] }[] = []
    async function request(context: unknown) {
        prompts.push(context as typeof prompts[number])
        assert.ok(steps.length, JSON.stringify(prompts.map(prompt => prompt.validation)))
        return steps.shift()
    }
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id, name: "test", engine: "sqlite" }),
        describe: async () => fixtureSchema({ warnings: [], tables: [{ name: "orders", columns: [{ name: "id", type: "INTEGER" }] }] }),
        isScopeCurrent: () => true,
        prepareRead: fixturePrepareRead,
    }, () => ({ request, planEdit: request }))
    const blocks = await assistant.turn(assistantInput({ datasourceIds: [id], instruction: "调整订单展示", current }), turnOptions)
    assert.equal(steps.length, 0)
    return { blocks, prompts }
}

test("only a fully valid unchanged edit skips the draft and another model call", async () => {
    for (const operations of [[sameTitle], [sameComponent], [column], [sameTitle, column, sameComponent]]) {
        const { blocks, prompts } = await run(propose(...operations))
        assert.equal(prompts.length, 1)
        assert.equal(blocks.length, 1)
        assert.ok(blocks[0]?.kind === "text" && blocks[0].text.includes("未重复保存"))
        assert.equal(prepareWorkspaceEdit(current, { operations }), undefined)
    }
})

const delivery = { goal: "edit", requirements: [{ requirement: "调整订单展示" }] }
const repeat = toolCall("propose_workspace", { delivery, mode: "operations", candidate: { operations: [sameTitle] } })

test("a declared edit gets an unchanged fact and can correct or explain without writing", async () => {
    const { blocks, prompts } = await run(repeat, propose(rename))
    assert.equal(assertDraft(blocks).title, rename.title)
    assert.match(prompts[1]!.validation![0]!.reason, /未产生修改/)
    const reason = "已核对当前标题与指定标题相同，无需改动。"
    const result = await run(repeat, { kind: "finish", blocks: [{ kind: "explanation", text: reason }] })
    assert.equal(result.blocks.length, 1)
    assert.ok(result.blocks[0]?.kind === "text" && result.blocks[0].modelText && result.blocks[0].text === reason)
})

test("A26 repeated unchanged submissions stop and the isolated model sees the cause", async () => {
    const reason = "两次提案都没有改变设置，还没有实现本轮要求。"
    const { blocks, prompts } = await run(repeat, repeat, { kind: "finish", blocks: [{ kind: "explanation", text: reason }] })
    assert.match(JSON.stringify(prompts[2]), /未产生修改/)
    assert.ok(blocks[0]?.kind === "text" && blocks[0].modelText && blocks[0].text === reason)
})

test("an unchanged component does not hide a workspace title change in either operation order", async () => {
    const expected = { ...current, title: rename.title }
    for (const operations of [[sameComponent, rename], [rename, column, sameComponent]]) {
        const result = prepareWorkspaceEdit(current, { operations })
        assert.ok(result)
        assert.deepEqual(result.document, expected)
        assert.equal(matchesEdit(current, expected, result.target), true)
        assert.deepEqual(assertDraft((await run(propose(...operations))).blocks), expected)
    }
})

test("invalid operations retain their submitted positions without leaking inputs or applying valid neighbors", async () => {
    const before = structuredClone(current)
    for (const [operation, path, reason] of [
        [missing, ["componentId"], /找不到目标组件/],
        [wrongField, ["columns", 0, "field"], /列不在表格查询结果/],
        [{ type: "component.update", componentId: "list", changes: { columns: wrongField.columns } },
            ["changes", "columns", 0, "field"], /列不在表格查询结果/],
        [sameTitle, ["title"], /不同的标题/],
    ] as const) {
        const operations = [rename, sameComponent, operation, column]
        const copy = structuredClone(operations)
        const { blocks, prompts } = await run(propose(...operations), toolCall("replan", {}), propose({ ...sameComponent, title: "已更正" }))
        const issue = prompts[1]?.validation?.[0]
        assert.deepEqual(issue?.path, ["candidate", "operations", 2, ...path])
        assert.match(issue!.reason, reason)
        assert.doesNotMatch(JSON.stringify(issue), /private_|SELECT|新订单/)
        assert.equal(assertDraft(blocks).title, current.title)
        assert.equal(prepareWorkspaceEdit(current, { operations }), undefined)
        assert.deepEqual(operations, copy)
        assert.deepEqual(current, before)
    }
})

test("an invalid display plan no longer looks like an already applied change", () => {
    const result = compilePresentation(current, {
        actions: [{ kind: "tableColumns", targetId: "list", columns: wrongField.columns }],
    })
    assert.ok(result?.kind === "question")
    assert.match(result.text, /列不在表格查询结果/)
    assert.doesNotMatch(result.text, /private_field/)
})

test("scope, final dependencies and query ownership are enforced before reporting no change", () => {
    const last = { type: "component.remove", componentId: "list" }
    const query = current.queries[0]!
    for (const [operations, restricted, reason] of [
        [[sameTitle, last], false, /至少保留一个组件/],
        [[sameComponent, { type: "query.add", query: { ...query, id: "unused" } }], false, /没有组件使用/],
        [[sameTitle, { type: "query.replace", query: { ...query, datasourceId: randomUUID() } }], false, /原查询/],
        [[sameTitle], true, /只能调整/],
        [[sameComponent, missing], true, /找不到目标组件/],
    ] as const) {
        const result = reviewWorkspaceEdit(current, { operations }, restricted)
        assert.ok("issue" in result)
        assert.match(result.issue.reason, reason)
        assert.equal(prepareWorkspaceEdit(current, { operations }, restricted), undefined)
    }
})
