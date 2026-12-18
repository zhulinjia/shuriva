import assert from "node:assert/strict"
import test from "node:test"
import { tableColumnsSchema } from "../../shared/schemas/workspace-blocks/table.js"
import {
    describeFormatChanges, tableColumnFormats, tableFormatLabels, validateFormatReferences, type TableFormatOptions,
} from "../../shared/schemas/workspace-blocks/table-format.js"
import { matchingRule } from "../../src/components/workspace-blocks/table/cells/conditions.js"
import { formatCellText, rowHighlightClass, safeCellHref } from "../../src/components/workspace-blocks/table/cells/format-value.js"

test("minute and phone formats only change rendered text", () => {
    assert.equal(formatCellText("2026-01-03T04:05:33Z", { format: "datetimeMinute", timeZone: "Asia/Shanghai" }), "2026-01-03 12:05 北京时间")
    assert.equal(formatCellText("13812345678", { format: "maskedPhone" }), "138****5678")
    assert.equal(formatCellText("+86 138-1234-5678", { format: "maskedPhone" }), "+86138****5678")
    assert.equal(formatCellText("abc", { format: "maskedPhone" }), "****")
    assert.equal(safeCellHref("13812345678", "maskedPhone"), undefined)
})

test("format contracts close arbitrary style, URL and script inputs, incomplete conditions and unprojected references", () => {
    for (const format of tableColumnFormats) {
        assert.ok(tableFormatLabels[format])
        assert.ok(tableColumnsSchema.safeParse([{ field: "plan", format }]).success)
    }
    const rules = [{ when: [{ operator: "gt", compareField: "budget" }], color: "green" }]
    const columns = tableColumnsSchema.parse([{ field: "amount", rules }])
    assert.ok(validateFormatReferences(columns, ["amount", "budget"]))
    assert.equal(validateFormatReferences(columns, ["amount"]), false)
    for (const invalid of [
        { format: "currency", scale: "percent" }, { format: "progress", scale: "wan" }, { format: "percent", scale: "cents" },
        { precision: -1 }, { precision: 13 }, { currency: "<script>" }, { scale: "sql" }, { timeZone: "other" },
        { url: "https://example.org" }, { style: "display:none" }, { format: "html" }, { dictionary: [{ value: 0, label: "A" }, { value: "0", label: "B" }] },
        { rules: [{ ...rules[0], color: "url(foo)" }] }, { rules: [{ when: [], color: "gray" }] },
        ...[{ operator: "between", values: [2] }, { operator: "expired", value: 2 }, { operator: "eq", value: 2, compareField: "other" },
            { operator: "withinDays", value: -1 }, { operator: "notEmpty", values: [1] }, { operator: "gt" }]
            .map((condition) => ({ rules: [{ when: [condition], color: "gray" }] })),
    ]) {
        assert.equal(tableColumnsSchema.safeParse([{ field: "amount", ...invalid }]).success, false, JSON.stringify(invalid))
    }
})

test("exact decimal formatting never converts large numeric strings through floating point", () => {
    assert.equal(formatCellText("900719925474099301", { format: "currency", scale: "cents" }), "¥9,007,199,254,740,993.01")
    assert.equal(formatCellText("-1.005", { format: "currency", currency: "USD" }), "-$1.01")
    assert.equal(formatCellText("-0.001", { format: "number", precision: 2 }), "0.00")
    assert.equal(formatCellText(123456, { format: "currency", scale: "wan" }), "¥12.35万")
    assert.equal(formatCellText("1.25e-3", { format: "percent", precision: 3 }), "0.125%")
    assert.equal(formatCellText(50, { format: "percent", scale: "percent" }), "50%")
    assert.equal(formatCellText(50, { format: "progress" }), "50%")
    assert.equal(formatCellText("000-42", { format: "number" }), "000-42")
    assert.equal(formatCellText("", { format: "number" }), "")
    assert.equal(formatCellText(null, { format: "currency" }), "—")
    assert.equal(formatCellText(false, { format: "boolean" }), "否")
    assert.equal(formatCellText("unknown", { format: "boolean" }), "unknown")
    assert.equal(formatCellText(["大客户", "试用"], { format: "tags" }), "大客户、试用")
    assert.equal(formatCellText(86461, { format: "duration" }), "24:01:01")
    assert.equal(formatCellText("invalid", { format: "json" }), "invalid")
    assert.equal(formatCellText('{"id":9007199254740993}', { format: "json" }), '{"id":9007199254740993}')
})

