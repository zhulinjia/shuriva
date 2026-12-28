import { readableField } from "../fixtures/native-query.js"
import { fixturePrepareRead } from "../fixtures/assistant-input.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { ReadActionCatalog } from "../../server/actions/read-catalog.js"
import { describeForModel } from "../../server/ai/candidate-editor.js"
import { queryDatasetInputSchema } from "../../server/ai/schemas/workspace-tool-input.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { retainPrivateColumns } from "../../server/ai/table-presentation.js"
import { prepareWorkspaceEdit } from "../../server/workspaces/editing/workspace-edit.js"
import { workspaceOperationsSchema } from "../../server/workspaces/editing/schemas/operations.js"
import { validateWorkspaceForSave } from "../../server/workspaces/runtime.js"
import { historyEntrySchema } from "../../server/workspaces/schemas/history.js"
import { storedWorkspaceDocumentSchema } from "../../shared/schemas/workspace-response.js"
import { describeVersionChanges } from "../../server/workspaces/version-changes.js"
import { versionLayout } from "../../server/workspaces/version-preview.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { comparableDisplayDocument, displayChanges } from "../../shared/display-plan/document.js"
import { workspaceDocumentSchema, workspaceProposalSchema } from "../../shared/schemas/workspace.js"
import { displayPlanSchema, type DisplayPlan, type DisplayRule } from "../../shared/schemas/workspace-blocks/display-plan.js"
import { versionPreviewSchema } from "../../shared/schemas/workspace-versions.js"
import { losesTableSettings } from "../../src/app/community/workspaces/table-edit-review.js"
import { assertClarification, assertDraft, scriptedTurn, assistantInput, finishDraft, scriptedDraft, toolCall, turnOptions, type MockContext } from "../fixtures/assistant-input.js"

const datasourceId = randomUUID()
const query = {
    id: "q",
    datasourceId,
    table: "items",
    fields: ["email", "status"],
    operation: { id: "data.query", version: 2 } as const,
    sql: "SELECT email, status FROM items",
}
const table = { type: "table", id: "t", queryId: "q", title: "明细" }
const plain = { field: "email", label: "邮箱", width: 160 }
const rule = (id: string, expected: string, value: string): DisplayRule => ({
    id, when: { op: "text.eq", input: { op: "cell" }, expected }, then: { op: "literal", value },
})
const first = rule("private-id", "private-match", "private-result")
const second = rule("private-id-2", "private-match-2", "private-result-2")
const plan = (...rules: DisplayRule[]): DisplayPlan => ({ version: 1, rules })
const configured = { ...plain, displayPlan: plan(first) }
const raw = (column: object) => ({ version: 2, title: "记录", queries: [query], components: [{ ...table, columns: [column] }] })
const parse = (column: object) => workspaceDocumentSchema.parse(raw(column))
const sources = {
    getPublic: (id: string) => ({ id, name: id, engine: "sqlite" as const }),
    describe: async () => ({
        tables: [{ name: query.table, columns: query.fields.map((name) => ({ name, type: "TEXT" })) }],
        warnings: [], preferences: { ...emptyDatasourcePreferences(), access: { version: 3 as const, tables: [{ name: query.table, columns: query.fields.map(readableField) }] } },
    }),
    prepareRead: fixturePrepareRead,
    isScopeCurrent: () => true,
}

