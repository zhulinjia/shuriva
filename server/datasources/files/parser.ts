import { MAX_FILE_BYTES } from "../../../shared/file-import-limits.js"
import { parse } from "csv-parse/sync"
import { workbookErrors } from "./workbook-errors.js"
import readWorkbook from "read-excel-file/universal-single-thread"
import { ServiceError } from "../../errors.js"
import { temporalFormat } from "../temporal.js"
import { validFileIdentifier } from "../../../shared/file-identifiers.js"
import type { FileUpload, FileCell, ImportTablePreview } from "../../../shared/schemas/file-import.js"

export type ImportTable = ImportTablePreview & { types: ("TEXT" | "INTEGER" | "REAL" | "DATE" | "DATETIME" | "")[] }
const MAX_ROWS = 25000
const MAX_COLUMNS = 128
const MAX_CELLS = 250000
const MAX_SHEETS = 32

function invalid(message: string, reason?: string): never {
    throw new ServiceError("invalid_input", message, reason)
}

function numericCsv(value: string): boolean {
    if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) return false
    if (Number(value) === 0 && /[1-9]/.test(value)) return false
    return value.replace(/[^\d]/g, "").replace(/^0+/, "").length <= 15 && Number.isFinite(Number(value))
}

type InputRows = (string | number | Date | boolean | null)[][]

function columnType(rows: FileCell[][], i: number, csv: boolean): ImportTable["types"][number] {
    let type: ImportTable["types"][number] = ""
    for (const row of rows) {
        const cell = row[i]
        if (cell === null || cell === undefined) continue
        if (typeof cell === "string" && !(csv && numericCsv(cell))) {
            const format = temporalFormat(cell)
            if (!format) return "TEXT"
            const temporal = format === "date" ? "DATE" : "DATETIME"
            if (type && type !== temporal) return "TEXT"
            type = temporal
        } else {
            if (type === "DATE" || type === "DATETIME") return "TEXT"
            type = type === "REAL" || !Number.isSafeInteger(Number(cell)) ? "REAL" : "INTEGER"
        }
    }
    return type
}

function parseTable(data: InputRows, name: string, fileIndex: number, csv: boolean, budget: { text: number }): ImportTable {
    const [header, ...body] = data
    if (!header?.length || header.length > MAX_COLUMNS || body.length > MAX_ROWS || data.length * header.length > MAX_CELLS)
        invalid("工作表为空或超过限制（128 列、25,000 行、250,000 个单元格）。")
    const columns = header.map((cell) => typeof cell === "string" ? cell.trim() : "")
    if (!columns.every(validFileIdentifier) || new Set(columns.map((column) => column.toLowerCase())).size !== columns.length)
        invalid("首行需要填写互不重复的文本列名，请整理表头后重试。", "invalid_file_header")
    // The XLSX reader encodes spreadsheet wall times in UTC components. Keep midnight
    // as a timestamp when another native date in the same column includes a clock.
    const withTime = new Set<number>()
    if (!csv) for (const row of body) row.forEach((cell, i) => {
        if (cell instanceof Date && cell.getTime() % 86_400_000 !== 0) withTime.add(i)
    })
    const rows: FileCell[][] = []
    for (const row of body) {
        if (row.length > columns.length) invalid("存在超出表头的单元格，请检查文件列数。")
        if (row.every((cell) => cell === null || cell === "")) continue
        rows.push(columns.map((_, i) => {
            const value = row[i]
            if (value === null || value === undefined || value === "") return null
            if (typeof value === "string") {
                if (value.length > 16000 || value.includes("\0")) invalid("单元格含有不支持的字符或长度超过 16,000。")
                // Shared XLSX strings can expand dramatically when serialized as individual cells.
                budget.text += value.length
                if (budget.text > 8 * 1024 * 1024) invalid("本批单元格文本总长度超过限制，请分批导入。")
                return value
            }
            if (value instanceof Date) return value.toISOString().slice(0, withTime.has(i) ? -1 : 10)
            if (typeof value === "boolean") return value ? "TRUE" : "FALSE"
            return value
        }))
    }
    const types = columns.map((_, i) => columnType(rows, i, csv))
    for (const row of rows) {
        types.forEach((type, i) => {
            const value = row[i]
            if (value !== null && value !== undefined) row[i] = type === "INTEGER" || type === "REAL" ? Number(value) : String(value)
        })
    }
    return { fileIndex, sheet: name, table: name, columns, types, rows, rowCount: rows.length }
}

