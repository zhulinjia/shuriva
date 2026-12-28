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
    assertDraft, assistantInput, fixturePrepareRead, fixtureSchema, scriptedDraft, scriptedTurn, toolCall, turnOptions,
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
    { field: "status", group: "private-column-group", rules: [{ when: [{ operator: "eq", value: "private-match" }], color: "red" }] },
    { field: "notes", dictionary: [{ value: "private-value", label: "private-label", color: "gold" }] },
]
function query(table: string, fields: string[]) {
    return { id: table, datasourceId: id, table, fields, operation: queryOperation, identity: "id",
        sql: "SELECT " + fields.join(", ") + " FROM " + table }
}
const memberTable = { type: "table", id: "member", title: "会员续费卡", queryId: "members" }
const stockTable = { type: "table", id: "inventory", title: "库存风险清单", queryId: "stock" }
function page(view: object | null = cards) {
    return workspaceDocumentSchema.parse({
        version: 2, title: task.instruction, queries: [query("members", members), query("stock", stock)],
        components: [{ ...memberTable, columns, form, ...(view && { recordView: view }) }, { ...stockTable, recordView: list }],
    })
}
function update(componentId: string, recordView: object | null) {
    return { type: "component.update", componentId, changes: { recordView } }
}

test("a reviewed copy is a new independent component and cannot inherit the original edit entry", async () => {
    let report: TaskProgress | undefined
    const assistant = new WorkspaceAssistant(source, () => ({
        async planEdit() {
            return toolCall("plan_workspace", { delivery: { goal: "edit", requirements: [
                { requirement: "复制记录", proof: "copy" }, { requirement: "为副本增加行编辑", proof: "rowEdit" },
            ] }, actions: [{ kind: "copy", targetId: "member" }] })
        },
        async request(context) {
            const { expected } = context as { expected: { possibleRefs: string[] }[] }
            assert.equal(expected[0]?.possibleRefs.length, 1)
            assert.equal(expected[1]?.possibleRefs.length, 0)
            return toolCall("review_delivery", { decision: "deliver", items: [
                { taskId: "t1", status: "completed", refs: expected[0]?.possibleRefs },
                { taskId: "t2", status: "blocked", reason: "副本未配置表单", suggestion: "请补充可编辑字段" },
            ] })
        },
    }))
    const blocks = await assistant.turn(assistantInput({ ...task, current: page() }), { ...turnOptions, onFeedback(f) { report = f.taskProgress } })
    const copy = assertDraft(blocks).components[1]
    assert.ok(copy?.type === "table" && !copy.form)
    assert.deepEqual(report?.items[0]?.evidence, [{ kind: "copy", componentId: copy.id }])
    assert.equal(report?.items[1]?.status, "blocked")
})

test("record layout discovery exposes create and edit contracts and keeps API results table-only", async () => {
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
    const api = workspaceDocumentSchema.parse({ version: 2, title: "目录", components: [memberTable],
        queries: [{ id: "members", datasourceId: id, operation: queryOperation, table: "members", fields: members, api: { revision: "a".repeat(64) } }] })
    assert.ok(!planningCapabilities(api.components, api).member?.includes("recordView"))
    assert.ok(!workspaceDocumentSchema.safeParse({ ...api, components: [{ ...memberTable, recordView: cards }] }).success)
})

test("create membership cards and inventory list from field metadata alone", async () => {
    for (const [component, fields, recordView] of [[memberTable, members, cards], [stockTable, stock, list]] as const) {
        const { sql } = query(component.queryId, fields)
        const draft = await scriptedDraft(source, task, "create", observed => {
            assert.doesNotMatch(JSON.stringify(observed), /private-|recordValues/)
            return { version: 2, title: component.title, queries: [{ id: component.queryId, datasourceId: id, sql }],
                components: [{ ...component, recordView }] }
        }, component.queryId)
        assert.deepEqual(draft.components, [{ ...component, recordView }])
    }
})

