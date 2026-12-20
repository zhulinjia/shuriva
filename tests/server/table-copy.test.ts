import { chunkSize, textChunk } from "../../src/components/workspace-blocks/table/cells/text-preview.js"
import assert from "node:assert/strict"
import { test } from "node:test"
import { copyCellText, copySelectedText, type CopyOptions } from "../../src/components/workspace-blocks/table/selection/copy-text.js"

const options: CopyOptions = {
    fields: ["name", "secret", "tier", "total"],
    columns: [
        { field: "tier", label: "级别", dictionary: [{ value: "internal", label: "会员" }] },
        { field: "secret", hidden: true },
        { field: "name" },
        { field: "total", label: "折扣", format: "percent", precision: 0 },
    ],
    rows: [
        { name: "Alpha", secret: "private", tier: "internal", total: 0.5 },
        { name: "Beta", secret: "private", tier: "other", total: 0.75 },
        { name: "Gamma", secret: "private", tier: null, total: 0 },
    ],
}

test("clipboard preserves display order and formatted query values without unselected rows or hidden columns", () => {
    assert.deepEqual(copySelectedText(options, [2, 0]), { text: "级别\tname\t折扣\n会员\tAlpha\t50%\n—\tGamma\t0%" })
    assert.ok("error" in copySelectedText({ ...options, fields: ["name", "secret", "tier"] }, [0]))
    assert.ok("error" in copyCellText({ secret: "private" }, { field: "secret", hidden: true }, undefined))
    assert.ok("error" in copyCellText({}, { field: "constructor" }, undefined))
    for (const indexes of [[], [1, 1], [-1], [1.5], [0, 3]]) assert.ok("error" in copySelectedText(options, indexes))
})

test("relative time stays consistent between the rendered page and both clipboard paths", () => {
    const column = { field: "due", format: "relativeTime" } as const
    const row = { due: "2024-01-31" }
    const snapshotAt = Date.UTC(2024, 0, 29)
    assert.deepEqual(copyCellText(row, column, undefined, undefined, snapshotAt), { text: "剩余 2 天" })
    assert.deepEqual(copySelectedText({
        fields: ["due"], columns: [column], rows: [row], snapshotAt,
    }, [0]), { text: "due\n剩余 2 天" })
})

test("copy neutralizes spreadsheet formulas, quotes, delimiters and control characters in headers and values", () => {
    assert.deepEqual(copySelectedText({
        fields: ["x"], columns: [{ field: "x", label: "\uFEFF=1" }],
        rows: [{ x: "\t\u200B＋SUM(A2)\r\nx\ty\u2028z" }, { x: '"A' }],
    }, [0, 1]), { text: "'\uFEFF=1\n' \u200B＋SUM(A2)  x y z\n'\"A" })
    for (const x of ["-2+1", "@A2", "＝1", "\u0000＋1", " \u2060=HYPERLINK()"]) {
        assert.deepEqual(copyCellText({ x }, { field: "x" }, undefined), { text: "'" + x.replace("\u0000", " ") })
    }
})

test("absent lookup differs from matched null, even with a projected match flag name collision", () => {
    assert.deepEqual(copySelectedText({
        fields: ["__shuriva_lookup_matched", "name"], columns: [{ field: "name" }],
        lookup: { relationId: "relation", fields: [{ as: "name", field: "owner" }] },
        rows: [{ name: null, __shuriva_lookup_matched_: 0 }, { name: null, __shuriva_lookup_matched_: 1 }],
    }, [0, 1]), { text: "name\n未匹配\n—" })
})

test("single cell copies visible media labels, ratings and folded previews without hidden URLs or extra content", () => {
    assert.deepEqual(copyCellText({ x: "https://img.example/a?token=secret" }, { field: "x", format: "image" }, undefined),
        { text: "查看图片 · img.example" })
    assert.deepEqual(copyCellText({ x: 3 }, { field: "x", format: "rating" }, undefined), { text: "3 / 5" })
    assert.deepEqual(copyCellText({ x: "a".repeat(100) + "secret" }, { field: "x", format: "longText" }, undefined),
        { text: "a".repeat(64) + "…" })
})

test("large plain text folds automatically and reading consecutive chunks preserves Unicode", () => {
    const value = "字".repeat(chunkSize - 1) + "🎯" + "x".repeat(180000)
    assert.deepEqual(copyCellText({ x: value }, { field: "x" }, undefined), { text: "字".repeat(64) + "…" })
    const parts = Array.from({ length: Math.ceil(value.length / chunkSize) }, (_, i) => textChunk(value, i))
    assert.ok(parts.every((part) => !part.includes("\uFFFD") && part.length <= chunkSize + 1))
    assert.equal(parts.join(""), value)
    assert.equal(parts[1]!.startsWith("🎯"), true)
})

test("oversize UTF-8 clipboard payloads are rejected atomically", () => {
    const fields = Array.from({ length: 100 }, (_, i) => "field_" + i)
    const data = Object.fromEntries(fields.map((key) => [key, "字".repeat(512)]))
    const rows = Array.from({ length: 8 }, () => data)
    assert.ok("error" in copySelectedText({ fields, columns: fields.map((field) => ({ field })), rows }, [...rows.keys()]))
})
