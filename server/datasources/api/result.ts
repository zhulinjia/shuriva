import { apiKeySchema, type ApiOperation, type ApiField } from "../../../shared/schemas/api-source.js"
import { ServiceError } from "../../errors.js"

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
export function inferStructure(body: unknown, requested: string[]) {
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
    return { fields, result, count: rows.length }
}

function project(value: unknown, f: ApiField) {
    if (value == null) return f.nullable ? null : upstream()
    if (f.type === "integer" ? !Number.isSafeInteger(value) : typeof value !== f.type) upstream()
    if (typeof value === "number" && (!Number.isFinite(value) || Number.isInteger(value) && !Number.isSafeInteger(value))) upstream()
    if (typeof value === "string" && value.length > 65536) upstream()
    return f.mask ? "•••" : value as string | number | boolean
}

export function projectResponse(op: ApiOperation, body: unknown, selected: string[], limit: number) {
    const fields = selected.map(key => op.fields.find(f => f.key === key) ?? upstream())
    const records = asRows(readPath(body, op.result))
    const rows = records.slice(0, limit).map(row => Object.fromEntries(fields.map(f => [f.key, project(readPath(row, f.path), f)])))
    if (Buffer.byteLength(JSON.stringify(rows)) > 2 * 1024 * 1024) upstream("接口结果过大，请减少字段或每页条数。")
    const { total, more, next } = op.page
    const count = total && readPath(body, total)
    const continuing = more && readPath(body, more)
    const cursor = next && readPath(body, next)
    if (total && (typeof count !== "number" || !Number.isSafeInteger(count) || count < rows.length) ||
        more && typeof continuing !== "boolean" ||
        next && cursor != null && (typeof cursor !== "string" || cursor.length > 4096)) upstream()
    return { rows, total: count as number | undefined, more: continuing as boolean | undefined,
        cursor: typeof cursor === "string" ? cursor : undefined, truncated: records.length > limit }
}
