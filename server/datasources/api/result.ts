import { apiKeySchema, type ApiOperation, type ApiField } from "../../../shared/schemas/api-source.js"
import { ServiceError } from "../../errors.js"
import { temporalFormat } from "../temporal.js"

export function readPath(data: unknown, path: readonly string[]): unknown {
    let value = data
    for (const key of path) {
        if (value === null || typeof value !== "object" || !Object.hasOwn(value, key)) return
        value = (value as Record<string, unknown>)[key]
    }
    return value
}

export function upstream(message = "接口响应与已确认结构不一致，请检查返回节点和字段类型。"): never {
    throw new ServiceError("upstream_failure", message)
}

export function checkResponse(op: ApiOperation, status: number, body: unknown) {
    if (status < 200 || status >= 300) upstream(status === 429 ? "接口已限流，请稍后再试。" : "接口未成功返回，请核对授权和输入。")
    if (op.success && readPath(body, op.success.path) !== op.success.equals) upstream("接口未返回已约定的业务成功标记。")
}

// Never forward upstream GraphQL diagnostics or extensions to browsers, logs or the model.
export function graphqlData(body: unknown, op: ApiOperation) {
    if (!op.root) return upstream()
    const data = readPath(body, ["data", op.root])
    const errors = readPath(body, ["errors"])
    if (errors !== undefined && !Array.isArray(errors) || data === undefined) return upstream("GraphQL 未返回确认的根字段。")
    const partial = Array.isArray(errors) && errors.length > 0
    if (partial && (op.kind === "write" || data === null || errors.some(error => {
        const path = readPath(error, ["path"])
        return !Array.isArray(path) || path[0] !== op.root || path.length < 2
    }))) return upstream("GraphQL 执行结果无法确认。")
    return { data, partial }
}

function asRows(data: unknown) {
    if (data === undefined) upstream()
    return Array.isArray(data) ? data : [data]
}

// Only names and inferred scalar types cross the discovery boundary.
export function inferStructure(body: unknown, requested: string[], suggestDates = false) {
    const result = requested.length || Array.isArray(body) ? requested :
        [["data", "items"], ["data", "list"], ["data", "rows"], ["items"], ["rows"], ["list"], ["data"]]
            .find(path => Array.isArray(readPath(body, path))) ?? []
    const rows = asRows(readPath(body, result))
    const fields: ApiField[] = []
    function visit(value: unknown, path: string[], nulls: boolean) {
        if (fields.length >= 100 || path.length > 10 || Array.isArray(value)) return
        if (value && typeof value === "object") {
            for (const [name, child] of Object.entries(value)) {
                if (apiKeySchema.safeParse(name).success) visit(child, [...path, name], nulls)
            }
        } else if (value !== undefined && (value === null) === nulls) {
            const key = path.join("_") || "value"
            if (nulls && fields.some(f => path.length < f.path.length && path.every((part, i) => f.path[i] === part))) return
            if (key.length > 96 || fields.some(f => f.key === key)) return
            fields.push({ key, path, nullable: true, type: typeof value === "boolean" ? "boolean" :
                typeof value === "number" ? "number" : "string" })
        }
    }
    const sample = rows.slice(0, 8)
    for (const row of sample) visit(row, [], false)
    for (const row of sample) visit(row, [], true)
    if (suggestDates) for (const field of fields) {
        if (field.type !== "string") continue
        const values = sample.map(row => readPath(row, field.path)).filter(value => value != null)
        const format = typeof values[0] === "string" && temporalFormat(values[0])
        if (format && values.every(value => typeof value === "string" && temporalFormat(value) === format)) field.format = format
    }
    return { fields, result, count: rows.length }
}

function project(value: unknown, f: ApiField) {
    if (value == null) return f.nullable ? null : upstream()
    if (f.type === "integer" ? !Number.isSafeInteger(value) : typeof value !== f.type) upstream()
    if (typeof value === "number" && (!Number.isFinite(value) || Number.isInteger(value) && !Number.isSafeInteger(value))) upstream()
    if (typeof value === "string" && value.length > 65536) upstream()
    if (f.format && (typeof value !== "string" || temporalFormat(value) !== f.format)) {
        upstream("接口返回的日期或日期时间无效，请核对返回字段类型。")
    }
    return value as string | number | boolean
}

export const projectionLimit = 2 * 1024 * 1024

export function projectResponse(op: ApiOperation, body: unknown, selected: string[], limit = Infinity) {
    const fields = selected.map(key => op.fields.find(f => f.key === key) ?? upstream())
    const records = asRows(readPath(body, op.result))
    // Several output fields may refer to the same large value. Bound the JSON
    // projection while building it, including the keys, separators and brackets.
    const rowBytes = 2 + fields.reduce((n, f, i) => n + Buffer.byteLength(JSON.stringify(f.key)) + 1 + Number(i > 0), 0)
    const rows = []
    let bytes = 2
    for (let i = 0; i < Math.min(limit, records.length); i++) {
        bytes += rowBytes + Number(i > 0)
        rows.push(Object.fromEntries(fields.map(f => {
            const value = project(readPath(records[i], f.path), f)
            bytes += Buffer.byteLength(JSON.stringify(value))
            if (bytes > projectionLimit) upstream("接口结果过大，请减少字段或每页条数。")
            return [f.key, value] as const
        })))
    }
    const { total, more, next } = op.page
    const count = total && readPath(body, total)
    const continuing = more && readPath(body, more)
    const cursor = next && readPath(body, next)
    if (total && (typeof count !== "number" || !Number.isSafeInteger(count) || count < rows.length) ||
        more && typeof continuing !== "boolean" ||
        next && cursor != null && (typeof cursor !== "string" || cursor.length > 4096)) upstream()
    return { rows, bytes, total: count as number | undefined, more: continuing as boolean | undefined,
        cursor: typeof cursor === "string" ? cursor : undefined, truncated: records.length > limit }
}

export function projectBatch(op: ApiOperation, data: unknown, keys: string[], start: number, size: number, partial: boolean) {
    const single = op.page.kind === "none"
    const page = projectResponse(op, data, keys, single ? undefined : size)
    const length = page.rows.length
    const truncated = page.truncated || single && page.total !== undefined && page.total > length
    const part = { start, length, partial, truncated, unknownEnd: false, cursor: page.cursor, more: undefined as boolean | undefined }
    if (!partial && !truncated) {
        const cursor = op.page.kind === "cursor"
        const end = start + length
        const byTotal = page.total === undefined ? undefined : end < page.total
        const more = single ? false : page.more ?? (cursor ? !!page.cursor : byTotal)
        if (cursor && (more !== !!page.cursor || op.page.next && readPath(data, op.page.next) === undefined) ||
            byTotal !== undefined && more !== byTotal || more && !length || !cursor && more && length !== size ||
            page.total !== undefined && length && end > page.total) {
            upstream("接口分页位置、数量或下一页信息不一致，请核对分页设置后刷新。")
        }
        part.more = more
        if (more === undefined && length < size) part.truncated = part.unknownEnd = true
    }
    return { rows: page.rows, bytes: page.bytes, total: page.total, part }
}
