import {
    buildClientSchema, coerceInputValue, getIntrospectionQuery, getNullableType, isLeafType,
    isListType, isObjectType, isRequiredArgument, parse, printSchema, validate,
    type GraphQLField, type GraphQLOutputType, type GraphQLSchema, type IntrospectionQuery,
} from "graphql"
import {
    apiOperationSchema, apiValuesSchema, type ApiOperation, type ApiValues, type ApiField,
} from "../../../shared/schemas/api-source.js"
import { argumentInputs, discover, invalid, scalarType, schemaFor } from "./graphql-schema.js"
import { validateInputs } from "./parameters.js"
import type { ApiRequest } from "./transport.js"

export function introspectionRequest(): ApiRequest {
    return { method: "POST", path: "", body: { query: getIntrospectionQuery({ descriptions: false }) } }
}

export function fromIntrospection(body: unknown): string {
    try {
        if (!body || typeof body !== "object" || "errors" in body || !("data" in body)) invalid()
        const schema = printSchema(buildClientSchema(body.data as IntrospectionQuery))
        schemaFor(schema)
        return schema
    } catch { return invalid() }
}

export function importGraphql(sdl: string) {
    const schema = schemaFor(sdl)
    const { operations, warnings } = discover(schema)
    const supported = operations.filter(op => {
        try { inspect(schema, op); return true } catch { return false }
    })
    if (!supported.length) invalid()
    if (supported.length < operations.length) warnings.push("已跳过无法安全绑定字段和参数的操作。")
    return { schema: printSchema(schema), operations: supported, warnings }
}

class Selection {
    readonly children = new Map<string, Selection>()

    add(path: string[]) {
        let children = this.children
        for (const name of path) {
            const child: Selection = children.get(name) ?? new Selection()
            children.set(name, child)
            children = child.children
        }
    }

    print(): string {
        if (!this.children.size) return ""
        return " { " + [...this.children].map(([name, child]) => name + child.print()).join(" ") + " }"
    }
}

function outputType(start: GraphQLOutputType, path: string[]) {
    if (path.length > 7) invalid()
    let current = start
    for (const name of path) {
        const type = getNullableType(current)
        if (!isObjectType(type)) invalid()
        const child = type.getFields()[name]
        if (!child || child.args.some(isRequiredArgument)) invalid()
        current = child.type
    }
    return getNullableType(current)
}

function inspect(schema: GraphQLSchema, op: ApiOperation) {
    if (!apiOperationSchema.safeParse(op).success || op.method !== "POST" || op.path || !op.root) invalid()
    validateInputs(op)
    const type = op.kind === "read" ? schema.getQueryType() : schema.getMutationType()
    const root = type?.getFields()[op.root]
    if (!root) invalid()
    const allowed = argumentInputs(root)
    const mapped = new Set<string>()
    for (const input of op.inputs) {
        const path = (input.path ?? [input.key]).join(".")
        const actual = allowed.find(a => a.path!.join(".") === path)
        if (!actual || mapped.has(path) || input.location && input.location !== "body" ||
            !!input.list !== !!actual.list || input.type !== actual.type || actual.required && !input.required ||
            actual.choices && (!input.choices?.length || input.choices.some(name => !actual.choices?.includes(name)))) invalid()
        mapped.add(path)
    }
    if (allowed.some(a => a.required && !mapped.has(a.path!.join(".")))) invalid()
    const data = outputType(root.type, op.result)
    const record = isListType(data) ? data.ofType : data
    let cost = 0
    for (const field of op.fields) {
        if (field.path.length + op.result.length > 7 || scalarType(outputType(record, field.path)) !== field.type) invalid()
        cost += field.path.length + 1
    }
    if (cost > 300 || !op.fields.length && !op.success && !isLeafType(data)) invalid()
    const control = (path: string[] | undefined, expected?: ApiField["type"]) => {
        if (!path) return
        const field = scalarType(outputType(root.type, path))
        if (expected && field !== expected) invalid()
    }
    control(op.page.next, "string")
    control(op.page.more, "boolean")
    control(op.page.total, "integer")
    control(op.success?.path)
    return root
}

export function validateGraphql(sdl: string, ops: ApiOperation[]): void {
    const schema = schemaFor(sdl)
    for (const op of ops) inspect(schema, op)
}

function variablesFor(root: GraphQLField<unknown, unknown>, op: ApiOperation, values: ApiValues) {
    if (!apiValuesSchema.safeParse(values).success || Object.keys(values).some(key => !op.inputs.some(i => i.key === key))) invalid()
    const variables: Record<string, unknown> = {}
    for (const input of op.inputs) {
        const value = values[input.key]
        if (op.constants && Object.hasOwn(op.constants, input.key) && op.constants[input.key] !== value) invalid()
        if (value === undefined) {
            if (input.required) invalid()
            continue
        }
        const parts = input.path ?? [input.key]
        if (value !== null && !!input.list !== Array.isArray(value)) invalid()
        if (["first", "last", "limit", "pageSize"].includes(parts.at(-1)!) && typeof value === "number" &&
            (value < 0 || value > 200)) invalid()
        for (const v of Array.isArray(value) ? value : [value]) {
            if (v === null ? input.required : input.type === "integer" ? !Number.isSafeInteger(v) : typeof v !== input.type) invalid()
            if (v !== null && input.choices && !input.choices.includes(String(v))) invalid()
        }
        let target = variables
        for (const name of parts.slice(0, -1)) {
            target[name] ??= {}
            target = target[name] as Record<string, unknown>
        }
        target[parts.at(-1)!] = value
    }
    const args = root.args.filter(arg => Object.hasOwn(variables, arg.name))
    for (const arg of args) coerceInputValue(variables[arg.name], arg.type, invalid)
    return { args, variables }
}

export function graphqlRequest(sdl: string, op: ApiOperation, values: ApiValues, fields = op.fields.map(f => f.key)): ApiRequest {
    try {
        const schema = schemaFor(sdl)
        const root = inspect(schema, op)
        if (new Set(fields).size !== fields.length || op.kind === "read" && !fields.length) invalid()
        const selection = new Selection()
        for (const key of fields) {
            const field = op.fields.find(f => f.key === key) ?? invalid()
            selection.add([...op.result, ...field.path])
        }
        for (const path of [op.page.next, op.page.more, op.page.total, op.success?.path]) if (path) selection.add(path)
        const { args, variables } = variablesFor(root, op, values)
        const definitions = args.length ? "(" + args.map(arg => "$" + arg.name + ": " + String(arg.type)).join(", ") + ")" : ""
        const bindings = args.length ? "(" + args.map(arg => arg.name + ": $" + arg.name).join(", ") + ")" : ""
        const kind = op.kind === "read" ? "query" : "mutation"
        // Only schema-verified names can be emitted. All request values remain typed variables.
        const query = kind + " Shuriva" + definitions + " { " + root.name + bindings + selection.print() + " }"
        if (validate(schema, parse(query, { maxTokens: 2000 })).length) invalid()
        return { method: "POST", path: "", body: { query, variables } }
    } catch { return invalid() }
}
