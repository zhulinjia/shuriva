import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { hiddenLayoutIssues } from "../../server/ai/candidate-validation.js"
import { draftFeedback } from "../../server/ai/validation-feedback.js"
import type { WorkspaceCheck } from "../../server/ai/workspace-check.js"
import { queryOperation, workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { recordPresentation, recordViewBindings, type RecordView } from "../../shared/schemas/workspace-blocks/record-view.js"
import { interactiveTable, proposalTable } from "../../shared/schemas/workspace-blocks/table.js"
import { defaultLayout, layoutColumns } from "../../src/components/workspace-blocks/table/columns/preferences.js"
import { assertDraft, scriptedReads, toolCall } from "../fixtures/assistant-input.js"

const fields = ["ticket_no", "region", "minutes", "created", "parent"]
const query = { id: "q", datasourceId: randomUUID(), table: "tickets", operation: queryOperation,
    fields, identity: "ticket_no", sql: "SELECT ticket_no, region, minutes, created, parent FROM tickets" }
const grouped = { ...query, identity: undefined, fields: ["region", "parent", "duration", "other"],
    annotations: { dimensions: ["region", "parent"], measures: [
        { fn: "sum", field: "minutes", as: "duration" }, { fn: "count", field: "ticket_no", as: "other" },
    ] }, sql: "SELECT region, parent, SUM(minutes) AS duration, COUNT(ticket_no) AS other FROM tickets GROUP BY region, parent" }
const table = { id: "t", type: "table", queryId: "q", title: "private-title" }
const views = {
    list: { kind: "list", titleField: "ticket_no", subtitleField: "created", statusField: "region", emphasis: ["minutes"] },
    cards: { kind: "cards", titleField: "ticket_no", sections: [{ title: "private-label", columns: 2, fields: ["region", "minutes"] }] },
    timeline: { kind: "timeline", titleField: "ticket_no", dateField: "created" },
    kanban: { kind: "kanban", titleField: "ticket_no", groupField: "region" },
    calendar: { kind: "calendar", titleField: "ticket_no", dateField: "created" },
    tree: { kind: "tree", titleField: "region", idField: "ticket_no", parentField: "parent" },
    alert: { kind: "alert", valueField: "minutes", operator: "gt", threshold: 839201 },
    insight: { kind: "insight", valueField: "minutes" },
    pivot: { kind: "pivot", rowField: "region", columnField: "parent", valueField: "duration" },
} satisfies { [K in RecordView["kind"]]: Extract<RecordView, { kind: K }> }
function document(recordView?: RecordView, changes?: object) {
    return workspaceDocumentSchema.parse({ version: 3, title: "工单", queries: [recordView?.kind === "pivot" ? grouped : query],
        components: [{ ...table, recordView, ...changes }] })
}
test("rendered column order follows the visible layout independently of proposal validation", () => {
    const columns = [{ field: "ticket_no", pin: "right" as const }, { field: "parent", hidden: true },
        { field: "created", order: 1 }, { field: "minutes", label: "private-label" }]
    const { originals, defaults } = defaultLayout(fields, columns)
    const visible = layoutColumns(originals, defaults).filter(c => !c.hidden).map(c => c.field)
    assert.deepEqual(visible, ["created", "region", "minutes", "ticket_no"])
    assert.equal(proposalTable.shape.columns, interactiveTable.shape.columns)
    for (const schema of [proposalTable, interactiveTable]) {
        assert.ok(schema.safeParse(table).success)
        assert.ok(!schema.safeParse({ ...table, columns: [{ field: "ticket_no" }] }).success)
        assert.ok(!schema.safeParse({ ...table, columns: [columns[0], columns[0]] }).success)
    }
})

test("row layouts and summaries preserve their actual scope and edit capabilities", () => {
    for (const view of Object.values(views)) {
        const page = recordPresentation(view, view.kind === "pivot" ? grouped.fields : fields)
        assert.equal(page.available, true)
    }
    assert.equal(recordPresentation(views.insight, fields).scope, "pageSummary")
    assert.equal(recordPresentation(views.alert, fields).scope, "pageMatches")
    assert.equal(recordPresentation(views.calendar, fields).scope, "pageMonth")
    assert.equal(recordPresentation(views.kanban, fields).allowPageOrder, false)
    assert.equal(recordPresentation(views.timeline, fields).allowRowEdit, false)
    assert.equal(recordPresentation(views.cards, fields).allowRowEdit, true)
})

test("every required view role points to its exact hidden column, without blocking unrelated saved edits or recovery", () => {
    for (const view of Object.values(views)) {
        const original = document(view)
        for (const { field, path } of recordViewBindings(view)) {
            const columns = [{ field: field === "region" ? "parent" : "region", width: 160 }, { field, hidden: true }]
            const blocked = document(view, { columns })
            const expected = [["components", 0, "recordView", ...path], ["components", 0, "columns", 1, "hidden"]]
            for (const before of [undefined, original]) {
                const issues = hiddenLayoutIssues(blocked, before)
                assert.deepEqual(draftFeedback(issues).map(i => i.path), expected)
                assert.doesNotMatch(JSON.stringify(issues), /private-|839201/)
            }
            const page = recordPresentation(view, original.queries[0]!.fields.filter(f => f !== field))
            assert.deepEqual(page.fields, [])
            assert.ok(!page.available && !page.fullPage && !page.allowRowEdit)
            assert.deepEqual(hiddenLayoutIssues(document(view, { title: "更新标题", columns }), blocked), [])
            assert.deepEqual(hiddenLayoutIssues(original, blocked), [])
        }
    }
    const columns = [{ field: "ticket_no", hidden: true }]
    assert.equal(hiddenLayoutIssues(document(views.kanban, { columns }), document(views.timeline, { columns })).length, 2)
})

test("the optional check maps a hidden kanban group back to submitted changes before a corrected draft", async () => {
    const datasourceId = query.datasourceId
    const current = workspaceDocumentSchema.parse({ version: 3, title: "事件",
        queries: [{ ...query, identity: "id", table: "events", sql: "SELECT id, state, amount FROM events", fields: ["id", "state", "amount"] }],
        components: [{ ...table, columns: [{ field: "amount", width: 120 }] }] })
    const recordView = { kind: "kanban", titleField: "id", groupField: "state" }
    function update(hidden: boolean) {
        const changes = { recordView, columns: [{ field: "state", hidden }] }
        return { operations: [{ type: "component.update", componentId: table.id, changes }] }
    }
    for (const tool of ["check_workspace", "propose_workspace"]) {
        const trial = scriptedReads(datasourceId, [toolCall("describe_workspace", {}), toolCall(tool, update(true)),
            toolCall("propose_workspace", update(false))])
        const draft = assertDraft(await trial.run("按状态分组显示事件", current))
        const info = trial.requests[2] as { workspaceCheck?: WorkspaceCheck; validation?: WorkspaceCheck["issues"] }
        const issues = tool === "check_workspace" ? info.workspaceCheck?.issues : info.validation
        assert.deepEqual(issues?.map(i => i.path), [
            ["candidate", "operations", 0, "changes", "recordView", "groupField"],
            ["candidate", "operations", 0, "changes", "columns", 0, "hidden"],
        ])
        assert.equal(trial.prepared.length, 1)
        assert.deepEqual(draft.components[0], { ...table, recordView,
            columns: [{ field: "amount", width: 120 }, { field: "state", hidden: false }] })
    }
})
