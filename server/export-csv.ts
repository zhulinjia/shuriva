/** Quote headers and data alike. Preserve typed negative numbers but escape formula-like strings. */
export function csv(columns: string[], values: Iterable<readonly unknown[]>, maxBytes: number) {
    const lines = ["\uFEFF"]
    let byteCount = 3
    function append(row: readonly unknown[]) {
        let line = ""
        for (const [index, value] of row.entries()) {
            const cell = String(value ?? "")
            if (byteCount + cell.length > maxBytes) return false
            const prefix = typeof value === "string" && /^[\s\p{Cc}\p{Cf}]*[=+@＝＋－＠\t\r\n-]/u.test(cell) ? "'" : ""
            const separator = index === row.length - 1 ? "\r\n" : ","
            const field = `"${prefix}${cell.replaceAll('"', '""')}"${separator}`
            byteCount += Buffer.byteLength(field)
            if (byteCount > maxBytes) return false
            line += field
        }
        lines.push(line)
        return true
    }
    if (!append(columns)) return
    for (const row of values) if (!append(row)) return
    return { text: lines.join(""), byteCount }
}
