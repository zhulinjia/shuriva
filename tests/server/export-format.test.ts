import assert from "node:assert/strict"
import test from "node:test"
import { parse } from "csv-parse/sync"
import { unzipSync } from "fflate"
import readWorkbook from "read-excel-file/universal-single-thread"
import { encodeTableExport } from "../../server/workspaces/export-format.js"

const fields = ["text", "serial", "amount", "flag", "ref"]
const labels = ["=Customer", "编号", "金额", "启用", "关联"]
const columns = fields.map((field, i) => ({ field, label: labels[i]! }))
const record = { text: '  =1+1, <&>\n"中文"', serial: "00123456789012345678", amount: -1.5, flag: false,
    ref: null, unselected: "private-value" }

test("CSV round trips quoted headers, formula-like cells and typed negatives without extra columns", () => {
    const bytes = encodeTableExport("csv", columns, [record, { ...record, text: "\u200b @note", amount: "-1.5" }])
    const rows = parse(bytes, { bom: true })
    assert.deepEqual(rows, [
        ["'=Customer", ...labels.slice(1)],
        ["'" + record.text, record.serial, "-1.5", "false", ""],
        ["'\u200b @note", record.serial, "'-1.5", "false", ""],
    ])
    assert.ok(!bytes.includes(record.unselected))
})

test("Excel preserves typed cells, long IDs and literal formulas with XML characters", async () => {
    const bytes = encodeTableExport("xlsx", columns, [record, { ...record, text: "+test", amount: 12345678901234.56, ref: 1234567890123456 }])
    const xml = Buffer.from(unzipSync(bytes)["xl/worksheets/sheet1.xml"]!).toString()
    assert.doesNotMatch(xml, /<f[ >]|private-value/)
    const [sheet] = await readWorkbook(bytes, { trim: false })
    assert.deepEqual(sheet?.data, [
        labels, [record.text, record.serial, -1.5, false, null], ["+test", record.serial, "12345678901234.56", false, "1234567890123456"],
    ])
})

test("Excel columns continue after Z and oversized or missing values fail without partial downloads", async () => {
    const wide = Array.from({ length: 28 }, (_, i) => ({ field: "text", label: String(i) }))
    const [sheet] = await readWorkbook(encodeTableExport("xlsx", wide, [record]), { trim: false })
    assert.equal(sheet?.data[1]?.[27], record.text)
    assert.throws(() => encodeTableExport("xlsx", columns, [{ ...record, text: "a".repeat(32768) }]), /Excel/)
    assert.throws(() => encodeTableExport("xlsx", columns, [{ ...record, text: "\ud800" }]), /Excel/)
    for (const type of ["csv", "xlsx"] as const) {
        assert.throws(() => encodeTableExport(type, columns, [{}]), /字段/)
        const big = { ...record, text: "字".repeat(30000) }
        assert.throws(() => encodeTableExport(type, columns, Array(100).fill(big)), /8 MiB/)
    }
})