test("stored column plans are not public model inputs for rows, creation, replacement or any operation batch", () => {
    const before = parse(plain)
    const rows = { sourceId: datasourceId, tableName: query.table, mode: "rows", fields: query.fields }
    assert.ok(queryDatasetInputSchema.safeParse({ ...rows, columns: [plain] }).success)
    assert.ok(!queryDatasetInputSchema.safeParse({ ...rows, columns: [configured] }).success)
    assert.ok(workspaceProposalSchema.safeParse(raw(plain)).success)
    assert.ok(workspaceDocumentSchema.safeParse(raw(configured)).success)
    assert.ok(!workspaceProposalSchema.safeParse(raw(configured)).success)

    const add = (column: object) => ({ type: "component.add", component: { ...table, id: "extra", columns: [column] } })
    const edit = (column: object) => ({ type: "table.columns", componentId: "t", columns: [column] })
    for (const valid of [add(plain), edit({ ...plain, width: 240 })]) {
        assert.ok(prepareWorkspaceEdit(before, { operations: [valid] }))
    }
    const rename = { type: "component.update", componentId: "t", changes: { title: "新标题" } }
    for (const invalid of [
        add(configured), edit(configured),
        { type: "column.display", componentId: "t", field: "email", displayPlan: plan(first) },
        { type: "column.display", componentId: "t", field: "email", change: { kind: "add", rule: first } },
        { type: "component.update", componentId: "t", changes: { columns: [configured] } },
    ]) {
        for (const operations of [[invalid], [rename, invalid]]) {
            assert.ok(!workspaceOperationsSchema.safeParse({ operations }).success)
            assert.equal(prepareWorkspaceEdit(before, { operations }), undefined)
        }
    }
    assert.deepEqual(before, parse(plain))
})

test("ordinary create and replace proposals reject private plans through the assistant's candidate path", async () => {
    for (const mode of ["create", "replace"] as const) {
        const current = mode === "replace" ? parse(plain) : undefined
        const task = { current, instruction: "设置明细表的邮箱列宽为 200", datasourceIds: [datasourceId] }
        const propose = (column: object) => scriptedTurn(sources, task, mode, () => ({ ...raw({ ...column, width: 200 }), queries: current ? [{ id: query.id }] : [{ id: query.id, datasourceId, sql: query.sql }] }), query.table)
        assert.deepEqual(assertDraft(await propose(plain)), parse({ ...plain, width: 200 }))
        assertClarification(await propose(configured))
    }
})

test("a rename must not replace the table ID and silently discard its rules in an unplanned turn", async () => {
    const current = parse(configured)
    const task = { current, instruction: "把明细表改名为清单", datasourceIds: [datasourceId] }
    const rename = (id: string) => ({ ...raw(plain), components: [{ ...table, id, title: "清单", columns: [plain] }] })
    const proposed = (id: string) => ({ ...rename(id), queries: [{ id: query.id }] })
    const safe = await scriptedDraft(sources, task, "operations", () => ({ operations: [{ type: "component.rename", componentId: table.id, title: "清单" }] }))
    assert.equal(losesTableSettings(current, safe), false)
    assert.deepEqual(displayChanges(current, safe), { version: 1, columns: [] })
    assertClarification(await scriptedTurn(sources, task, "replace", () => proposed("other")))
    assert.equal(losesTableSettings(current, workspaceDocumentSchema.parse(rename("other"))), true)
    assert.equal(losesTableSettings(current, parse(plain)), true)
})

test("editing a selected table preserves rules on the unselected source without exposing them", async () => {
    const other = randomUUID()
    const current = workspaceDocumentSchema.parse({
        ...raw(plain), queries: [query, { ...query, id: "other", datasourceId: other }],
        components: [...raw(plain).components, { ...table, id: "private-table", queryId: "other", columns: [configured] }],
    })
    let selected = false
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context) {
            const { results } = context as MockContext
            if (!selected) return !results.length ? toolCall("list_datasets", { sourceId: datasourceId })
                : { kind: "finish", blocks: [{ kind: "evidence", ref: "r1" }] }
            assert.doesNotMatch(JSON.stringify(context), /private-|displayPlan/)
            assert.ok(!JSON.stringify(context).includes(other))
            if (!results.length) return toolCall("describe_workspace", {})
            if (results.length === 1) return toolCall("propose_workspace", { mode: "operations",
                candidate: { operations: [{ type: "component.rename", componentId: "t", title: "清单" }] } })
            return finishDraft("r2")
        },
    }))
    const input = assistantInput({ current, datasourceIds: [datasourceId, other], instruction: "查看表" })
    const [catalog] = await assistant.turn(input, turnOptions)
    assert.ok(catalog?.kind === "evidence" && catalog.rows[0]?.objectRef)
    selected = true
    const [draft] = await assistant.turn({ ...input, instruction: "改名为清单",
        continuation: { objectRef: catalog.rows[0].objectRef } }, turnOptions)
    assert.ok(draft?.kind === "draft")
    const expected = structuredClone(current)
    expected.components[0]!.title = "清单"
    assert.deepEqual(draft.document, expected)
})

