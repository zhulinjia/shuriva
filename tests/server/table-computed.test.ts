import assert from "node:assert/strict"
import test from "node:test"
import {
    computedColumnsSchema, validateComputedReferences, type ComputedColumn,
} from "../../shared/schemas/workspace-blocks/computed.js"
import { derivedColumns, derivedRows } from "../../src/components/workspace-blocks/table/computed/derived-values.js"
import { formatCellText } from "../../src/components/workspace-blocks/table/cells/format-value.js"

const fields = ["a", "b"]
const binary = { field: "out", label: "运算结果", left: "a", right: "b" }
const sum: ComputedColumn = { ...binary, operation: "add" }

test("computed columns are bounded, closed to executable data and may reference only original output fields", () => {
    assert.ok(validateComputedReferences([sum], fields))
    assert.equal(validateComputedReferences([{ ...sum, field: "a" }], fields), false)
    assert.equal(validateComputedReferences([sum, { ...sum, field: "more", right: "out" }], fields), false)
    assert.equal(validateComputedReferences([sum], Array.from({ length: 100 }, (_, index) => index < 2 ? fields[index]! : "f" + index)), false)
    assert.equal(validateComputedReferences([{ ...sum, field: "__shuriva_lookup_matched" }], fields, true), false)
    for (const input of [
        ...["bad", true, "12e990"].map((value) => [{ field: "c", label: "条件", operation: "status", source: "a", operator: "gt", value, yes: "是", no: "否" }]),
        [sum, sum], [{ ...sum, operation: "eval" }], [{ ...sum, expression: "a+b" }], [{ ...sum, precision: 13 }], [{ ...sum, label: " " }],
        [{ field: "c", label: "文字", operation: "concat", fields: ["a"] }],
        [{ field: "d", label: "状态", operation: "status", source: "x", operator: "gt", yes: "是", no: "否" }],
        [{ field: "d", label: "状态", operation: "status", source: "x", operator: "isEmpty", value: 0, yes: "是", no: "否" }],
        Array.from({ length: 17 }, (_, index) => ({ ...sum, field: "v" + index })),
    ]) assert.equal(computedColumnsSchema.safeParse(input).success, false)
})

test("derived arithmetic keeps decimal strings precise, including negative midpoint rounding and percentage scaling", () => {
    const columns: ComputedColumn[] = [
        sum, { ...binary, field: "diff", operation: "subtract" }, { ...binary, field: "product", operation: "multiply" },
        { ...binary, field: "ratio", operation: "divide", precision: 2 }, { ...binary, field: "usage", operation: "percent", precision: 2 },
    ]
    const source = [{ a: "-0.125", b: 1 }, { a: 1, b: 3 }, { a: "9007199254740993.01", b: "0.09" }]
    const rows = derivedRows(source, columns)
    assert.deepEqual(rows[0], { ...source[0], out: "0.875", diff: "-1.125", product: "-0.125", ratio: "-0.13", usage: "-0.125" })
    assert.equal(formatCellText(rows[1]?.usage, derivedColumns(columns)[4]), "33.33%")
    assert.equal(rows[2]?.out, "9007199254740993.1")
    assert.equal(rows[2]?.product, "810647932926689.3709")
    assert.equal(derivedRows(source, []), source)
    assert.deepEqual(source[0], { a: "-0.125", b: 1 })
})

test("invalid arithmetic and dates stay empty, no implicit coercion or division by zero", () => {
    const divide: ComputedColumn = { ...binary, operation: "divide" }
    for (const b of [0, -0, null, false, "", {}, "nan", "NaN", "1e500", "0x1", Number.MAX_SAFE_INTEGER + 1]) {
        assert.equal(derivedRows([{ a: 1, b }], [divide])[0]?.out, null)
    }
    assert.equal(derivedRows([{ a: "2025-13-01" }], [{ ...binary, operation: "dateDiff" }])[0]?.out, null)
    assert.equal(derivedRows([{ a: "x", b: null }], [{ field: "s", label: "组合", operation: "concat", fields }])[0]?.s, null)
})

test("relative and status columns read the same timestamp and preserve nulls", () => {
    const now = Date.UTC(2025, 0, 1, 12)
    const columns: ComputedColumn[] = [
        { ...binary, operation: "dateDiff" },
        { operation: "remainingDays", source: "a", field: "days", label: "剩余" },
        { operation: "elapsedDays", source: "b", field: "used", label: "已过" },
        { operation: "status", operator: "expired", source: "a", field: "state", yes: "已过期", no: "有效", label: "状态" },
        { operation: "status", operator: "isEmpty", source: "a", field: "empty", yes: "是", no: "否", label: "空值" },
    ]
    const rows = derivedRows([{ a: "2025-01-02T08:00:00+08:00", b: "2024-12-29" }, { a: null }, { a: "2024-12-01" }], columns, now)
    assert.equal(rows[0]?.out, 4)
    assert.equal(rows[0]?.days, 1)
    assert.equal(rows[0]?.used, 3)
    assert.equal(rows[0]?.state, "有效")
    assert.equal(rows[1]?.days, null)
    assert.equal(rows[1]?.empty, "是")
    assert.equal(rows[1]?.state, null)
    assert.equal(rows[2]?.state, "已过期")
})

test("field names with special meanings remain own data properties and cannot overwrite query output", () => {
    const column: ComputedColumn = { operation: "concat", field: "__proto__", label: "合并", fields: ["constructor", "a"], separator: " · " }
    const source = [{ constructor: "x", a: "A" }]
    const row = derivedRows(source, [column])[0]!
    assert.equal(Object.getPrototypeOf(row), Object.prototype)
    assert.equal(row["__proto__"], "x · A")
    assert.equal(Object.hasOwn(source[0]!, "__proto__"), false)
    assert.equal(derivedRows([{ a: "A" }], [column])[0]?.["__proto__"], null)
    assert.equal(derivedRows(source, [{ ...column, field: "a" }])[0]?.a, "A")
})