test("timezone conversion is opt-in for zoned times, wall times and invalid dates are preserved", () => {
    const options = { format: "datetime", timeZone: "Asia/Shanghai" } as const
    assert.equal(formatCellText("2024-02-29 21:09:05", options), "2024-02-29 21:09:05")
    assert.equal(formatCellText("2024-02-29T21:09:05Z", options), "2024-03-01 05:09:05 北京时间")
    assert.equal(formatCellText("2024-02-29T01:09:05+08:00", { format: "date" }), "2024-02-28 UTC")
    assert.equal(formatCellText("2023-02-29", options), "2023-02-29")
    assert.equal(formatCellText("2024-01-31", { format: "relativeTime" }, undefined, Date.UTC(2024, 0, 29)), "剩余 2 天")
})

test("dictionary display keeps unmapped values and rejects unverifiable masking or includes mappings in history descriptions", () => {
    const config = { dictionary: [{ value: 0, label: "未启用" }, { value: "1", label: "正常" }] }
    assert.equal(formatCellText("0", config), "未启用")
    assert.equal(formatCellText(1, config), "正常")
    assert.equal(formatCellText("01", config), "01")
    assert.equal(tableColumnsSchema.safeParse([{ field: "id", format: "masked" }]).success, false)
    assert.deepEqual(describeFormatChanges({}, config), ["更新字典映射"])
})

test("conditional colors honor first match, explicit joins, exact field comparison and inclusive time windows", () => {
    const options: TableFormatOptions = {
        rules: [
            { color: "red", when: [{ operator: "expired" }] },
            { color: "orange", when: [{ operator: "withinDays", value: 7 }], scope: "row" },
            { color: "blue", when: [{ operator: "eq", value: "unlimited" }, { operator: "isEmpty" }], join: "or" },
        ],
    }
    const now = Date.UTC(2025, 0, 1)
    assert.equal(matchingRule("2024-12-31", options, {}, now)?.color, "red")
    assert.equal(matchingRule("2025-01-08", options, {}, now)?.color, "orange")
    assert.equal(matchingRule("2025-01-09", options, {}, now), undefined)
    assert.equal(matchingRule(null, options, {}, now)?.color, "blue")
    assert.match(rowHighlightClass({ end: "2025-01-02" }, [{ ...options, field: "end" }], now), /orange/)
    const amount: TableFormatOptions = {
        rules: [
            { color: "red", when: [{ operator: "gt", compareField: "budget" }, { field: "status", operator: "in", values: ["B", "C"] }] },
            { color: "blue", when: [{ operator: "between", values: [1, 10] }] },
        ],
    }
    assert.equal(matchingRule("9007199254740993", amount, { budget: "9007199254740992", status: "B" })?.color, "red")
    assert.equal(matchingRule(10, amount, { budget: 1, status: "C" })?.color, "red")
    assert.equal(matchingRule("1", amount, { budget: 0, status: "A" })?.color, "blue")
    assert.equal(matchingRule(-2, amount, { budget: -1, status: "A" }), undefined)
    assert.equal(matchingRule(20, amount, { status: "C" }), undefined)
})

test("outbound targets allow only explicit navigation with a validated scheme, never a file action", () => {
    assert.equal(safeCellHref("https://example.org/view?a=1", "link"), "https://example.org/view?a=1")
    assert.equal(safeCellHref("info@example.org", "email"), "mailto:info@example.org")
    assert.equal(safeCellHref("+1 (123)-456", "phone"), "tel:+1123456")
    assert.equal(safeCellHref("https://example.org/report", "file"), undefined)
    for (const target of ["javascript:alert(1)", "data:text/html,x", "file:///run", "//site", "https://fake:password@site", "https://site\n/path"]) {
        for (const format of ["link", "image", "avatar", "email", "phone"] as const) assert.equal(safeCellHref(target, format), undefined)
    }
})