test("a disconnected independent source with an unchanged direct field rule does not block another table's edits", async () => {
    const other = randomUUID()
    const start = workspaceDocumentSchema.parse({
        ...raw(configured), queries: [query, { ...query, id: "other", datasourceId: other }],
        components: [...raw(configured).components, { ...table, id: "online", queryId: "other" }],
    })
    const catalog = new ReadActionCatalog()
    const access = { ...sources, execute: async () => [] }
    await validateWorkspaceForSave(access, start, catalog)
    const changed = structuredClone(start)
    changed.components[1]!.title = "改名"
    const disconnected = {
        ...access,
        describe: async (id: string) => {
            if (id === datasourceId) throw new Error("offline")
            return sources.describe()
        },
    }
    await validateWorkspaceForSave(disconnected, changed, catalog, start)
    const touched = changed.components[0]!
    assert.ok(touched.type === "table" && touched.columns)
    touched.columns[0]!.displayPlan!.rules[0]!.then.value = "改动"
    await assert.rejects(validateWorkspaceForSave(disconnected, changed, catalog, start), /offline/)
})

test("lost-response comparison tolerates server identities and object key ordering but still checks every edit", () => {
    const draft = parse(configured)
    const saved = structuredClone(draft)
    const target = saved.components[0]!
    assert.ok(target.type === "table" && target.columns)
    target.columns[0] = {
        field: plain.field, displayPlan: { ...plan({ ...structuredClone(first), id: randomUUID() }), bindingFingerprint: "x".repeat(43) },
        width: plain.width, label: plain.label,
    }
    const expected = comparableDisplayDocument(draft)
    assert.equal(comparableDisplayDocument(saved), expected)
    target.columns[0].displayPlan!.rules[0]!.then.value = "Changed"
    assert.notEqual(comparableDisplayDocument(saved), expected)
    assert.notEqual(comparableDisplayDocument({ ...draft, title: "其他修改" }), expected)
    assert.deepEqual(draft, parse(configured))
})

test("authorized model SQL and historical layouts omit private display predicates and invalid field-only columns", () => {
    const displayPlan = { ...plan(first), bindingFingerprint: "x".repeat(43) }
    for (const column of [{ ...plain, displayPlan }, { field: "email", displayPlan }]) {
        const original = parse(column)
        const model = describeForModel(original)
        const historical = versionLayout(original)
        assert.deepEqual(historical.displayColumns, [{ componentId: "t", field: "email" }])
        assert.doesNotMatch(JSON.stringify({ model, historical }), /private-|displayPlan|bindingFingerprint|x{43}/)
        assert.ok(versionPreviewSchema.safeParse(historical).success)
        assert.ok(!versionPreviewSchema.safeParse({ ...historical, document: original }).success)
        assert.equal(model.queries[0]?.sql, query.sql)
        assert.doesNotMatch(JSON.stringify(historical), /SELECT/)
        assert.ok(workspaceDocumentSchema.safeParse(model).success)
        assert.ok(workspaceProposalSchema.safeParse(model).success)
        assert.deepEqual(original, parse(column))
    }
})

test("ordinary model edits retain private plans on the same binding and never transplant them to another source", () => {
    const original = parse(configured)
    const patched = prepareWorkspaceEdit(original, {
        operations: [{ type: "table.columns", componentId: "t", columns: [{ field: "email", width: 250 }] }],
    })
    assert.deepEqual(patched?.document, parse({ ...configured, width: 250 }))
    const replacement = parse({ ...plain, label: "新名称" })
    retainPrivateColumns(original, replacement)
    assert.deepEqual(replacement, parse({ ...configured, label: "新名称" }))
    for (const changed of [{ datasourceId: randomUUID() }, { table: "another" }]) {
        const moved = parse(plain)
        Object.assign(moved.queries[0]!, changed)
        retainPrivateColumns(original, moved)
        assert.doesNotMatch(JSON.stringify(moved), /private-|displayPlan/)
    }
})

