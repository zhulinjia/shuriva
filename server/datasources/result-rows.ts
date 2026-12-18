import { ServiceError } from "../errors.js"
import type { CompiledQuery, QueryRow } from "./contracts.js"

const MAX_VALUE_BYTES = 256 * 1024
const MAX_RESULT_BYTES = 2 * 1024 * 1024
const MAX_EXPORT_RESULT_BYTES = 16 * 1024 * 1024

/** Normalize driver values before transport and enforce the limit on their actual JSON representation. */
export class ResultBuffer {
    readonly rows: QueryRow[] = []
    #bytes = 2
    readonly #maxBytes: number

    constructor(budget?: CompiledQuery["resultBudget"]) {
        this.#maxBytes = budget === "tableExport" ? MAX_EXPORT_RESULT_BYTES : MAX_RESULT_BYTES
    }

    append(row: Record<string, unknown>): void {
        const normalized: QueryRow = Object.create(null)
        let bytes = this.#bytes + 2 + Number(this.rows.length > 0)
        if (bytes > this.#maxBytes) tooLarge()
        let fields = 0
        for (const [name, value] of Object.entries(row)) {
            let cell = value
            if (value instanceof Uint8Array) cell = `[二进制 · ${value.byteLength} 字节]`
            else if (typeof value === "bigint") cell = Number.isSafeInteger(Number(value)) ? Number(value) : value.toString()
            if (typeof cell === "string" && Buffer.byteLength(cell) > MAX_VALUE_BYTES) tooLarge()
            const encoded = JSON.stringify(cell)
            if (encoded === undefined) tooLarge()
            const size = Buffer.byteLength(encoded)
            if (size > MAX_VALUE_BYTES) tooLarge()
            bytes += Buffer.byteLength(JSON.stringify(name)) + 1 + Number(fields++ > 0) + size
            if (bytes > this.#maxBytes) tooLarge()
            normalized[name] = typeof cell === "string" ? cell : (JSON.parse(encoded) as QueryRow[string])
        }
        this.rows.push(normalized)
        this.#bytes = bytes
    }
}

export function readResultRows(rows: Iterable<Record<string, unknown>>, budget?: CompiledQuery["resultBudget"]): QueryRow[] {
    const buffer = new ResultBuffer(budget)
    for (const row of rows) buffer.append(row)
    return buffer.rows
}

function tooLarge(): never {
    throw new ServiceError("invalid_input", "查询结果过大，请减少列、行数或长文本字段后重试。", "query_result_too_large")
}
