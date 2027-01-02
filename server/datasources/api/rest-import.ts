import { parseDocument } from "yaml"
import { apiKeySchema, apiOperationSchema, type ApiInput, type ApiOperation } from "../../../shared/schemas/api-source.js"
import { checkPath, headerName } from "./transport.js"

type Obj = Record<string, unknown>
type Location = NonNullable<ApiInput["location"]>

function reject(): never { throw Error("Unsupported REST document") }
function object(value: unknown): Obj {
    if (!value || typeof value !== "object" || Array.isArray(value)) reject()
    return value as Obj
}
function list(value: unknown): unknown[] {
    if (value === undefined) return []
    if (!Array.isArray(value)) reject()
    return value
}
function operation(id: string, method: string, path: string): ApiOperation {
    checkPath(path)
    return apiOperationSchema.parse({
        id, name: id, method, path, kind: method === "GET" ? "read" : "write",
        enabled: false, ai: false, automatic: false, inputs: [], fields: [], result: [], page: { kind: "none" },
    })
}

const sensitive = /authorization|cookie|password|secret|token|api[-_]?key|signature|credential/i
function addInput(op: ApiOperation, where: Location, path: string[], type: ApiInput["type"], required: boolean, array = false) {
    if (!path.length || path.some(key => sensitive.test(key)) || op.inputs.length >= 100) reject()
    let key = path.join("_")
    if (op.inputs.some(item => item.key === key)) key = where + "_" + key
    op.inputs.push({ key, location: where, path, type, required, ...(array && { list: true }) })
}

