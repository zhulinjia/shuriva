import {
    apiImportResultSchema, apiOperationSchema, apiValuesSchema, type ApiInput, type ApiOperation, type ApiValues,
} from "../../../shared/schemas/api-source.js"
import { ServiceError } from "../../errors.js"
import { importCurl, importOpenApi } from "./rest-import.js"
import { checkPath, headerName, type ApiRequest } from "./transport.js"

function invalid(): never {
    throw new ServiceError("invalid_input", "请检查 REST 请求方法、相对路径、参数类型和位置。路径参数需要单独占用一个路径段。")
}

function location(input: ApiInput, op: ApiOperation) {
    return input.location ?? (op.method === "GET" ? "query" : "body")
}

function targetPath(input: ApiInput) {
    return input.path ?? [input.key]
}

function header(key: string) {
    const name = headerName(key.replaceAll("_", "-"))
    if (/token|secret|api-?key|auth|cookie/i.test(name)) invalid()
    return name
}

export function validateRest(op: ApiOperation): void {
    try {
        if (!apiOperationSchema.safeParse(op).success || op.root ||
            op.kind === "read" && op.method !== "GET" && op.method !== "POST") invalid()
        checkPath(op.path)
        const slots = new Set<string>()
        for (const segment of op.path.split("/")) {
            if (!/[{}]/.test(segment)) continue
            const match = /^\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(segment)
            if (!match || slots.has(match[1]!)) invalid()
            slots.add(match[1]!)
        }
        const targets: string[] = []
        for (const input of op.inputs) {
            const where = location(input, op)
            const path = targetPath(input)
            const key = path[0]
            if (!key || where !== "body" && path.length !== 1 || where === "body" && op.method === "GET") invalid()
            if ((where === "header" || where === "path") && input.list) invalid()
            if (where === "path" && !slots.delete(key)) invalid()
            const name = where + "." + (where === "header" ? header(key) : path.join(".")) + "."
            if (targets.some(other => name.startsWith(other) || other.startsWith(name))) invalid()
            targets.push(name)
        }
        if (slots.size || Object.keys(op.constants ?? {}).some(key => !op.inputs.some(input => input.key === key))) invalid()
    } catch { invalid() }
}

function assign(body: Record<string, unknown>, path: string[], value: unknown) {
    let node = body
    for (const key of path.slice(0, -1)) {
        node[key] ??= {}
        node = node[key] as Record<string, unknown>
    }
    node[path.at(-1)!] = value
}

export function restRequest(op: ApiOperation, values: ApiValues): ApiRequest {
    validateRest(op)
    if (!apiValuesSchema.safeParse(values).success || Object.keys(values).some(key => !op.inputs.some(i => i.key === key))) invalid()
    const query = new URLSearchParams()
    const headers: Record<string, string> = {}
    const body: Record<string, unknown> = {}
    let path = op.path
    for (const input of op.inputs) {
        const where = location(input, op)
        const parts = targetPath(input)
        const key = parts[0]!
        const value = values[input.key]
        if (op.constants && Object.hasOwn(op.constants, input.key) && value !== op.constants[input.key]) invalid()
        if (value === undefined) {
            if (input.required || where === "path") invalid()
            continue
        }
        if (where === "body") assign(body, parts, value)
        else if (where === "query") {
            for (const entry of Array.isArray(value) ? value : [value]) {
                if (entry === null) invalid()
                query.append(key, String(entry))
            }
        } else {
            if (value === null || Array.isArray(value)) invalid()
            if (where === "header") {
                if (/[^\x20-\x7e]/.test(String(value))) invalid()
                headers[header(key)] = String(value)
            } else {
                if (value === "") invalid()
                try { path = path.replace("{" + key + "}", encodeURIComponent(String(value))) } catch { invalid() }
            }
        }
    }
    try { checkPath(path) } catch { invalid() }
    return { method: op.method, path, query, headers, ...(op.inputs.some(i => location(i, op) === "body") && { body }) }
}

export function importRest(format: "curl" | "openapi", text: string) {
    try {
        if (Buffer.byteLength(text) > 1_000_000) invalid()
        const value = format === "curl" ? importCurl(text) : importOpenApi(text)
        const result = apiImportResultSchema.parse(value)
        if (!result.operations.length) invalid()
        result.operations.forEach(validateRest)
        return result
    } catch {
        throw new ServiceError("invalid_input", "无法安全导入。请提供一条静态、仅使用 JSON 的 cURL，或只含本地引用的 OpenAPI 3 文档。")
    }
}