test("whole and selected edits retain form, format rules and redacted titles even when moving fields", async () => {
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
        return { version: 2, title: "调整分组", queries: [{ id: "members" }, { id: "stock" }], components }
    })
    assert.deepEqual(replaced, { ...initial, title: "调整分组" })
    assert.deepEqual(initial, page())
    const scope = displayScope(initial)
    for (const title of ["private-members", "private-stock", "private-column-group", "private-match", "private-label"]) {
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
        async planEdit(context) {
            const plan = context as { capabilities: { inventory: string[] } }
            assert.ok(plan.capabilities.inventory.includes("recordView"))
            assert.doesNotMatch(JSON.stringify(context), /private-|members|renewal/)
            return toolCall("plan_workspace", { actions: [{ kind: "update", aspect: "recordView", targetId: "inventory" }] })
        },
        async request(context) {
            assert.doesNotMatch(JSON.stringify(context), /private-|members|renewal/)
            return toolCall("propose_workspace", { mode: "operations", candidate: { operations: [update("inventory", list)] } })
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
        async planEdit(context) {
            assert.doesNotMatch(JSON.stringify(context), /private-|bindingFingerprint|browser-js/)
            if (targetComponentId) assert.doesNotMatch(JSON.stringify(context), /"stock"|"inventory"|"borrowLayout"/)
            return toolCall("plan_workspace", { actions: [action] })
        },
        async request() { return assert.fail("A local change must not ask the model to recreate the component") },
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
        const blocks = await planned(current, "把编号放在续费日期前面", { kind: "recordEdit", targetId: "member", edit }, selected)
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
    const blocks = await planned(current, "复制会员续费卡", { kind: "copy", targetId: "member" })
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
    const blocked = await planned(current, "复制会员续费卡", { kind: "copy", targetId: "member" })
    assert.ok(!blocked.some(b => b.kind === "draft"))
    assert.equal(current.components.length, 2)
})

const stockToMember = [["product", "name"], ["risk", "status"], ["quantity", "renewal"], ["warehouse", "contact"], ["manager", "owner"]]
    .map(([from, to]) => ({ from, to }))

