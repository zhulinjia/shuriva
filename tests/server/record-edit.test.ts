import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { reviewWorkspaceEdit } from "../../server/workspaces/editing/workspace-edit.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { manageComponent } from "../../src/app/community/workspaces/component-management.js"
import { nativeQuery } from "../fixtures/native-query.js"

const orderFields = ["id", "customer", "amount", "days", "owner", "stage", "note", "phone", "private"]
const ticketFields = ["id", "subject", "hours", "priority", "agent", "status", "note", "private"]
const view = {
    kind: "cards", titleField: "customer", subtitleField: "owner", statusField: "stage", emphasis: ["amount", "days"],
    sections: [{ title: "私有名称", columns: 2, fields: ["phone", "note"] }],
}
const orders = {
    type: "table", id: "orders", title: "订单", queryId: "orders", recordView: view,
    columns: [
        { field: "private", hidden: true },
        { field: "amount", format: "currency", currency: "CNY", scale: "cents", precision: 2 },
        { field: "days", format: "number", precision: 0 },
        { field: "note", format: "link" },
        { field: "stage", format: "badge", rules: [{ when: [{ operator: "eq", value: "私有条件" }], color: "orange" }] },
        { field: "owner", dictionary: [{ value: "私有值", label: "不可复制" }] },
    ],
    form: { keyField: "id", fields: [{ field: "owner" }], operations: ["update"], updateEntry: "both" },
}
const tickets = {
    type: "table", id: "tickets", title: "工单", queryId: "tickets",
    columns: [{ field: "private", hidden: true }, { field: "status", format: "plain", label: "进度" }],
    form: { keyField: "id", fields: [{ field: "agent" }], operations: ["update"], updateEntry: "row" },
}
const current = workspaceDocumentSchema.parse({
    version: 2, title: "订单与工单",
    queries: [nativeQuery(randomUUID(), "SELECT " + orderFields.join(", ") + " FROM orders", "orders", orderFields,
        { id: "orders", identity: "id" }),
        nativeQuery(randomUUID(), "SELECT " + ticketFields.join(", ") + " FROM tickets", "tickets", ticketFields,
            { id: "tickets", identity: "id" })],
    components: [orders, tickets],
})
const fields = Object.entries({ customer: "subject", owner: "agent", stage: "status", amount: "hours", days: "priority",
    phone: "id", note: "note" }).map(([from, to]) => ({ from, to }))
const borrow = { kind: "borrow", sourceId: "orders", fields, formats: true }
const operation = (recordEdit: object, componentId = "orders", extra = {}) =>
    ({ type: "component.update", componentId, changes: { recordEdit, ...extra } })
function apply(recordEdit: object, componentId?: string) {
    const result = reviewWorkspaceEdit(current, { operations: [operation(recordEdit, componentId)] })
    assert.ok("document" in result, JSON.stringify("issue" in result && result.issue))
    return result.document
}

test("order cards edit only the specified role, position or group", () => {
    const check = (edit: object, expected: object) => {
        assert.deepEqual(apply(edit), { ...current, components: [{ ...orders, recordView: expected }, tickets] })
    }
    check({ kind: "place", field: "days", area: "emphasis", before: "amount" }, { ...view, emphasis: ["days", "amount"] })
    for (const area of ["title", "subtitle", "status"]) {
        check({ kind: "place", area, field: "id" }, { ...view, [area + "Field"]: "id" })
    }
    check({ kind: "place", area: "section", field: "id", titleRef: 1, before: "note" },
        { ...view, sections: [{ ...view.sections[0], fields: ["phone", "id", "note"] }] })
    check({ kind: "remove", field: "amount" }, { ...view, emphasis: ["days"] })
    check({ kind: "removeSection", titleRef: 1 }, { ...view, sections: [] })
    check({ kind: "section", titleRef: 1, title: "联系信息" }, { ...view, sections: [{ ...view.sections[0], title: "联系信息" }] })
})

test("invalid local edits and mixed changes are atomic", () => {
    const before = structuredClone(current)
    const valid = { kind: "remove", field: "amount" }
    for (const operations of [
        [operation(valid), { type: "workspace.rename", title: "越界" }],
        [operation(valid, "orders", { title: "越界" })], [operation(valid, "orders", { form: null })],
        [operation({ kind: "place", field: "private", area: "status" })],
        [operation({ kind: "place", field: "missing", area: "emphasis" })],
        [operation({ kind: "place", field: "days", area: "emphasis", before: "note" })],
        [operation({ kind: "place", field: "id", area: "section" })],
        [operation({ kind: "remove", field: "customer" })], [operation({ kind: "section", titleRef: 1 })],
        [operation({ kind: "removeSection", titleRef: 2 })], [operation(borrow)],
        [operation({ ...borrow, fields: fields.slice(1) }, "tickets")],
        [operation({ ...borrow, sourceId: "missing" }, "tickets")],
        ...["private", "subject", "unknown"].map(to => [operation({ ...borrow, fields: [...fields.slice(0, -1), { from: "note", to }] }, "tickets")]),
    ]) {
        assert.ok("issue" in reviewWorkspaceEdit(current, { operations }), JSON.stringify(operations))
        assert.deepEqual(current, before)
    }
    const single = apply({ kind: "remove", field: "note" })
    assert.ok("issue" in reviewWorkspaceEdit(single, { operations: [operation({ kind: "remove", field: "phone" })] }))
})

test("borrowing across two data sources transfers structure and safe formats only, with no ongoing relationship", () => {
    const next = apply(borrow, "tickets")
    assert.deepEqual(next, manageComponent(current, "tickets", { action: "borrowLayout", input: borrow }))
    assert.deepEqual(next, { ...current, components: [orders, {
        ...tickets, columns: [...tickets.columns, { field: "priority", format: "number", precision: 0 }],
        recordView: { kind: "cards", titleField: "subject", subtitleField: "agent", statusField: "status", emphasis: ["hours", "priority"],
            sections: [{ title: "分组 1", columns: 2, fields: ["id", "note"] }] },
    }] })
    const remaining = manageComponent(next, "orders", { action: "remove" })
    assert.deepEqual(remaining.components, [next.components[1]])
    assert.deepEqual(remaining.queries, [current.queries[1]])
    assert.doesNotMatch(JSON.stringify(remaining), /orders|私有|不可复制/)
    const hidden = manageComponent(current, "orders", { action: "visibility", hidden: true })
    assert.throws(() => manageComponent(hidden, "tickets", { action: "borrowLayout", input: borrow }))
})

test("a manual duplicate can be renamed, filtered and rearranged independently", () => {
    const copy = manageComponent(current, "orders", { action: "duplicate" })
    const item = copy.components[1]
    assert.ok(item?.type === "table" && item.id !== "orders" && item.queryId !== "orders")
    const renamed = manageComponent(copy, item.id, { action: "rename", title: "待跟进订单" })
    const query = renamed.queries.find(q => q.id === item.queryId)
    assert.ok(query)
    query.sql += " WHERE days < 7"
    const edited = reviewWorkspaceEdit(renamed, { operations: [operation({ kind: "removeSection", titleRef: 1 }, item.id)] })
    assert.ok("document" in edited)
    assert.deepEqual(manageComponent(edited.document, item.id, { action: "remove" }), current)
})
