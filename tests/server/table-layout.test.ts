import assert from "node:assert/strict"
import { test } from "node:test"
import {
    changeColumn, defaultLayout, layoutColumns, moveColumn, parsePreferences, preferenceKey,
} from "../../src/components/workspace-blocks/table/columns/preferences.js"
import { groupHeaders, tableGeometry } from "../../src/components/workspace-blocks/table/columns/geometry.js"

const fields = ["__proto__", "private_field", "identifier"]
const { originals, defaults } = defaultLayout(fields, [
    { field: "private_field", width: 180, label: "私人字段", format: "badge" },
    { field: "identifier", pin: "left", width: 96 },
])

test("layout overrides follow source slots without persisting data, names or labels", () => {
    const key = preferenceKey("private_workspace")
    assert.equal(preferenceKey(), undefined)
    assert.doesNotMatch(key!, /private_workspace/)
    assert.notEqual(key, preferenceKey("private_workspace2"))
    assert.deepEqual(defaults.slots.map((item) => item.slot), [2, 0, 1])
    const hidden = changeColumn(defaults, 0, { hidden: true })
    const next = moveColumn(changeColumn(hidden, 2, { width: undefined, align: "right", wrap: false }), 2, 1)
    const raw = JSON.stringify(next)
    assert.doesNotMatch(raw, /__proto__|identifier|private_field|私人字段|badge/)
    const columns = layoutColumns(originals, parsePreferences(raw, defaults))
    assert.deepEqual(columns.map((item) => item.field), ["identifier", "private_field", "__proto__"])
    assert.equal(columns[1]?.label, "私人字段")
    assert.equal(columns[1]?.format, "badge")
    assert.equal(columns[1]?.width, undefined)
    assert.equal(columns[1]?.wrap, false)
    assert.equal(columns[0]?.hidden, true)
    assert.equal(originals[1]?.width, 180)
    assert.equal(defaults.slots[0]?.hidden, undefined)
})

test("invalid preferences cannot hide every column, add fields or shadow a new saved layout", () => {
    assert.equal(parsePreferences("{", defaults), defaults)
    const hidden = changeColumn(changeColumn(defaults, 0, { hidden: true }), 1, { hidden: true })
    assert.equal(changeColumn(hidden, 2, { hidden: true }), hidden)
    for (const slots of [
        [{ slot: 0 }, { slot: 1 }, { slot: 3 }],
        [{ slot: 0 }, { slot: 0 }, { slot: 2 }],
        [{ slot: 0, width: 2000 }, { slot: 1 }, { slot: 2 }],
        [{ slot: 0, field: "unexpected" }, { slot: 1 }, { slot: 2 }],
        defaults.slots.map((slot) => ({ ...slot, hidden: true })),
    ]) {
        assert.equal(parsePreferences(JSON.stringify({ ...defaults, slots }), defaults), defaults)
    }
    for (const other of [defaultLayout([...fields].reverse()), defaultLayout(fields, [{ field: "private_field", width: 240 }])]) {
        assert.equal(parsePreferences(JSON.stringify(hidden), other.defaults), other.defaults)
    }
})

test("column pin offsets reserve action and selection columns, and release the narrow viewport", () => {
    const columns = [
        { field: "a", width: 80, pin: "left", group: "A" },
        { field: "b", width: 96, pin: "left", group: "A" },
        { field: "c", width: 420, group: "A" },
        { field: "d", width: 92, pin: "right", group: "B" },
    ] as const
    const wide = tableGeometry(columns, 650, true, true)
    assert.equal(wide.slots[0]?.left, wide.leadingWidth)
    assert.equal(wide.slots[1]?.left, wide.leadingWidth + 80)
    assert.equal(wide.slots[3]?.right, wide.actionsWidth)
    assert.deepEqual(groupHeaders(wide.slots).map((item) => item.count), [2, 1, 1])
    assert.deepEqual(groupHeaders(wide.slots).map((item) => item.width), [176, 420, 92])
    const narrow = tableGeometry(columns, 280, true, true)
    assert.equal(narrow.stickyActions, false)
    assert.ok(narrow.slots.every(({ left, right }) => left === undefined && right === undefined))
})
