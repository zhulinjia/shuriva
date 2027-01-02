import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { prepareSources } from "../../server/ai/generation-sources.js"
import { projectTarget, targetCapabilities } from "../../server/ai/targeted-edit.js"
import { WorkspaceTools } from "../../server/ai/workspace-tools.js"
import type { DatasourceSchema } from "../../shared/schemas/datasource-metadata.js"
import { workspaceDocumentSchema, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import type { TaskProgress } from "../../shared/schemas/task-progress.js"
import { allowsPatch, planningCapabilities, recordEntryVisibility } from "../../shared/schemas/workspace-blocks/capabilities.js"
import {
    assertClarification, assertDraft, assistantInput, fixturePrepareRead, fixtureSchema, scriptedDraft, scriptedTurn,
    toolCall, turnOptions, unavailableExplanation,
} from "../fixtures/assistant-input.js"
import { documentFor } from "./fixture.js"

const id = randomUUID()
const schema: DatasourceSchema = fixtureSchema({
    tables: [{ name: "records", kind: "table" as const, columns: [
        { name: "id", type: "INTEGER", nullable: false, primaryKeyPosition: 1 },
        { name: "name", type: "TEXT" }, { name: "status", type: "TEXT" },
    ] }],
    warnings: [],
})
const source = {
    getPublic: () => ({ id, engine: "sqlite" as const, name: "records" }),
    describe: async () => schema, isScopeCurrent: () => true, prepareRead: fixturePrepareRead,
}

test("database entry discovery exposes draft binding and confirmation, never an execution tool", async () => {
    const signal = new AbortController().signal
    const scope = await prepareSources(source, new Set([id]), signal)
    const tools = new WorkspaceTools({ signal, sources: scope.toolSources(), getDataset: scope.getDataset.bind(scope) })
    const result = tools.run("list_workspace_capabilities", { category: "interaction" })
    assert.ok(result.ok)
    assert.match(JSON.stringify(result.data), /recordEntry.*table\.form.*keyField.*insert.*standalone.*form.*button.*授权和预检确认/)
    assert.match(JSON.stringify(result.data), /updateEntry.*row.*toolbar.*both/)
    assert.ok(!Object.keys(tools.tools).some(name => /execute|authorize/.test(name)))
})

const fields = [{ field: "name", label: "private-field-label", required: true }]
const form = { keyField: "id", fields, operations: ["insert", "update"], updateEntry: "toolbar" }
const template = documentFor(id)
function page(updateEntry?: string) {
    return workspaceDocumentSchema.parse({ ...template, components: [
        { ...template.components[0], ...(updateEntry && { form: { ...form, updateEntry } }) },
        { type: "count", queryId: "records", id: "sibling", title: "private-sibling" },
    ] })
}
const selected = { instruction: "切换所选表的行编辑按钮", datasourceIds: [id], targetComponentId: "table" }

test("a selected row-edit shortcut changes only the requested switch with no extra model request", async () => {
    const current = page("toolbar")
    let report: TaskProgress | undefined
    let calls = 0
    const assistant = new WorkspaceAssistant(source, () => ({
        async request(context) {
            calls++
            assert.doesNotMatch(JSON.stringify(context), /private-field-label|private-sibling|"form"|updateEntry/)
            return toolCall("propose_workspace", { operations: [{ type: "component.update", componentId: "table", changes: { rowEdit: true } }] })
        },
    }))
    const blocks = await assistant.turn(assistantInput({ ...selected, current }), { ...turnOptions, onFeedback(f) { report = f.taskProgress } })
    assert.deepEqual(assertDraft(blocks), page("both"))
    assert.equal(calls, 1)
    assert.equal(report, undefined)
})

test("selected row editing projects just a toggle and restores the original binding unchanged", async () => {
    const toggle = (current: WorkspaceDocument, enabled: boolean, more: object[] = []) => {
        const assistant = new WorkspaceAssistant(source, () => ({
            async request(context, options) {
                if (options.finishMode === "explanation") return unavailableExplanation(context, options)
                const plan = context as { capabilities: { table: string[] }; componentScope: { rowEdit?: boolean } }
                const table = current.components[0]
                assert.ok(table?.type === "table")
                const mode = table.form?.updateEntry
                const expected = mode === "toolbar" || mode === "both" ? mode === "both" : undefined
                assert.equal(plan.componentScope.rowEdit, expected)
                assert.equal(plan.capabilities.table.includes("changes.rowEdit"), expected !== undefined)
                assert.doesNotMatch(JSON.stringify(context), /private-field-label|private-sibling|"form"|updateEntry/)
                return toolCall("propose_workspace", { operations: [{ type: "component.update", componentId: "table", changes: { rowEdit: enabled } }, ...more] })
            },
        }))
        return assistant.turn(assistantInput({ ...selected, current }), turnOptions)
    }
    const original = page("toolbar")
    const draft = assertDraft(await toggle(original, true))
    assert.deepEqual(draft, page("both"))
    assert.deepEqual(original, page("toolbar"))
    assert.deepEqual(assertDraft(await toggle(draft, false)), original)
    assert.equal((await toggle(draft, true))[0]?.kind, "text")
    assertClarification(await toggle(page("row"), false))
    assertClarification(await toggle(page(), true))
    assertClarification(await toggle(original, true, [{ type: "component.update", componentId: "table", changes: { title: "Other" } }]))
})

test("a direct targeted proposal cannot supply, clear or expand the protected form", async () => {
    for (const replacement of [null, form, { ...form, updateEntry: "both" }]) {
        const current = page("row")
        const result = await scriptedTurn(source, { ...selected, current }, "operations", observed => {
            assert.doesNotMatch(JSON.stringify(observed), /private-field-label|private-sibling|"form"/)
            return { operations: [{ type: "component.update", componentId: "table", changes: { form: replacement } }] }
        })
        assert.ok(!result.some(b => b.kind === "draft"))
        assert.deepEqual(current, page("row"))
    }
})

test("a bound form alone cannot prove a usable row button in a partial view or with hidden inputs", () => {
    const initial = page("both")
    const check = (settings: object, row: boolean, toolbar: boolean) => {
        const current = workspaceDocumentSchema.parse({ ...initial, components: [{ ...initial.components[0], ...settings }] })
        const table = current.components[0]
        assert.ok(table?.type === "table")
        assert.deepEqual(recordEntryVisibility(table), { row, toolbar })
        assert.equal(projectTarget(current, "table").context.rowEdit, row || undefined)
    }
    check({ recordView: { kind: "list", titleField: "name" } }, true, true)
    check({ recordView: { kind: "cards", titleField: "name" } }, true, true)
    check({ recordView: { kind: "kanban", titleField: "name", groupField: "status" } }, false, true)
    check({ recordView: { kind: "alert", valueField: "id", operator: "lt", threshold: 10 } }, false, false)
    check({ columns: [{ field: "name", hidden: true }] }, false, true)
    check({ layout: { hidden: true } }, false, false)
})

test("generated columns preclude an editing proposal even outside the selected projection", async () => {
    for (const hidden of [false, true]) {
        const metadata = structuredClone(schema)
        const columns = metadata.tables[0]!.columns
        if (hidden) columns.push({ name: "hidden_generated", type: "TEXT", generated: true })
        else columns[2]!.generated = true
        const restricted = { ...source, describe: async () => metadata }
        const result = await scriptedTurn(restricted, { instruction: "给这一行加编辑", datasourceIds: [id], current: page() },
            "operations", () => ({ operations: [{ type: "component.update", componentId: "table", changes: {
                form: { keyField: "id", operations: ["update"], updateEntry: "row", fields: [{ field: "status" }] },
            } }] }))
        assert.ok(!result.some(b => b.kind === "draft"))
        assert.doesNotMatch(JSON.stringify(result), /hidden_generated/)
    }
})

test("a changed physical write restriction invalidates the turn before delivering an entry", async () => {
    const physical = structuredClone(schema)
    const signal = new AbortController().signal
    const scope = await prepareSources({ ...source, describe: async () => structuredClone(physical) }, new Set([id]), signal)
    await scope.assertStructureCurrent(signal)
    physical.tables[0]!.columns[2]!.generated = true
    await assert.rejects(scope.assertStructureCurrent(signal), { reason: "ai_source_scope_changed" })
})

test("workspace edits can add or remove a single-row form and cannot omit the update scope", async () => {
    const proposal = (current: WorkspaceDocument, value: object | null) =>
        scriptedTurn(source, { instruction: "修改编辑入口", datasourceIds: [id], current }, "operations", () => ({
            operations: [{ type: "component.update", componentId: "table", changes: { form: value } }],
        }))
    const edited = assertDraft(await proposal(page(), { ...form, updateEntry: "row" }))
    assert.deepEqual(edited, page("row"))
    assert.deepEqual(assertDraft(await proposal(edited, null)), page())
    const missing = await proposal(edited, { fields, operations: ["update"], keyField: "id" })
    assert.ok(!missing.some(b => b.kind === "draft"))
    assert.deepEqual(edited, page("row"))
})

test("a combined edit adds an independent button first and proves the two actual entries without exposing form data", async () => {
    const current = page()
    const operations = [
        { type: "component.update", componentId: "table", changes: { form: { ...form, operations: ["update"], updateEntry: "row" } } },
        { type: "query.add", query: { id: "new-query", datasourceId: id, sql: template.queries[0]!.sql } },
        { type: "component.add", beforeId: "table", component: { id: "create", type: "table", title: "新增记录", queryId: "new-query",
            form: { keyField: "id", operations: ["insert"], fields, standalone: "button" } } },
    ]
    let report: TaskProgress | undefined
    const assistant = new WorkspaceAssistant(source, () => ({
        async request(context) {
            const prompt = context as { results: unknown[] }
            assert.doesNotMatch(JSON.stringify(context), /private-field-label/)
            if (!prompt.results.length) return toolCall("describe_dataset", { sourceId: id, tableName: "records" })
            return toolCall("propose_workspace", { operations })
        },
    }))
    const blocks = await assistant.turn(assistantInput({ instruction: "增加行编辑和顶部新增按钮", current, datasourceIds: [id] }),
        { ...turnOptions, onFeedback(value) { report = value.taskProgress } })
    const draft = assertDraft(blocks)
    assert.equal(draft.components[0]?.id, "create")
    assert.equal(draft.queries.length, 2)
    assert.equal(report, undefined)
    assert.partialDeepStrictEqual(draft.components[0], { form: { standalone: "button", operations: ["insert"] } })
    assert.partialDeepStrictEqual(draft.components[1], { form: { updateEntry: "row", operations: ["update"] } })
})

test("standalone form and button proposals validate only with an independent insert binding", async () => {
    const template = documentFor(id)
    for (const standalone of ["form", "button"]) {
        const form = { standalone, keyField: "id", operations: ["insert"], fields: [{ field: "name", input: "text" }] }
        const component = { ...template.components[0], form }
        const document = workspaceDocumentSchema.parse({ ...template, components: [component] })
        const { id: queryId, datasourceId, sql, limit } = document.queries[0]!
        const proposal = { ...document, queries: [{ id: queryId, datasourceId, sql, limit }] }
        const actions = planningCapabilities(document.components, document)
        assert.deepEqual(actions.table, ["rename", "move", "resize", "remove", "form"])
        assert.ok(!allowsPatch(document.components[0]!, { columns: [] }))
        const target = projectTarget(document, "table")
        assert.equal(target.context.standalone, standalone)
        assert.equal(target.context.queryReadOnly, true)
        assert.deepEqual(targetCapabilities(target, planningCapabilities(target.document.components, target.document)), { table: ["rename", "resize"] })
        const instruction = standalone === "form" ? "给我一块单独的姓名录入区域" : "只放个按钮，点开再填新记录"
        const submit = (candidate: unknown) => scriptedDraft(source, { instruction, datasourceIds: [id] },
            "create", () => candidate, "records")
        assert.deepEqual(await submit(proposal), document)
        await assert.rejects(submit({ ...proposal, components: [{ ...component, form: { ...form, operations: ["update"] } }] }))
        await assert.rejects(submit({ ...proposal, components: [component, { ...template.components[0], id: "other" }] }))
    }
})
