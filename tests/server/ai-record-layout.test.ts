import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { displayScope } from "../../server/ai/display-scope.js"
import { prepareSources } from "../../server/ai/generation-sources.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { projectTarget } from "../../server/ai/targeted-edit.js"
import { WorkspaceTools } from "../../server/ai/workspace-tools.js"
import { resolveQueryTable } from "../../server/datasources/query-binding.js"
import { transformFingerprint } from "../../server/workspaces/transform-policy.js"
import type { TaskProgress } from "../../shared/schemas/task-progress.js"
import { workspaceDocumentSchema, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { planningCapabilities, recordEntryVisibility } from "../../shared/schemas/workspace-blocks/capabilities.js"
import { queryOperation } from "../../shared/schemas/workspace-query.js"
import {
    assertDraft, assistantInput, fixturePrepareRead, fixtureSchema, scriptedDraft, scriptedTurn, toolCall, turnOptions, unavailableExplanation,
} from "../fixtures/assistant-input.js"

const id = randomUUID()
const task = { instruction: "会员续费卡和库存风险清单", datasourceIds: [id] }
const members = ["id", "name", "tier", "status", "renewal", "contact", "owner", "notes"]
const stock = ["id", "product", "risk", "quantity", "warehouse", "manager"]
const schema = fixtureSchema({
    tables: [table("members", members), table("stock", stock)], warnings: [],
})
function table(name: string, fields: string[]) {
    return { name, kind: "table" as const, columns: fields.map(field => field === "id"
        ? { name: field, type: "INTEGER", primaryKeyPosition: 1, nullable: false }
        : { name: field, type: field === "quantity" ? "INTEGER" : "TEXT" }) }
}
const source = {
    getPublic: () => ({ id, engine: "sqlite" as const, name: "business" }),
    describe: async () => schema, isScopeCurrent: () => true, prepareRead: fixturePrepareRead,
}
const cards = {
    kind: "cards", titleField: "name", subtitleField: "tier", statusField: "status", emphasis: ["renewal"],
    sections: [{ title: "private-members", columns: 2, fields: ["contact", "owner"] }],
}
const list = {
    kind: "list", titleField: "product", statusField: "risk", emphasis: ["quantity"],
    sections: [{ title: "private-stock", columns: 1, fields: ["warehouse", "manager"] }],
}
const form = { keyField: "id", fields: [{ field: "owner" }], operations: ["update"], updateEntry: "both" }
const columns = [
    { field: "status", group: "private-column-group" },
    { field: "notes", hint: "private-label" },
]
function query(table: string, fields: string[]) {
    return { id: table, datasourceId: id, table, fields, operation: queryOperation, identity: "id",
        sql: "SELECT " + fields.join(", ") + " FROM " + table }
}
const memberTable = { type: "table", id: "member", title: "会员续费卡", queryId: "members" }
const stockTable = { type: "table", id: "inventory", title: "库存风险清单", queryId: "stock" }
function page(view: object | null = cards) {
    return workspaceDocumentSchema.parse({
        version: 3, title: task.instruction, queries: [query("members", members), query("stock", stock)],
        components: [{ ...memberTable, columns, form, ...(view && { recordView: view }) }, { ...stockTable, recordView: list }],
    })
}
function update(componentId: string, recordView: object | null) {
    return { type: "component.update", componentId, changes: { recordView } }
}

test("a copied component cannot inherit the original edit entry", async () => {
    let report: TaskProgress | undefined
    const assistant = new WorkspaceAssistant(source, () => ({
        async request() {
            return toolCall("propose_workspace", { operations: [{ type: "component.copy", componentId: "member" }] })
        },
    }))
    const blocks = await assistant.turn(assistantInput({ ...task, current: page() }), { ...turnOptions, onFeedback(f) { report = f.taskProgress } })
    const copy = assertDraft(blocks).components[1]
    assert.ok(copy?.type === "table" && !copy.form)
    assert.notEqual(copy.id, "member")
    assert.equal(report, undefined)
})

test("record layout discovery exposes create and edit contracts including API result cards", async () => {
    const signal = new AbortController().signal
    const scope = await prepareSources(source, new Set([id]), signal)
    const tools = new WorkspaceTools({ signal, sources: scope.toolSources(), getDataset: scope.getDataset.bind(scope) })
    for (const args of [{ category: "interaction" }, { contract: "component.table" }, { contract: "operation.component.update" }]) {
        const result = tools.run("list_workspace_capabilities", args)
        assert.ok(result.ok)
        const text = JSON.stringify(result.data)
        for (const name of ["cards", "list", "subtitleField", "statusField", "emphasis", "sections"]) assert.ok(text.includes(name), name)
        assert.equal(text.includes("titleRef"), args.contract !== "component.table")
    }
    const api = workspaceDocumentSchema.parse({ version: 3, title: "目录", components: [memberTable],
        queries: [{ id: "members", datasourceId: id, operation: queryOperation, table: "members", fields: members,
            sql: "SELECT " + members.join(", ") + " FROM members", api: { revision: "a".repeat(64) } }] })
    assert.ok(planningCapabilities(api.components, api).member?.includes("recordView"))
    assert.ok(workspaceDocumentSchema.safeParse({ ...api, components: [{ ...memberTable, recordView: cards }] }).success)
})

test("create membership cards and inventory list from field metadata alone", async () => {
    for (const [component, fields, recordView] of [[memberTable, members, cards], [stockTable, stock, list]] as const) {
        const { sql } = query(component.queryId, fields)
        const draft = await scriptedDraft(source, task, "create", observed => {
            assert.doesNotMatch(JSON.stringify(observed), /private-|recordValues/)
            return { version: 3, title: component.title, queries: [{ id: component.queryId, datasourceId: id, sql }],
                components: [{ ...component, recordView }] }
        }, component.queryId)
        assert.deepEqual(draft.components, [{ ...component, recordView }])
    }
})

test("whole and selected edits retain form, field labels and redacted titles even when moving fields", async () => {
    const initial = page()
    const next = { ...cards, kind: "list", sections: [{ ...cards.sections[0], columns: 1, fields: ["owner", "contact"] }] }
    for (const targetComponentId of [undefined, "member"]) {
        const edited = await scriptedDraft(source, { ...task, current: initial, targetComponentId }, "operations", observed => {
            const text = JSON.stringify(observed)
            assert.doesNotMatch(text, /private-/)
            if (targetComponentId) assert.doesNotMatch(text, /"form"|stock|inventory/)
            assert.match(text, /"titleRef":1/)
            return { operations: [update("member", { ...next, sections: [{ titleRef: 1, columns: 1, fields: ["owner", "contact"] }] })] }
        })
        assert.deepEqual(edited, page(next))
        const restored = await scriptedDraft(source, { ...task, current: edited, targetComponentId }, "operations",
            () => ({ operations: [update("member", null)] }))
        assert.deepEqual(restored, page(null))
    }
    const replaced = await scriptedDraft(source, { ...task, current: initial }, "replace", observed => {
        const { components } = observed as { components: object[] }
        return { version: 3, title: "调整分组", queries: [{ id: "members" }, { id: "stock" }], components }
    })
    assert.deepEqual(replaced, { ...initial, title: "调整分组" })
    assert.deepEqual(initial, page())
    const scope = displayScope(initial)
    for (const title of ["private-members", "private-stock", "private-column-group", "private-label"]) {
        assert.equal(scope.project("继续上次 " + title), undefined)
        assert.doesNotMatch(scope.history("继续上次 " + title) ?? "", /private-/)
    }
})

test("the targeted planner can turn an inventory table into a risk list without changing any other binding", async () => {
    const current = page()
    const inventory = current.components[1]
    assert.ok(inventory?.type === "table")
    delete inventory.recordView
    const assistant = new WorkspaceAssistant(source, () => ({
        async request(context) {
            assert.doesNotMatch(JSON.stringify(context), /private-|members|renewal/)
            return toolCall("propose_workspace", { operations: [update("inventory", list)] })
        },
    }))
    const request = assistantInput({ ...task, instruction: "改成库存风险清单", current, targetComponentId: "inventory" })
    assert.deepEqual(assertDraft(await assistant.turn(request, turnOptions)), page())
    assert.equal(inventory.recordView, undefined)
})

test("invalid section references and duplicate or unbound fields cannot replace the current layout", async () => {
    const initial = page()
    const group = { titleRef: 1, columns: 1, fields: ["owner"] }
    for (const sections of [[{ ...group, titleRef: 2 }], [group, { ...group, fields: ["contact"] }],
        [{ ...group, fields: ["name"] }], [{ ...group, fields: ["unknown"] }], [{ ...group, title: "copied" }]]) {
        const result = await scriptedTurn(source, { ...task, current: initial, targetComponentId: "member" }, "operations",
            () => ({ operations: [update("member", { ...cards, sections })] }))
        assert.ok(!result.some(b => b.kind === "draft"))
        assert.doesNotMatch(JSON.stringify(result), /private-/)
    }
    assert.deepEqual(initial, page())
})

async function planned(current: WorkspaceDocument, instruction: string, action: object, targetComponentId?: string) {
    const assistant = new WorkspaceAssistant(source, () => ({
        async request(context, options) {
            if (options.finishMode === "explanation") return unavailableExplanation(context, options)
            assert.doesNotMatch(JSON.stringify(context), /private-|bindingFingerprint|browser-js/)
            if (targetComponentId) assert.doesNotMatch(JSON.stringify(context), /"stock"|"inventory"|"borrowLayout"/)
            return toolCall("propose_workspace", { operations: [action] })
        },
    }))
    const input = assistantInput({ ...task, instruction, current, targetComponentId })
    if (current.components.some(c => c.type === "table" && c.transforms?.length)) {
        input.editor = { kind: "saved", document: current, localRevision: 0, workspaceId: randomUUID(), revision: 1 }
    }
    return assistant.turn(input, { ...turnOptions, transformProtocol: true })
}

test("a planned local move and a direct section edit preserve every unrelated manual setting", async () => {
    const current = page({ ...cards, emphasis: ["renewal", "id"] })
    const edit = { kind: "place", area: "emphasis", field: "id", before: "renewal" }
    for (const selected of [undefined, "member"]) {
        const blocks = await planned(current, "把编号放在续费日期前面", { type: "component.update", componentId: "member", changes: { recordEdit: edit } }, selected)
        assert.deepEqual(assertDraft(blocks), page({ ...cards, emphasis: ["id", "renewal"] }))
        const result = await scriptedDraft(source, { ...task, current, targetComponentId: selected }, "operations", () => ({
            operations: [{ type: "component.update", componentId: "member",
                changes: { recordEdit: { kind: "section", titleRef: 1, columns: 3 } } }],
        }))
        assert.deepEqual(result, page({ ...cards, emphasis: ["renewal", "id"], sections: [{ ...cards.sections[0], columns: 3 }] }))
    }
    assert.deepEqual(current, page({ ...cards, emphasis: ["renewal", "id"] }))
})

test("planned record copies get fresh IDs and an independent query but no additional write entry", async () => {
    const current = page()
    const blocks = await planned(current, "复制会员续费卡", { type: "component.copy", componentId: "member" })
    const draft = assertDraft(blocks)
    const copy = draft.components[1]
    assert.ok(copy?.type === "table" && copy.id !== "member" && copy.queryId !== "members")
    assert.deepEqual(blocks.find(b => b.kind === "draft")?.reuse, { kind: "copy", sourceId: "member", targetId: copy.id })
    assert.deepEqual(copy, { ...memberTable, id: copy.id, queryId: copy.queryId, title: "会员续费卡 副本", columns, recordView: cards })
    assert.deepEqual(draft.queries[2], { ...current.queries[0], id: copy.queryId })
    assert.deepEqual(current, page())
    const original = current.components[0]
    assert.ok(original?.type === "table")
    original.columns?.push({ field: "name", hidden: true })
    assert.ok(!planningCapabilities(current.components, current).member?.includes("copy"))
    const blocked = await planned(current, "复制会员续费卡", { type: "component.copy", componentId: "member" })
    assert.ok(!blocked.some(b => b.kind === "draft"))
    assert.equal(current.components.length, 2)
})

const stockToMember = [["product", "name"], ["risk", "status"], ["quantity", "renewal"], ["warehouse", "contact"], ["manager", "owner"]]
    .map(([from, to]) => ({ from, to }))

test("borrowing prompts review for exact role mappings and leaves the destination form in place", async () => {
    const current = page()
    const fields = stockToMember
    const edit = { kind: "borrow", sourceId: "inventory", fields }
    const plan = { type: "component.update", componentId: "member", changes: { recordEdit: edit } }
    const run = (targetComponentId?: string) => scriptedTurn(source, { ...task, current, targetComponentId }, "operations", () => ({
        operations: [{ type: "component.update", componentId: "member", changes: { recordEdit: edit } }],
    }))
    for (const blocks of [await planned(current, "会员借用库存的展示方式", plan), await run()]) {
        assert.deepEqual(assertDraft(blocks), page({ kind: "list", titleField: "name", statusField: "status", emphasis: ["renewal"],
            sections: [{ title: "分组 1", columns: 1, fields: ["contact", "owner"] }] }))
        assert.deepEqual(blocks.find(b => b.kind === "draft")?.reuse, { ...edit, targetId: "member" })
    }
    assert.ok(!(await run("member")).some(b => b.kind === "draft"))
    assert.deepEqual(current, page())
})

test("scripted fields never transfer their descriptor when borrowing or copying", async () => {
    const current = page()
    const inventory = current.components[1]
    assert.ok(inventory?.type === "table")
    const q = current.queries[1]!
    const spec = { version: 1, kind: "browser-js", scope: "value", output: "text", target: "quantity" } as const
    inventory.transforms = [{ ...spec, id: randomUUID(), digest: "a".repeat(43),
        bindingFingerprint: transformFingerprint(inventory, q, spec, "sqlite", resolveQueryTable(q, schema.tables, "sqlite")) }]
    inventory.columns = [{ field: "quantity", width: 150 }, { field: "warehouse", width: 130 }]
    const borrowed = assertDraft(await planned(current, "借用库存布局", { type: "component.update", componentId: "member", changes: { recordEdit: { kind: "borrow", sourceId: "inventory", fields: stockToMember } } }))
    const destination = borrowed.components[0]
    assert.ok(destination?.type === "table")
    assert.equal(destination.transforms, undefined)
    assert.deepEqual(destination.columns, columns)
    assert.deepEqual(borrowed.components[1], inventory)
    const duplicate = await planned(current, "复制库存风险清单", { type: "component.copy", componentId: "inventory" })
    assert.ok(!duplicate.some(block => block.kind === "draft"))
    assert.deepEqual(current.components[1], inventory)
})

test("row editing only appears when its prefill fields are rendered", () => {
    function check(current: WorkspaceDocument, row: boolean, toolbar = true) {
        const component = current.components[0]
        assert.ok(component?.type === "table")
        assert.deepEqual(recordEntryVisibility(component), { row, toolbar })
        assert.equal(projectTarget(current, "member").context.rowEdit, row || undefined)
    }
    check(page(), true)
    check(page({ kind: "list", titleField: "name" }), true)
    check(page({ ...cards, sections: [] }), false)
    check(page({ ...cards, sections: [{ title: "联系", columns: 1, fields: ["contact"] }] }), false)
    check(page({ ...cards, emphasis: ["owner"], sections: [] }), true)
    for (const current of [page(), page(null)]) {
        const component = current.components[0]
        assert.ok(component?.type === "table")
        component.columns?.push({ field: "owner", hidden: true })
        check(current, false, !component.recordView)
    }
})

test("AI layouts reject hidden fields in new, whole and selected proposals while preserving recoverable saved state", async () => {
    const hidden = [{ field: "name", hidden: true }]
    const view = { kind: "cards", titleField: "name" }
    const created = await scriptedTurn(source, task, "create", () => ({
        version: 3, title: "会员", queries: [{ id: "members", datasourceId: id, sql: query("members", members).sql }],
        components: [{ ...memberTable, recordView: view, columns: hidden }],
    }), "members")
    assert.ok(!created.some(b => b.kind === "draft"))
    for (const targetComponentId of [undefined, "member"]) {
        const current = page(null)
        const member = current.components[0]
        assert.ok(member?.type === "table")
        member.columns = hidden
        const edit = { ...task, current, targetComponentId }
        for (const layout of [view, { kind: "list", titleField: "tier", emphasis: ["name"] },
            { kind: "cards", titleField: "tier", sections: [{ title: "联系", columns: 1, fields: ["name"] }] }]) {
            const blocked = await scriptedTurn(source, edit, "operations", () => ({ operations: [update("member", layout)] }))
            assert.ok(!blocked.some(b => b.kind === "draft"))
            assert.equal(member.recordView, undefined)
        }
        const reveal = { type: "component.update", componentId: "member", changes: { columns: [{ field: "name", hidden: false }] } }
        const visible = await scriptedDraft(source, edit, "operations", () => ({ operations: [reveal, update("member", view)] }))
        const hide = await scriptedTurn(source, { ...edit, current: visible }, "operations",
            () => ({ operations: [{ ...reveal, columns: hidden }] }))
        assert.ok(!hide.some(b => b.kind === "draft"))
        member.recordView = { kind: "cards", titleField: "name" }
        const renamed = await scriptedDraft(source, edit, "operations",
            () => ({ operations: [{ type: "component.update", componentId: "member", changes: { title: "新标题" } }] }))
        assert.equal(renamed.components[0]!.title, "新标题")
        const recovered = await scriptedDraft(source, edit, "operations", () => ({ operations: [reveal] }))
        assert.deepEqual(recovered, visible)
    }
})

async function editLayout(current: WorkspaceDocument, operations: object[], targetComponentId?: string) {
    let report: TaskProgress | undefined
    const assistant = new WorkspaceAssistant(source, () => ({
        async request(context) {
            assert.doesNotMatch(JSON.stringify(context), /private-/)
            const prompt = context as { purpose?: string; results: unknown[] }
            if (targetComponentId) assert.doesNotMatch(JSON.stringify(context), /inventory|keyField|updateEntry|"form":\s*\{/)
            if (prompt.purpose === "explain_failure") return { kind: "finish", blocks: [{ kind: "explanation", text: "未找到已核实的目标入口。" }] }
            if (!prompt.results.length) return toolCall("describe_workspace", {})
            return toolCall("propose_workspace", { operations })
        },
    }))
    const input = assistantInput({ ...task, current, targetComponentId })
    if (current.components.some(c => c.type === "table" && c.transforms?.length)) {
        input.editor = { kind: "saved", document: current, localRevision: 0, workspaceId: randomUUID(), revision: 1 }
    }
    const blocks = await assistant.turn(input, {
        ...turnOptions, transformProtocol: true, onFeedback(value) { report = value.taskProgress },
    })
    assert.equal(report, undefined)
    return assertDraft(blocks)
}

test("a card layout retains the chosen roles, section columns and fields without changing siblings", async () => {
    const view = { ...cards, sections: [{ titleRef: 1, columns: 3, fields: ["owner"] }] }
    const original = page()
    const draft = await editLayout(original, [update("member", view)])
    assert.partialDeepStrictEqual(draft.components[0], { recordView: { ...cards,
        sections: [{ title: cards.sections[0]!.title, columns: 3, fields: ["owner"] }] } })
    assert.deepEqual(draft.components[1], original.components[1])
})

test("selected layout edits retain row buttons without sharing protected form settings or siblings", async () => {
    for (const entry of ["both", "row", "toolbar"] as const) {
        const original = page(null)
        const table = original.components[0]
        assert.ok(table?.type === "table" && table.form)
        table.form.updateEntry = entry
        const operations = [update("member", { kind: "cards", titleField: "name", statusField: "owner", sections: [] })]
        const result = await editLayout(original, operations, "member")
        const updated = result.components[0]
        assert.ok(updated?.type === "table")
        assert.deepEqual(updated.form, table.form)
        assert.deepEqual(result.components[1], original.components[1])
    }
})
