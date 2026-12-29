import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import type { RecordLayout } from "../../shared/schemas/workspace-blocks/record-view.js"
import { manageComponent } from "../../src/app/community/workspaces/component-management.js"
import { recordLayoutChanges } from "../../src/app/community/workspaces/record-layout-review.js"
import {
    canEditRecordLayout, configuredView, inspectLayout, layoutChoices, recordLayoutDraft,
} from "../../src/app/community/workspaces/record-layout-editor.js"
import { nativeQuery } from "../fixtures/native-query.js"

function base() {
    const query = nativeQuery(randomUUID(), "SELECT id, name, status, total, owner FROM records",
        "records", ["id", "name", "status", "total", "owner"], { identity: "id" })
    const document = workspaceDocumentSchema.parse({
        version: 2, title: "客户资料", queries: [query], components: [{
            type: "table", id: "customers", title: "客户", queryId: "q",
            columns: [{ field: "id", hidden: true }, { field: "status", group: "跟进" },
                { field: "owner", order: 0, label: "负责人", group: "跟进" }, { field: "total", align: "right" }],
            form: { keyField: "id", operations: ["update"], updateEntry: "row", fields: [{ field: "owner" }] },
        }],
    })
    const table = document.components[0]!
    assert.ok(table.type === "table")
    const visible = layoutChoices(table, query).map(column => column.field)
    return { document, query, table, visible }
}

test("record layout editor distinguishes inherited groups from intentional omission and warns about unavailable prefill", () => {
    const { table, query, visible } = base()
    assert.deepEqual(visible, ["owner", "name", "status", "total"])
    const draft = recordLayoutDraft(table, query)
    assert.equal(configuredView(draft), undefined)
    const card = { ...draft, kind: "cards" as const, titleField: "name", statusField: "status", emphasis: ["total"] }
    const inherited = configuredView(card)
    assert.deepEqual(inherited, { kind: "cards", titleField: "name", statusField: "status", emphasis: ["total"] })
    assert.deepEqual(inspectLayout(table, inherited, visible).blocked, [])
    const restricted = configuredView({ ...card, custom: true })
    assert.deepEqual(restricted?.sections, [])
    assert.deepEqual(inspectLayout(table, restricted, visible).blocked, ["owner"])
    const grouped = configuredView({ ...card, custom: true, sections: [{ title: " 联系 ", columns: 2, fields: ["owner"] }] })
    assert.equal(grouped?.sections?.[0]?.title, "联系")
    assert.deepEqual(inspectLayout(table, grouped, visible).blocked, [])
    const masked = { ...table, transforms: [{ id: "own", target: "owner", output: "text", version: 1, kind: "browser-js",
        scope: "value", digest: "a".repeat(43), bindingFingerprint: "b".repeat(43) } as const] }
    assert.deepEqual(inspectLayout(masked, grouped, visible).blocked, ["owner"])
})

test("the confirmation explains when the new layout prevents editing an individual record", () => {
    const { document, table } = base()
    const view: RecordLayout = { kind: "list", titleField: "name", sections: [] }
    const reduced = manageComponent(document, table.id, { action: "recordLayout", view })
    assert.match(recordLayoutChanges(document, reduced).join(), /无法在此视图预填单条编辑.*切回表格/)
    const visible = manageComponent(document, table.id, { action: "recordLayout", view: { ...view, subtitleField: "owner" } })
    assert.doesNotMatch(recordLayoutChanges(document, visible).join(), /预填/)
})

test("switching between cards, list and table preserves the original query, groups and record actions", () => {
    const { document, query, table } = base()
    const view: RecordLayout = {
        kind: "cards", titleField: "name", subtitleField: "owner", emphasis: ["total", "status"], sections: [],
    }
    const cards = manageComponent(document, table.id, { action: "recordLayout", view })
    const card = cards.components[0]!
    assert.ok(card.type === "table")
    assert.deepEqual(configuredView(recordLayoutDraft(card, query)), view)
    const list = manageComponent(cards, table.id, { action: "recordLayout", view: { ...view, kind: "list" } })
    assert.deepEqual(manageComponent(list, table.id, { action: "recordLayout" }), document)
    assert.equal(table.recordView, undefined)
})

test("unavailable and repeated assignments cannot be applied, other existing views cannot be silently replaced", () => {
    const { document, table, visible, query } = base()
    const view: RecordLayout = { kind: "list", titleField: "name" }
    assert.ok(inspectLayout(table, { ...view, titleField: "id" }, visible).error)
    assert.ok(inspectLayout(table, { ...view, emphasis: ["name"] }, visible).error)
    assert.ok(inspectLayout(table, { ...view, sections: [{ title: "联系", columns: 1, fields: [] }] }, visible).error)
    assert.throws(() => manageComponent(document, table.id, { action: "recordLayout", view: { ...view, statusField: "name" } }))
    assert.throws(() => manageComponent(document, table.id, {
        action: "recordLayout", view: { ...view, sections: [{ title: "联系", columns: 2, fields: ["missing"] }] },
    }))
    table.recordView = { kind: "kanban", titleField: "name", groupField: "status" }
    assert.throws(() => manageComponent(document, table.id, { action: "recordLayout", view }))
    assert.throws(() => manageComponent(document, table.id, { action: "recordLayout" }))
    delete table.recordView
    table.form = { standalone: "button", keyField: "id", operations: ["insert"], fields: [{ field: "name" }] }
    assert.equal(canEditRecordLayout(table, query), false)
    delete table.form
    table.subview = { ownerId: "count", event: "inspect", mode: "drawer", title: "跟进" }
    assert.equal(canEditRecordLayout(table, query), false)
})