export async function parseFiles(files: FileUpload[], preview: boolean) {
    const tables: ImportTable[] = []
    const warnings: string[] = []
    let totalBytes = 0
    let totalCells = 0
    let sheetCount = 0
    const budget = { text: 0 }
    const add = (data: InputRows, sheet: string, fileIndex: number, csv: boolean) => {
        sheetCount++
        if (sheetCount > MAX_SHEETS) invalid("每批最多读取 32 张表。")
        totalCells += data.length * (data[0]?.length ?? 0)
        if (totalCells > MAX_CELLS) invalid("本批数据超过 250,000 个单元格，请分批导入。")
        const table = parseTable(data, sheet, fileIndex, csv, budget)
        if (preview) table.rows = table.rows.slice(0, 5)
        tables.push(table)
    }
    for (const [fileIndex, file] of files.entries()) {
        if (file.content.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(file.content)) invalid("文件内容无效，请重新选择。")
        const bytes = Buffer.from(file.content, "base64")
        totalBytes += bytes.length
        if (totalBytes > MAX_FILE_BYTES) invalid("每批文件总大小最多为 8 MiB。")
        if (/\.csv$/i.test(file.name)) {
            try {
                const input = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
                let cells = 0
                const rows: string[][] = parse(input, {
                    skip_empty_lines: true,
                    max_record_size: 128 * 16000,
                    on_record: (row: string[], info: { records: number }) => {
                        cells += row.length
                        if (row.length > MAX_COLUMNS || info.records > MAX_ROWS + 1 || cells > MAX_CELLS) invalid("CSV 行、列或单元格数超出限制。")
                        return row
                    },
                })
                add(rows, file.name.slice(0, -4), fileIndex, true)
            } catch (error) {
                if (error instanceof ServiceError) throw error
                invalid("CSV 无法读取，请检查 UTF-8 编码、引号以及每行的列数。")
            }
        } else if (/\.xlsx$/i.test(file.name)) {
            try {
                const errors = workbookErrors(bytes)
                const sheets = await readWorkbook<string | number>(bytes, {
                    trim: false,
                    parseNumber: (raw) => {
                        const value = Number(raw)
                        return !Number.isFinite(value) || (value === 0 && /[1-9]/.test(raw.split(/[Ee]/)[0]!)) || (Number.isInteger(value) && !Number.isSafeInteger(value)) ? raw : value
                    },
                })
                for (const sheet of sheets) {
                    const errorCell = errors.get(sheet.sheet)
                    if (errorCell) {
                        warnings.push(`${file.name} · ${sheet.sheet} 的 ${errorCell.coordinate} ${errorCell.detail}，已跳过这张表。请修正公式后重新导入。`)
                        continue
                    }
                    if (!sheet.data.length) continue
                    try {
                        add(sheet.data, sheet.sheet, fileIndex, false)
                    } catch (error) {
                        if (error instanceof ServiceError && error.reason === "invalid_file_header") {
                            warnings.push(`${file.name} · ${sheet.sheet}：${error.message}`)
                        } else throw error
                    }
                }
            } catch (error) {
                if (error instanceof ServiceError) throw error
                invalid("Excel 工作簿无法读取，请选择未加密的 .xlsx 文件。")
            }
        } else invalid("仅支持 .csv 和 .xlsx 文件。")
    }
    if (!tables.length) invalid(warnings[0] ?? "没有可导入的表，请检查首行表头和数据。")
    return { tables, warnings }
}
