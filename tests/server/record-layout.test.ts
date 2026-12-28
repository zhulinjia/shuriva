import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import {
    recordLayoutFields, recordViewSchema, recordVisibleFields, type RecordLayout,
} from "../../shared/schemas/workspace-blocks/record-view.js"
import { changedBindingQueries } from "../../server/workspaces/bindings.js"
import { getWorkspaceComponentBinding, validateWorkspaceComponentBinding } from "../../server/workspaces/runtime-validation.js"
import { versionLayout } from "../../server/workspaces/version-preview.js"
import { recordLayoutChanges } from "../../src/app/community/workspaces/record-layout-review.js"
import { componentReadKey } from "../../src/app/community/workspaces/runtime/workspace-filter-state.js"
import { nativeQuery, testAccess } from "../fixtures/native-query.js"

const id = randomUUID()
const fields = ["id", "name", "status", "owner", "amount", "phone", "note"]
const query = nativeQuery(id, "SELECT " + fields.join(", ") + " FROM orders", "orders", fields)
const layout: RecordLayout = {
    kind: "cards", titleField: "name", subtitleField: "owner", statusField: "status", emphasis: ["amount"],
    sections: [{ title: "联系", columns: 2, fields: ["phone", "note"] }],
}

function document(recordView?: object) {
    return workspaceDocumentSchema.parse({
        version: 2, title: "订单", queries: [query],
        components: [{ id: "orders", type: "table", title: "订单", queryId: query.id, ...(recordView && { recordView }) }],
    })
}

test("card and list roles are unique, bounded and restricted to this query's outputs", () => {
    for (const kind of ["list", "cards"]) {
        for (const changes of [
            { subtitleField: "absent" }, { statusField: "absent" }, { emphasis: ["absent"] },
            { sections: [{ title: "客户", columns: 1, fields: ["absent"] }] },
            { statusField: "name" }, { emphasis: ["owner"] }, { emphasis: ["phone"] },
            { emphasis: ["a", "b", "c", "d", "e"] }, { sections: [layout.sections![0], layout.sections![0]] },
            { sections: [{ title: "客户", columns: 4, fields: ["phone"] }] },
            { sections: [{ title: "客户", columns: 2, fields: ["phone"], sql: "SELECT id FROM orders" }] },
            { onClick: "save" }, { html: "<button>" },
        ]) assert.throws(() => document({ ...layout, kind, ...changes }))
        assert.equal(recordViewSchema.safeParse({ ...layout, kind, emphasis: ["a", "b", "c", "d", "e"] }).success, false)
    }
})

test("omitted sections inherit table order, empty sections show only roles, unavailable roles withhold the view", () => {
    const roles = ["name", "owner", "status", "amount"]
    assert.deepEqual(recordVisibleFields(layout, fields), [...roles, "phone", "note"])
    assert.deepEqual(recordVisibleFields({ ...layout, sections: undefined }, fields), [...roles, "id", "phone", "note"])
    assert.deepEqual(recordVisibleFields({ ...layout, sections: [] }, fields), roles)
    for (const role of recordLayoutFields(layout)) {
        assert.deepEqual(recordVisibleFields(layout, fields.filter(field => field !== role)), [])
    }
    assert.deepEqual(recordVisibleFields(undefined, fields), fields)
})

test("editing labels or order preserves pagination while new dependencies recheck the read grant", () => {
    const original = document(layout)
    const updated = document({ ...layout, kind: "list", sections: [{ title: "客户信息", columns: 3, fields: ["note", "phone"] }] })
    const less = document({ ...layout, sections: [] })
    assert.equal(componentReadKey(document(), "orders"), componentReadKey(updated, "orders"))
    assert.equal(componentReadKey(original, "orders"), componentReadKey(less, "orders"))
    assert.deepEqual([...changedBindingQueries(updated, original)], [])
    assert.deepEqual([...changedBindingQueries(less, original)], ["q"])
    const tables = [{ name: "orders", columns: fields.map(name => ({ name, type: "TEXT" })) }]
    const binding = getWorkspaceComponentBinding(original, "orders")
    const validate = (hidden?: string) => {
        const access = testAccess(tables)
        const table = access.tables[0]!
        table.columns = table.columns.filter(column => column.name !== hidden)
        validateWorkspaceComponentBinding(binding, new Map([[id, { engine: "sqlite", tables, primaryKeyTables: tables, access }]]))
    }
    validate()
    for (const field of fields) assert.throws(() => validate(field), { code: "forbidden" })
})

test("draft review describes grouped layouts and history sanitizes titles on a copy", () => {
    const original = document(layout)
    const update = document({ ...layout, sections: [] })
    assert.deepEqual(recordLayoutChanges(original, original), [])
    assert.match(recordLayoutChanges(document(), original).join(), /标题 name.*状态 status.*重点 amount.*联系.*phone/)
    assert.match(recordLayoutChanges(original, update).join(), /不展示其他字段/)
    assert.match(recordLayoutChanges(update, document()).join(), /改为表格/)
    const sensitive = document({ ...layout, sections: [{ title: "2026-12-24", columns: 1, fields: ["note"] }] })
    const preview = versionLayout(sensitive).document
    assert.match(JSON.stringify(preview), /已隐藏名称/)
    assert.doesNotMatch(JSON.stringify(preview), /2026-12-24|SELECT/)
    assert.match(JSON.stringify(sensitive), /2026-12-24/)
})
