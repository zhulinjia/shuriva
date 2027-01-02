import { type ApiOperation, type ApiInput, type ApiValues, type ApiReadParams, apiCapabilitySchema, apiReadParamsSchema } from "../../../shared/schemas/api-source.js"
import { ServiceError } from "../../errors.js"

export function invalid(message: string): never {
    throw new ServiceError("invalid_input", message)
}

export function batchSize(op: ApiOperation, fallback = 50) {
    const choices = op.inputs.find(input => input.key === op.page.size)?.choices
    if (!choices) return fallback
    const supported = choices.map(Number).filter(n => choices.includes(String(n)) && apiReadParamsSchema.shape.size.safeParse(n).success)
    if (!supported.length) invalid("请核对接口允许的分页大小。")
    return Math.max(...supported)
}

function scalar(input: ApiInput, value: unknown) {
    if (value === null) return !input.required
    if (input.choices && !input.choices.includes(String(value))) return false
    return input.type === "integer" ? Number.isSafeInteger(value) : typeof value === input.type
}

function validateValue(input: ApiInput, value: unknown) {
    const valid = input.list ? Array.isArray(value) && value.every(v => scalar(input, v)) :
        !Array.isArray(value) && scalar(input, value)
    if (!valid || input.required && value === "") invalid("参数类型、范围或必填值不正确，请检查 " + input.key)
}

function managed(op: ApiOperation) {
    return [op.page.position, op.page.size, op.order?.field, op.order?.direction,
        ...Object.keys(op.constants ?? {})].filter((key): key is string => !!key)
}

export function validateInputs(op: ApiOperation) {
    const keys = managed(op)
    if (new Set(keys).size !== keys.length || keys.some(key => !op.inputs.some(i => i.key === key))) {
        invalid("固定参数、分页与排序必须使用不同且已声明的输入。")
    }
    for (const [key, value] of Object.entries(op.constants ?? {})) {
        validateValue(op.inputs.find(i => i.key === key)!, value)
    }
    if (op.page.kind === "none" && (op.page.position || op.page.size || op.page.next || op.page.more)) invalid("请先启用分页。")
    if (op.page.kind !== "none") {
        const next = op.page.next?.join(".")
        if (next && op.fields.some(f => [...op.result, ...f.path].join(".") === next)) {
            invalid("分页游标不能作为业务字段返回。")
        }
        const size = op.inputs.find(i => i.key === op.page.size)
        const position = op.inputs.find(i => i.key === op.page.position)
        if (size?.type !== "integer" || position?.type !== (op.page.kind === "cursor" ? "string" : "integer") ||
            position.list || size.list || op.page.kind === "cursor" && position.required) invalid("分页输入类型不匹配。")
    }
}

export function capabilities(op: ApiOperation, revision: string) {
    const reserved = managed(op)
    return apiCapabilitySchema.parse({
        revision, automatic: op.automatic, pagination: op.page.kind, total: !!op.page.total, identity: op.identity,
        inputs: op.inputs.filter(i => !reserved.includes(i.key)).map(({ path: _path, location: _location, ...input }) => input),
        sort: op.order?.allowed ?? [],
    })
}

export function parameters(op: ApiOperation, params: ApiReadParams, cursor?: string): ApiValues {
    const { inputs, sort, page = 1, size = batchSize(op) } = params
    const reserved = managed(op)
    if (Object.keys(inputs).some(key => reserved.includes(key) || !op.inputs.some(i => i.key === key))) invalid("参数未声明或不可覆盖。")
    const values: ApiValues = { ...op.constants, ...inputs }
    const paging = op.page
    if (paging.kind === "none" && page !== 1 || paging.kind === "cursor" && page !== 1 ||
        params.cursor && (paging.kind !== "cursor" || !cursor)) invalid("分页参数无效。")
    if (paging.kind !== "none") {
        values[paging.size!] = size
        if (paging.kind === "cursor") {
            if (cursor) values[paging.position!] = cursor
        } else values[paging.position!] = (page - 1) * (paging.kind === "offset" ? size : 1) +
            (paging.start ?? (paging.kind === "page" ? 1 : 0))
    }
    if (sort) {
        if (!op.order?.allowed.includes(sort.field)) invalid("此字段不支持排序。")
        values[op.order.field] = sort.field
        values[op.order.direction] = sort.direction
    }
    for (const input of op.inputs) {
        if (Object.hasOwn(values, input.key)) validateValue(input, values[input.key])
        else if (input.required) invalid("请填写 " + input.key)
    }
    return values
}