test("borrowing prompts review for exact role mappings and leaves the destination form in place", async () => {
    const current = page()
    const fields = stockToMember
    const edit = { kind: "borrow", sourceId: "inventory", fields }
    const plan = { kind: "recordEdit", targetId: "member", edit }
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

test("scripted fields never transfer their descriptor or value format when borrowing, and copies drop scripts", async () => {
    const current = page()
    const inventory = current.components[1]
    assert.ok(inventory?.type === "table")
    const q = current.queries[1]!
    const spec = { version: 1, kind: "browser-js", scope: "value", output: "text", target: "quantity" } as const
    inventory.transforms = [{ ...spec, id: randomUUID(), digest: "a".repeat(43),
        bindingFingerprint: transformFingerprint(inventory, q, spec, "sqlite", resolveQueryTable(q, schema.tables, "sqlite")) }]
    inventory.columns = [{ field: "quantity", format: "number" }, { field: "warehouse", format: "badge" }]
    const borrowed = assertDraft(await planned(current, "借用库存的展示和通用格式", { kind: "recordEdit", targetId: "member",
        edit: { kind: "borrow", sourceId: "inventory", fields: stockToMember, formats: true } }))
    const destination = borrowed.components[0]
    assert.ok(destination?.type === "table")
    assert.equal(destination.transforms, undefined)
    assert.deepEqual(destination.columns, [...columns, { field: "contact", format: "badge" }])
    assert.deepEqual(borrowed.components[1], inventory)
    const duplicate = assertDraft(await planned(current, "复制库存风险清单", { kind: "copy", targetId: "inventory" }))
    const copy = duplicate.components[2]
    assert.ok(copy?.type === "table")
    assert.equal(copy.transforms, undefined)
    assert.deepEqual(duplicate.components[1], inventory)
})

test("row editing only appears when its prefill fields are rendered", () => {
    function check(current: WorkspaceDocument, row: boolean) {
        const component = current.components[0]
        assert.ok(component?.type === "table")
        assert.deepEqual(recordEntryVisibility(component), { row, toolbar: true })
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
        component.columns?.push({ field: "owner", format: "maskedPhone" })
        check(current, !component.recordView)
    }
})

test("AI layouts reject hidden fields in new, whole and selected proposals while preserving recoverable saved state", async () => {
    const hidden = [{ field: "name", hidden: true }]
    const view = { kind: "cards", titleField: "name" }
    const created = await scriptedTurn(source, task, "create", () => ({
        version: 2, title: "会员", queries: [{ id: "members", datasourceId: id, sql: query("members", members).sql }],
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
        const reveal = { type: "table.columns", componentId: "member", columns: [{ field: "name", hidden: false }] }
        const visible = await scriptedDraft(source, edit, "operations", () => ({ operations: [reveal, update("member", view)] }))
        const hide = await scriptedTurn(source, { ...edit, current: visible }, "operations",
            () => ({ operations: [{ ...reveal, columns: hidden }] }))
        assert.ok(!hide.some(b => b.kind === "draft"))
        member.recordView = { kind: "cards", titleField: "name" }
        const renamed = await scriptedDraft(source, edit, "operations",
            () => ({ operations: [{ type: "component.rename", componentId: "member", title: "新标题" }] }))
        assert.equal(renamed.components[0]!.title, "新标题")
        const recovered = await scriptedDraft(source, edit, "operations", () => ({ operations: [reveal] }))
        assert.deepEqual(recovered, visible)
    }
})

type Fact = { ref: string; componentId: string; kind: string; field?: string; layout?: unknown; colored?: number }
async function review(current: WorkspaceDocument, operations: object[], requirements: string[], proofs: string[],
    choose: (facts: Fact[]) => object[], complete = false, targetComponentId?: string) {
    let report: TaskProgress | undefined
    let reviews = 0
    const delivery = { goal: "edit", requirements: requirements.map((requirement, i) => ({ requirement, proof: proofs[i] })) }
    const assistant = new WorkspaceAssistant(source, () => ({
        async request(context) {
            assert.doesNotMatch(JSON.stringify(context), /private-/)
            const prompt = context as { purpose?: string; facts: Fact[]; results: unknown[] }
            if (prompt.purpose === "review_delivery") {
                reviews++
                return toolCall("review_delivery", { decision: "deliver",
                    items: choose(prompt.facts).map((item, i) => ({ taskId: "t" + (i + 1), ...item })) })
            }
            if (!prompt.results.length) return toolCall("describe_workspace", { delivery })
            const taskProgress = { items: [{ id: "t1", requirement: requirements[0], status: "completed", componentIds: ["member"] }] }
            const targets = proofs.map((kind, i) => ({
                taskId: "t" + (i + 1), kind, componentId: kind === "list" ? "inventory" : "member",
                ...(kind === "column" ? { field: complete ? "notes" : "owner" } :
                    kind === "color" || kind === "dictionary" ? { field: "status" } : {}),
            }))
            return toolCall("propose_workspace", { mode: "operations", targets, candidate: { operations }, ...(complete && { taskProgress }) })
        },
    }))
    const input = assistantInput({ ...task, current, targetComponentId })
    if (current.components.some(c => c.type === "table" && c.transforms?.length)) {
        input.editor = { kind: "saved", document: current, localRevision: 0, workspaceId: randomUUID(), revision: 1 }
    }
    const blocks = await assistant.turn(input, {
        ...turnOptions, transformProtocol: true, onFeedback(value) { report = value.taskProgress },
    })
    return { blocks, reviews, report }
}

test("style proofs require raw values and respect every AND / any OR condition including compareField", async () => {
    const absent = { field: "name", operator: "eq" as const, value: "private-match" }
    const masked = { operator: "eq" as const, compareField: "owner" }
    const local = { operator: "eq" as const, value: "private-match" }
    for (const mode of ["missing", "mixed", "masked", "script"] as const) {
        const current = page(null)
        const member = current.components[0]
        assert.ok(member?.type === "table")
        const rules = mode === "mixed" ? [
            { color: "blue" as const, when: [absent, local] },
            { color: "gold" as const, join: "or" as const, when: [masked, absent] },
            { color: "red" as const, join: "or" as const, when: [masked, local] },
        ] : [{ color: "red" as const, when: [mode === "missing" ? absent : local] }]
        member.columns = [{ field: "owner", format: "maskedPhone" }, { field: "status", rules,
            ...(mode === "masked" && { format: "maskedPhone" as const }),
            ...((mode === "masked" || mode === "script") && {
                dictionary: [{ value: "private-value", label: "private-label", color: "gold" as const }],
            }) }]
        if (mode === "script") {
            const q = current.queries[0]!
            const spec = { version: 1, kind: "browser-js", scope: "value", output: "text", target: "status" } as const
            member.transforms = [{ ...spec, id: randomUUID(), digest: "a".repeat(43),
                bindingFingerprint: transformFingerprint(member, q, spec, "sqlite", resolveQueryTable(q, schema.tables, "sqlite")) }]
        }
        const view = { kind: mode === "mixed" ? "list" : "cards", titleField: "status", sections: [],
            ...(mode === "mixed" && { subtitleField: "owner" }) }
        const checked = await review(current, [update("member", view)], ["状态配色"], ["color"], facts => {
            const field = facts.filter(f => f.componentId === "member" && f.field === "status")
            assert.ok(field.some(f => f.kind === "column"))
            assert.ok(!field.some(f => f.kind === "dictionary"))
            const color = field.find(f => f.kind === "color")
            if (mode === "mixed") {
                assert.equal(color?.colored, 1)
                return [{ status: "completed", refs: [color.ref] }]
            }
            assert.equal(color, undefined)
            return [{ status: "blocked", reason: "配色无法生效", suggestion: "请核对展示字段" }]
        })
        assertDraft(checked.blocks)
        assert.equal(checked.reviews, 1)
        assert.equal(checked.report?.items[0]?.status, mode === "mixed" ? "completed" : "blocked")
    }
})

test("review sees layout roles, group structure, usable edits and only fields displayed in the card", async () => {
    const view = { ...cards, sections: [{ titleRef: 1, columns: 3, fields: ["owner"] }] }
    const proofs = ["cards", "recordSections", "list", "rowEdit", "column"]
    const checked = await review(page(), [update("member", view)],
        ["会员卡", "三列分组", "库存风险清单", "逐个编辑", "显示负责人"], proofs, facts => {
            assert.doesNotMatch(JSON.stringify(facts), /SELECT|keyField|dictionary|contact|notes/)
            const member = facts.filter(f => f.componentId === "member")
            assert.deepEqual(member.filter(f => f.kind === "column").map(f => f.field), ["name", "tier", "status", "renewal", "owner"])
            assert.deepEqual(member.find(f => f.kind === "cards")?.layout, {
                titleField: "name", subtitleField: "tier", statusField: "status", emphasis: ["renewal"],
                sections: [{ columns: 3, fields: ["owner"] }],
            })
            return proofs.map(kind => ({ status: "completed", refs: [facts.find(f =>
                f.kind === kind && (kind !== "column" || f.field === "owner"))!.ref] }))
        })
    assertDraft(checked.blocks)
    assert.equal(checked.reviews, 1)
    assert.deepEqual(checked.report?.items.map(i => i.evidence?.[0]?.kind), proofs)
})

test("an omitted field or a masked input cannot prove column, dictionary, color or edit completion", async () => {
    const current = page()
    const member = current.components[0]
    assert.ok(member?.type === "table")
    member.columns?.push({ field: "owner", format: "maskedPhone" })
    const operations = [update("member", { kind: "list", titleField: "owner", sections: [] })]
    for (const proof of ["column", "dictionary", "color"]) {
        const checked = await review(current, operations, ["展示备注信息"], [proof], facts => {
            const member = facts.filter(f => f.componentId === "member")
            assert.ok(!member.some(f => f.field === "notes" || f.kind === "rowEdit" || f.kind === "recordSections"))
            return [{ status: "blocked", reason: "备注未展示", suggestion: "请添加到分组" }]
        }, true)
        assertDraft(checked.blocks)
        assert.equal(checked.reviews, 1)
        assert.equal(checked.report?.items[0]?.status, "blocked")
    }
    for (const proof of ["rowEdit", "recordSections", "cards"]) {
        const checked = await review(current, operations, ["修改记录"], [proof], () => [], true)
        assert.equal(checked.reviews, 0)
        assert.notEqual(checked.report?.items[0]?.status, "completed")
    }
})

test("selected layout edits can prove retained row buttons without sharing the protected form or siblings", async () => {
    for (const entry of ["both", "row", "toolbar"] as const) {
        const original = page(null)
        const table = original.components[0]
        assert.ok(table?.type === "table" && table.form)
        table.form.updateEntry = entry
        const operations = [update("member", { kind: "cards", titleField: "name", statusField: "owner", sections: [] })]
        const checked = await review(original, operations, ["会员卡", "保留单条编辑"], ["cards", "rowEdit"], facts => {
            assert.doesNotMatch(JSON.stringify(facts), /inventory|toolbarEdit|keyField|updateEntry|"form"|SELECT/)
            const button = facts.find(fact => fact.kind === "rowEdit")
            assert.equal(!!button, entry !== "toolbar")
            return [
                { status: "completed", refs: [facts.find(fact => fact.kind === "cards")!.ref] },
                button ? { status: "completed", refs: [button.ref] } :
                    { status: "blocked", reason: "当前没有行编辑按钮", suggestion: "请先配置单条编辑入口" },
            ]
        }, false, "member")
        const result = assertDraft(checked.blocks)
        assert.equal(checked.reviews, 1)
        assert.equal(checked.report?.items[1]?.status, entry === "toolbar" ? "blocked" : "completed")
        const updated = result.components[0]
        assert.ok(updated?.type === "table")
        assert.deepEqual(updated.form, table.form)
        assert.deepEqual(result.components[1], original.components[1])
    }
})