// A small static token grammar, never interpreted by a command shell.
function tokens(text: string) {
    const input = text.trim().replace(/\\\r?\n/g, " ")
    if (/\p{Cc}|[$\x60]/u.test(input)) reject()
    const words: string[] = []
    let word = "", quote = ""
    for (let i = 0; i < input.length; i++) {
        const ch = input[i]!
        if (quote && ch === quote) quote = ""
        else if (ch === "\\" && quote !== "'") {
            const next = input[++i]
            if (!next || !/["\\ ]/.test(next)) reject()
            word += next
        } else if (quote) word += ch
        else if (ch === "'" || ch === '"') quote = ch
        else if (ch === " ") {
            if (word) words.push(word)
            word = ""
        } else if (/[;&|<>()*]/.test(ch)) reject()
        else word += ch
    }
    if (quote || words[0] !== "curl") reject()
    if (word) words.push(word)
    return words.slice(1)
}

function scalar(value: unknown): ApiInput["type"] {
    if (typeof value === "boolean") return "boolean"
    if (typeof value === "string") return "string"
    if (typeof value === "number" && Number.isFinite(value)) return Number.isSafeInteger(value) ? "integer" : "number"
    return reject()
}

function bodyInputs(op: ApiOperation, body: Obj, path: string[]) {
    if (path.length >= 10 || !Object.keys(body).length) reject()
    for (const [name, value] of Object.entries(body)) {
        const next = [...path, name]
        if (Array.isArray(value)) {
            const type = scalar(value[0])
            if (value.some(item => scalar(item) !== type)) reject()
            addInput(op, "body", next, type, true, true)
        } else if (typeof value === "object") bodyInputs(op, object(value), next)
        else addInput(op, "body", next, scalar(value), true)
    }
}

function endpoint(value: string) {
    const match = /^https?:\/\/([^/?#@\\\s]+)(\/[^?#]*)?$/i.exec(value)
    if (!match || /\p{Cc}/u.test(value)) reject()
    checkPath(match[2] ?? "")
    return new URL(value)
}

export function importCurl(text: string) {
    let method: string | undefined, url: string | undefined, data: string | undefined
    const names: string[] = []
    const words = tokens(text)
    for (let i = 0; i < words.length; i++) {
        const option = words[i]!
        const next = () => {
            const arg = words[++i]
            if (!arg || arg.startsWith("@")) reject()
            return arg
        }
        if (["-X", "--request"].includes(option) && !method) method = next().toUpperCase()
        else if (["-d", "--data", "--data-raw", "--data-binary", "--json"].includes(option) && !data) data = next()
        else if (["-H", "--header"].includes(option)) {
            const pair = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(next())
            if (!pair) reject()
            const name = pair[1]!
            if (/^content-type$/i.test(name) && !/^application\/json(?:\s*;|$)/i.test(pair[2]!)) reject()
            if (!sensitive.test(name) && !/^(content-type|accept|user-agent)$/i.test(name)) names.push(headerName(name))
        } else if (option === "--url" && !url) url = next()
        else if (!option.startsWith("-") && !url) url = option
        else reject()
    }
    if (!url || url.includes("#")) reject()
    const service = endpoint(url.split("?")[0]!)
    const op = operation("request", method ?? (data ? "POST" : "GET"), service.pathname)
    // Do not persist concrete identifiers from an example URL.
    op.path = op.path.split("/").map((segment, i) => {
        if (!segment || /^[A-Za-z][A-Za-z_-]{0,29}$/.test(segment) || /^v\d{1,3}$/.test(segment)) return segment
        const key = "segment" + i
        addInput(op, "path", [key], "string", true)
        return "{" + key + "}"
    }).join("/")
    for (const key of new URL(url).searchParams.keys()) {
        if (!sensitive.test(key)) addInput(op, "query", [key], "string", false)
    }
    for (const name of names) addInput(op, "header", [name.replaceAll("-", "_")], "string", false)
    if (data) bodyInputs(op, object(JSON.parse(data)), [])
    return { endpoint: service.origin, operations: [op], warnings: [
        "未保留认证、请求头值、参数示例或请求体值。请核对路径、参数、用途和返回结构，确认后再启用。",
    ] }
}

function documentRoot(text: string) {
    const yaml = parseDocument(text, { schema: "core", version: "1.2", logLevel: "silent" })
    if (yaml.errors.length || yaml.warnings.length) reject()
    const root = object(yaml.toJS({ maxAliasCount: 0 }))
    if (typeof root.openapi !== "string" || !/^3\.[01]\.\d+$/.test(root.openapi)) reject()
    let budget = 30000
    function check(value: unknown, depth: number) {
        if (--budget < 0 || depth > 40) reject()
        if (!value || typeof value !== "object") return
        for (const [name, child] of Object.entries(value)) {
            if (name === "$ref" && (typeof child !== "string" || !/^#\/components\/[\w./-]+$/.test(child)) ||
                name === "$dynamicRef" || name === "__proto__" || name === "constructor" || name === "prototype") reject()
            check(child, depth + 1)
        }
    }
    check(root, 0)
    return root
}

function resolver(root: Obj) {
    let budget = 8000
    return (value: unknown): Obj => {
        let current = object(value)
        const seen = new Set()
        if (--budget < 0) reject()
        while (typeof current.$ref === "string") {
            if (seen.size >= 10 || seen.has(current.$ref)) reject()
            seen.add(current.$ref)
            current = current.$ref.slice(2).split("/").reduce((obj, part) => {
                if (!Object.hasOwn(obj, part)) reject()
                return object(obj[part])
            }, root)
        }
        if (current.oneOf || current.anyOf || current.allOf) reject()
        return current
    }
}

function typeOf(schema: Obj): ApiInput["type"] {
    const type = schema.type
    if (type === "string" || type === "number" || type === "integer" || type === "boolean") return type
    return reject()
}

function describe(op: ApiOperation, path: Obj, item: Obj, resolve: ReturnType<typeof resolver>) {
    if (item.servers || path.servers) reject()
    for (const parameter of [...list(path.parameters), ...list(item.parameters)]) {
        const spec = resolve(parameter)
        const name = spec.name
        if (typeof name !== "string") reject()
        if (sensitive.test(name)) continue
        const where = spec.in
        if (where !== "query" && where !== "path" && where !== "header") reject()
        if (spec.style || spec.content || spec.explode === false) reject()
        const schema = resolve(spec.schema)
        const key = where === "header" ? headerName(name).replaceAll("-", "_") : name
        const array = schema.type === "array"
        addInput(op, where, [key], typeOf(array ? resolve(schema.items) : schema), where === "path" || spec.required === true, array)
    }
    function walk(schema: Obj, path: string[], input: boolean, required: boolean) {
        if (path.length > 10) reject()
        if (schema.type === "object" || schema.properties) {
            const requiredKeys = list(schema.required)
            for (const [name, field] of Object.entries(object(schema.properties))) {
                walk(resolve(field), [...path, name], input, required && requiredKeys.includes(name))
            }
        } else if (input) {
            const array = schema.type === "array"
            addInput(op, "body", path, typeOf(array ? resolve(schema.items) : schema), required, array)
        } else if (!path.some(key => sensitive.test(key))) {
            if (op.fields.length >= 100) reject()
            const type = typeOf(schema)
            const format = schema.format === "date" ? "date" : schema.format === "date-time" ? "datetime" : undefined
            op.fields.push({ key: path.join("_") || "value", path, type, nullable: !required || schema.nullable === true,
                ...(type === "string" && format && { format }) })
        }
    }
    // A single collection can be inferred. Never mix its row fields with sibling metadata.
    let collection: Obj | undefined
    function select(schema: Obj, path: string[]) {
        if (path.length > 10) reject()
        if (schema.type === "array") {
            if (collection || path.some(key => sensitive.test(key))) reject()
            collection = resolve(schema.items)
            op.result = path
        } else if (schema.properties) {
            for (const [name, field] of Object.entries(object(schema.properties))) select(resolve(field), [...path, name])
        }
    }
    const json = (operation: Obj) => resolve(object(object(operation.content)["application/json"]).schema)
    if (item.requestBody) walk(json(resolve(item.requestBody)), [], true, true)
    const responses = object(item.responses)
    const success = Object.keys(responses).find(code => /^2\d\d$/.test(code))
    if (success && success !== "204") {
        const response = json(resolve(responses[success]))
        select(response, [])
        walk(collection ?? response, [], false, true)
    }
}

export function importOpenApi(text: string) {
    const root = documentRoot(text)
    const resolve = resolver(root)
    const operations: ApiOperation[] = []
    const warnings = ["导入仅生成停用的接口草稿。请核对服务、授权、输入和响应字段。"]
    const servers = list(root.servers)
    let base: string | undefined
    if (servers.length === 1) {
        const value = object(servers[0]).url
        if (typeof value === "string" && /^https?:\/\//.test(value) && !/[{}]/.test(value)) base = endpoint(value).href
    }
    if (!base) warnings.push("请指定使用的服务地址。")
    for (const [path, node] of Object.entries(object(root.paths))) {
        const resource = resolve(node)
        for (const method of ["get", "post", "put", "patch", "delete"]) {
            if (!resource[method]) continue
            if (operations.length >= 100) reject()
            const item = resolve(resource[method])
            const name = apiKeySchema.safeParse(item.operationId).data
            const id = name && !operations.some(op => op.id === name) ? name : "operation_" + (operations.length + 1)
            const op = operation(id, method.toUpperCase(), path)
            try {
                describe(op, resource, item, resolve)
                operations.push(apiOperationSchema.parse(op))
            } catch {
                warnings.push("有接口的参数、引用或响应结构不受支持，已跳过。")
            }
        }
    }
    return { endpoint: base, operations, warnings }
}
