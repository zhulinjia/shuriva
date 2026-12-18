import { zipSync } from "fflate"
import type { WorkspaceQueryRow } from "../../shared/schemas/workspace-results.js"
import { ServiceError } from "../errors.js"
import { csv } from "../export-csv.js"

export const exportMediaTypes = {
    csv: "text/csv; charset=utf-8",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
}

type Cell = string | number | boolean | null
type Column = { field: string; label: string }
const maxBytes = 8 * 1024 * 1024

function tooLarge(): never {
    throw new ServiceError("invalid_input", "导出内容超过 8 MiB，请减少导出列或缩小查询范围。", "export_limit")
}

function* project(columns: Column[], rows: WorkspaceQueryRow[]): Generator<Cell[]> {
    for (const row of rows) yield columns.map(({ field }) => {
        const value = row[field]
        if (!Object.hasOwn(row, field) || value === undefined || typeof value === "number" && !Number.isFinite(value)) {
            throw new ServiceError("conflict", "结果字段已变化，请刷新表格后重新导出。", "export_conflict")
        }
        return value !== null && typeof value === "object" ? JSON.stringify(value) : value
    })
}

function columnName(index: number) {
    let name = ""
    for (let n = index + 1; n; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + (n - 1) % 26) + name
    return name
}

function excelCell(address: string, value: Cell) {
    const tag = '<c r="' + address + '"'
    if (value === null) return tag + "/>"
    if (typeof value === "boolean") return tag + ' t="b"><v>' + Number(value) + "</v></c>"
    // Excel stores only 15 significant digits. Keep long identifiers as text, with no executable formulas.
    if (typeof value === "number" && Math.abs(value) < 1e15 && Number(value.toPrecision(15)) === value) {
        return tag + ' t="n"><v>' + value + "</v></c>"
    }
    const text = String(value)
    if (text.length > 32767 || /\p{Cs}/u.test(text)) {
        throw new ServiceError("invalid_input", "存在 Excel 无法完整表示的单元格，请选择 CSV。", "export_cell")
    }
    const escaped = text.replace(/_(?=x[\da-f]{4}_)/gi, "_x005F_")
        .replace(/[\p{Cc}\uFFFE\uFFFF]/gu, c => c === "\n" || c === "\t" ? c : "_x" + c.charCodeAt(0).toString(16).padStart(4, "0") + "_")
        .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    return tag + ' t="inlineStr"><is><t xml:space="preserve">' + escaped + "</t></is></c>"
}

const office = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
const sheet = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
const pkg = "http://schemas.openxmlformats.org/package/2006/"
const baseType = "application/vnd.openxmlformats-officedocument.spreadsheetml."
const relationship = (kind: string, target: string) =>
    Buffer.from(`<Relationships xmlns="${pkg}relationships"><Relationship Id="rId1" Type="${office}/${kind}" Target="${target}"/></Relationships>`)

function workbook(headers: string[], values: Generator<Cell[]>) {
    const letters = headers.map((_, i) => columnName(i))
    const xml = [`<worksheet xmlns="${sheet}"><sheetData>`]
    let bytes = Buffer.byteLength(xml[0]!)
    function append(row: Cell[]) {
        const n = xml.length
        let line = `<row r="${n}">`
        for (const [index, value] of row.entries()) {
            line += excelCell(letters[index]! + n, value)
            if (bytes + line.length > maxBytes) tooLarge()
        }
        line += "</row>"
        bytes += Buffer.byteLength(line)
        if (bytes > maxBytes) tooLarge()
        xml.push(line)
    }
    append(headers)
    for (const row of values) append(row)
    xml.push("</sheetData></worksheet>")
    const file = zipSync({
        "[Content_Types].xml": Buffer.from(`<Types xmlns="${pkg}content-types">
            <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
            <Override PartName="/xl/workbook.xml" ContentType="${baseType}sheet.main+xml"/>
            <Override PartName="/xl/worksheets/sheet1.xml" ContentType="${baseType}worksheet+xml"/></Types>`),
        "_rels/.rels": relationship("officeDocument", "xl/workbook.xml"),
        "xl/workbook.xml": Buffer.from(`<workbook xmlns="${sheet}" xmlns:r="${office}"><sheets><sheet name="数据" sheetId="1" r:id="rId1"/></sheets></workbook>`),
        "xl/_rels/workbook.xml.rels": relationship("worksheet", "worksheets/sheet1.xml"),
        "xl/worksheets/sheet1.xml": Buffer.from(xml.join("")),
    }, { level: 0 })
    if (file.byteLength > maxBytes) tooLarge()
    return Buffer.from(file.buffer, file.byteOffset, file.byteLength)
}

export function encodeTableExport(format: keyof typeof exportMediaTypes, columns: Column[], rows: WorkspaceQueryRow[]) {
    const headers = columns.map(column => column.label)
    const values = project(columns, rows)
    if (format === "xlsx") return workbook(headers, values)
    const result = csv(headers, values, maxBytes)
    if (!result) tooLarge()
    return Buffer.from(result.text)
}
