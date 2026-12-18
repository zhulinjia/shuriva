import {
    assertValidSchema, buildSchema, getNullableType, isEnumType, isInputObjectType, isLeafType, isListType,
    isNonNullType, isObjectType, isRequiredArgument, isRequiredInputField, type GraphQLInputType,
    type GraphQLField, type GraphQLOutputType, type GraphQLSchema, type GraphQLType,
} from "graphql"
import {
    apiKeySchema, apiOperationSchema, type ApiField, type ApiInput, type ApiOperation,
} from "../../../shared/schemas/api-source.js"
import { ServiceError } from "../../errors.js"

export function invalid(): never {
    throw new ServiceError("invalid_input", "请检查 GraphQL 结构、操作类型、参数及字段路径。")
}

export function schemaFor(sdl: string) {
    if (!sdl || Buffer.byteLength(sdl) > 1_000_000) invalid()
    try {
        const schema = buildSchema(sdl, { noLocation: true, maxTokens: 40000 })
        assertValidSchema(schema)
        return schema
    } catch { return invalid() }
}

type Field = GraphQLField<unknown, unknown>
const valid = (key: string) => apiKeySchema.safeParse(key).success
const maxDepth = 6

export function scalarType(type: GraphQLType): ApiField["type"] {
    if (!isLeafType(type)) invalid()
    if (type.name === "Boolean") return "boolean"
    if (type.name === "Float") return "number"
    if (type.name === "Int") return "integer"
    return "string"
}

export function argumentInputs(root: Field) {
    const inputs: ApiInput[] = []
    let budget = 300
    function visit(value: GraphQLInputType, path: string[], required: boolean) {
        if (--budget < 0 || path.length > maxDepth || inputs.length >= 100) invalid()
        const type = getNullableType(value)
        if (isInputObjectType(type)) {
            if (type.isOneOf) invalid()
            for (const field of Object.values(type.getFields())) {
                visit(field.type, [...path, field.name], required && isRequiredInputField(field))
            }
            return
        }
        const leaf = isListType(type) ? getNullableType(type.ofType) : type
        inputs.push({
            key: path.join("_"), path, type: scalarType(leaf), required,
            ...(isListType(type) && { list: true }),
            ...(isEnumType(leaf) && { choices: leaf.getValues().map(v => v.name) }),
        })
    }
    for (const arg of root.args) visit(arg.type, [arg.name], isRequiredArgument(arg))
    return inputs
}

function selectable(field: Field) {
    return valid(field.name) && !field.args.some(isRequiredArgument) && !field.deprecationReason
}

function projection(root: Field, inputs: ApiInput[], read: boolean) {
    const fields: ApiField[] = []
    let result: string[] = []
    let page: ApiOperation["page"] = { kind: "none" }
    let relay = false
    const base = getNullableType(root.type)
    let output: GraphQLOutputType = root.type
    if (isObjectType(base)) {
        const props = base.getFields()
        const collections = Object.values(props).filter(f => selectable(f) && isListType(getNullableType(f.type)))
        // Prefer an explicit collection wrapper; unrelated lists on a single record stay unselected.
        const list = collections.find(f => ["edges", "nodes", "items", "rows", "records"].includes(f.name))
        if (list) {
            result = [list.name]
            output = list.type
            relay = list.name === "edges"
            const info = getNullableType(props.pageInfo?.type)
            if (read && inputs.some(i => i.key === "first" && i.type === "integer") &&
                inputs.some(i => i.key === "after" && i.type === "string" && !i.required) &&
                isObjectType(info) && info.getFields().endCursor && info.getFields().hasNextPage) {
                page = { kind: "cursor", position: "after", size: "first",
                    next: ["pageInfo", "endCursor"], more: ["pageInfo", "hasNextPage"] }
            }
            if (read && props.totalCount && String(getNullableType(props.totalCount.type)) === "Int") page.total = ["totalCount"]
        }
    }
    let budget = 300
    function visit(value: GraphQLOutputType, path: string[], ancestors: string[], nullable: boolean) {
        if (--budget < 0 || fields.length >= 100 || path.length > maxDepth) return
        const type = getNullableType(value)
        const optional = nullable || !isNonNullType(value)
        if (isLeafType(type)) {
            const key = (relay && path[0] === "node" ? path.slice(1) : path).join("_") || "value"
            if (!valid(key) || fields.some(f => f.key === key)) return
            fields.push({ key, path, type: scalarType(type), nullable: optional })
        } else if (isObjectType(type) && !ancestors.includes(type.name)) {
            for (const field of Object.values(type.getFields())) {
                if (budget <= 0 || fields.length >= 100) break
                if (!selectable(field) || relay && !path.length && field.name !== "node") continue
                visit(field.type, [...path, field.name], [...ancestors, type.name], optional)
            }
        }
    }
    const outputType = getNullableType(output)
    visit(isListType(outputType) ? outputType.ofType : output, [], [], false)
    if (!fields.length) invalid()
    return { fields, result, page }
}

export function discover(schema: GraphQLSchema) {
    const operations: ApiOperation[] = []
    const warnings = ["仅提取可直接读取的标量字段和单层集合，已生成停用的接口草稿。请核对字段、参数、分页与用途后再启用。"]
    if (schema.getSubscriptionType()) warnings.push("当前不启用实时订阅。")
    let skipped = 0
    const types = [schema.getQueryType(), schema.getMutationType()] as const
    for (const [index, type] of types.entries()) {
        const read = index === 0
        for (const root of Object.values(type?.getFields() ?? {})) {
            if (operations.length >= 100 || !valid(root.name)) { skipped++; continue }
            const id = operations.some(op => op.id === root.name) ? "mutation_" + root.name : root.name
            try {
                const inputs = argumentInputs(root)
                const details = projection(root, inputs, read)
                if (operations.some(op => op.id === id)) invalid()
                operations.push(apiOperationSchema.parse({
                    id, name: root.name, root: root.name, kind: read ? "read" : "write", method: "POST", path: "",
                    enabled: false, ai: false, automatic: false, inputs, ...details,
                }))
            } catch { skipped++ }
        }
    }
    if (skipped) warnings.push("已跳过 " + skipped + " 个超出范围或类型不受支持的操作。")
    return { operations, warnings }
}