test("version descriptions record rule-only changes without revealing identities, conditions or replacement text", () => {
    const start = parse(plain)
    const added = parse(configured)
    const changed = parse({ ...plain, displayPlan: plan(rule(first.id, "private-match", "private-changed")) })
    for (const [before, after] of [[start, added], [added, changed], [changed, start]] as const) {
        const summary = describeVersionChanges(before, after).join("\n")
        assert.match(summary, /显示规则|展示规则|条件显示|条件展示/)
        assert.doesNotMatch(summary, /private-/)
    }
    assert.deepEqual(describeVersionChanges(added, structuredClone(added)), [])
})

test("a change list identifies only affected table columns even when aliases and query IDs are shared", () => {
    const start = parse(plain)
    const single = parse(configured)
    const manifest = (priorIds: string[], nextIds: string[]) => ({
        version: 1, columns: [{ componentId: "t", field: "email", priorIds, nextIds }],
    })
    assert.equal(displayChanges(start, parse({ ...plain, width: 180 })), undefined)
    assert.deepEqual(displayChanges(start, single), manifest([], [first.id]))
    assert.deepEqual(displayChanges(single, start), manifest([first.id], []))
    const changed = parse({ ...plain, displayPlan: plan(rule(first.id, "private-other", "private-result")) })
    assert.deepEqual(displayChanges(single, changed), manifest([first.id], [first.id]))
    const multi = parse({ ...plain, displayPlan: plan(first, second) })
    const reversed = parse({ ...plain, displayPlan: plan(second, first) })
    assert.deepEqual(displayChanges(multi, reversed), manifest([first.id, second.id], [second.id, first.id]))
    const sibling = { ...table, id: "sibling", columns: [{ ...plain, displayPlan: plan(second) }] }
    const withSibling = (doc: typeof single) => workspaceDocumentSchema.parse({ ...doc, components: [...doc.components, sibling] })
    assert.deepEqual(displayChanges(withSibling(single), withSibling(start)), manifest([first.id], []))
    assert.deepEqual(displayChanges(withSibling(start), withSibling(parse({ ...plain, width: 185 }))), { version: 1, columns: [] })
})

function fullPlan(index: number) {
    const rules = Array.from({ length: 8 }, (_, i) => rule("r" + index + "-" + i, String(i), ""))
    const result = plan(...rules)
    let remaining = 8192 - Buffer.byteLength(JSON.stringify(result))
    for (const entry of rules) {
        const bytes = Math.min(remaining, 1024)
        entry.then.value = "🪴".repeat(Math.floor(bytes / 4)) + "x".repeat(bytes % 4)
        remaining -= bytes
    }
    assert.equal(Buffer.byteLength(JSON.stringify(result)), 8192)
    return displayPlanSchema.parse(result)
}

test("the 64 KiB document budget covers all components even if each individual plan is valid", () => {
    const components = Array.from({ length: 8 }, (_, i) => ({
        ...table, id: "t" + i, columns: [{ field: "email", displayPlan: fullPlan(i) }],
    }))
    const atLimit = { ...raw(plain), components }
    const over = { ...atLimit, components: [...components, { ...table, columns: [configured] }] }
    for (const schema of [workspaceDocumentSchema, storedWorkspaceDocumentSchema]) {
        assert.ok(schema.safeParse(atLimit).success)
        assert.ok(!schema.safeParse(over).success)
    }
    const history = { workspaceId: randomUUID(), revision: 1, direction: "undo" }
    assert.ok(historyEntrySchema.safeParse({ ...history, document: atLimit }).success)
    assert.ok(!historyEntrySchema.safeParse({ ...history, document: over }).success)
})

test("deep and unprojected rule inputs fail validation even when nested in an otherwise valid document", () => {
    let when: unknown = first.when
    for (let i = 0; i < 10_000; i++) when = { op: "all", items: [when] }
    const deep = raw({ ...plain, displayPlan: { version: 1, rules: [{ ...first, when }] } })
    const unknownField = raw({ ...configured, field: "not_projected" })
    for (const schema of [workspaceDocumentSchema, storedWorkspaceDocumentSchema]) {
        assert.ok(!schema.safeParse(deep).success)
        assert.ok(!schema.safeParse(unknownField).success)
    }
})
