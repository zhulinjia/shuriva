import { z } from "zod"
import { apiEngineSchema } from "./datasource.js"

export const apiKeySchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,95}$/)
    .refine(key => !key.startsWith("__") && !Object.hasOwn(Object.prototype, key) && key !== "prototype")
export const apiPathSchema = z.array(apiKeySchema).max(10)
const label = z.string().trim().min(1).max(120)
const text = z.string().max(4000)
export const apiScalarSchema = z.union([text, z.number().finite(), z.boolean(), z.null()])
export const apiValueSchema = z.union([apiScalarSchema, z.array(apiScalarSchema).max(100)])
export const apiValuesSchema = z.record(apiKeySchema, apiValueSchema).refine(v => Object.keys(v).length <= 100)
const valueType = z.enum(["string", "integer", "number", "boolean"])
export const apiInputSchema = z.strictObject({
    key: apiKeySchema, label: label.optional(), type: valueType, required: z.boolean().optional(),
    list: z.boolean().optional(), choices: z.array(text).max(100).optional(),
    location: z.enum(["path", "query", "body", "header"]).optional(), path: apiPathSchema.optional(),
})
export const apiFieldSchema = z.strictObject({
    key: apiKeySchema, label: label.optional(), path: apiPathSchema, type: valueType, ai: z.boolean().optional(),
    nullable: z.boolean().optional(), format: z.enum(["date", "datetime"]).optional(),
}).refine(field => !field.format || field.type === "string", "只可为字符串返回字段指定日期或日期时间。")
export const apiPageSchema = z.strictObject({
    kind: z.enum(["none", "page", "offset", "cursor"]),
    position: apiKeySchema.optional(), size: apiKeySchema.optional(), start: z.int().min(0).max(1).optional(),
    next: apiPathSchema.optional(), more: apiPathSchema.optional(), total: apiPathSchema.optional(),
})
const distinct = (items: { key: string }[]) => new Set(items.map(item => item.key)).size === items.length
export const apiOperationSchema = z.strictObject({
    constants: z.record(apiKeySchema, apiScalarSchema).optional(),
    id: apiKeySchema, name: label, description: z.string().max(800).optional(),
    kind: z.enum(["read", "write"]), enabled: z.boolean(), ai: z.boolean(), automatic: z.boolean(),
    method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]), path: z.string().max(1024),
    inputs: z.array(apiInputSchema).max(100).refine(distinct), fields: z.array(apiFieldSchema).max(100).refine(distinct),
    result: apiPathSchema, page: apiPageSchema, identity: apiKeySchema.optional(),
    root: apiKeySchema.optional(), success: z.strictObject({ path: apiPathSchema, equals: apiScalarSchema }).optional(),
    order: z.strictObject({ field: apiKeySchema, direction: apiKeySchema, allowed: z.array(apiKeySchema).min(1).max(100) }).optional(),
}).superRefine((op, ctx) => {
    const reject = (message: string) => ctx.addIssue({ code: "custom", message })
    if (op.kind === "write" && (op.automatic || op.page.kind !== "none" || op.method === "GET")) reject("操作不能自动运行、分页或使用 GET。")
    if (op.enabled && op.kind === "read" && !op.fields.length) reject("请选择返回字段。")
    if (op.inputs.some(i => i.location === "path" && !i.required)) reject("路径参数必须为必填项。")
    if (new Set(op.fields.map(f => f.path.join("."))).size !== op.fields.length) reject("同一个返回路径只能配置一次。")
    const { position, size, kind, next } = op.page
    const keys = new Set(op.inputs.map(i => i.key))
    if (kind !== "none" && (!position || !size || !keys.has(position) || !keys.has(size) || position === size ||
        kind === "cursor" && !next?.length)) reject("分页需要位置、数量参数和对应的返回路径。")
    if (op.identity && !op.fields.some(f => f.key === op.identity)) reject("标识必须为可读取字段。")
    if (op.order) {
        const { field, direction, allowed } = op.order
        const accepts = (key: string, values: string[]) => op.inputs.some(input => input.key === key &&
            input.type === "string" && !input.required && !input.list &&
            values.every(v => !input.choices || input.choices.includes(v)))
        if (op.kind !== "read" || field === direction || !accepts(field, allowed) || !accepts(direction, ["asc", "desc"]) ||
            allowed.some(k => !op.fields.some(f => f.key === k))) {
            reject("排序仅适用于查询，请选择两个可选的文本参数，分别接受可排序字段和 asc、desc。")
        }
    }
})
export const apiAuthSchema = z.strictObject({
    kind: z.enum(["none", "bearer", "basic", "header"]), header: z.string().max(100).optional(),
    user: z.string().max(255).optional(), secret: z.string().min(1).max(8192).optional(),
})
export const apiSourceSchema = z.strictObject({
    name: label, engine: apiEngineSchema, endpoint: z.string().min(1).max(2048), auth: apiAuthSchema,
    operations: z.array(apiOperationSchema).max(100).refine(ops => new Set(ops.map(o => o.id)).size === ops.length),
    schema: z.string().max(1_000_000).optional(),
})
export const apiRevisionSchema = z.string().regex(/^[0-9a-f]{64}$/)
export const apiEditSchema = z.strictObject({ source: apiSourceSchema, revision: z.int().nonnegative() })
export const apiSavedSchema = z.strictObject({ id: z.uuid() })
export const apiImportSchema = z.strictObject({ format: z.enum(["curl", "openapi"]), text: z.string().min(1).max(1000000) })
export const apiImportResultSchema = z.strictObject({
    endpoint: z.string().optional(), operations: z.array(apiOperationSchema).max(100), warnings: z.array(z.string()),
})
export const apiTestSchema = apiEditSchema.extend({
    id: z.uuid().optional(), operationId: apiKeySchema, values: apiValuesSchema, confirmed: z.literal(true),
})
export const apiGraphqlImportSchema = z.strictObject({
    id: z.uuid().optional(), revision: z.int().nonnegative(), mode: z.enum(["sdl", "introspection"]),
    source: apiSourceSchema.extend({ name: z.string().max(120), endpoint: z.string().max(2048) }),
    confirmed: z.literal(true).optional(),
})
export type ApiGraphqlImport = z.infer<typeof apiGraphqlImportSchema>
export const apiGraphqlResultSchema = apiImportResultSchema.omit({ endpoint: true }).extend({ schema: z.string().max(1000000) })
export const apiTestResultSchema = z.strictObject({
    fields: z.array(apiFieldSchema), result: apiPathSchema, count: z.int().nonnegative(), partial: z.boolean().optional(),
})
export const apiSettingsSchema = z.strictObject({
    source: apiSourceSchema.extend({ auth: apiAuthSchema.omit({ secret: true }) }),
    revision: z.int().positive(), configured: z.boolean(), revisions: z.record(apiKeySchema, apiRevisionSchema),
})
export type ApiSettings = z.infer<typeof apiSettingsSchema>
export type ApiEdit = z.infer<typeof apiEditSchema>
export const apiBindingSchema = z.strictObject({ revision: apiRevisionSchema })
export const apiReadParamsSchema = z.strictObject({
    inputs: apiValuesSchema, cursor: z.string().min(1).max(100).optional(),
    page: z.int().positive().max(100000).optional(), size: z.int().positive().max(200).optional(),
    sort: z.strictObject({ field: apiKeySchema, direction: z.enum(["asc", "desc"]) }).optional(),
})
export const apiCapabilitySchema = z.strictObject({
    revision: apiRevisionSchema, automatic: z.boolean(), pagination: apiPageSchema.shape.kind,
    inputs: z.array(apiInputSchema.omit({ path: true, location: true })), sort: z.array(apiKeySchema),
    total: z.boolean(), identity: apiKeySchema.optional(),
})
export type ApiCapability = z.infer<typeof apiCapabilitySchema>
export type ApiOperation = z.infer<typeof apiOperationSchema>
export type ApiSource = z.infer<typeof apiSourceSchema>
export type ApiAuth = z.infer<typeof apiAuthSchema>
export type ApiValues = z.infer<typeof apiValuesSchema>
export type ApiInput = z.infer<typeof apiInputSchema>
export type ApiField = z.infer<typeof apiFieldSchema>
export type ApiReadParams = z.infer<typeof apiReadParamsSchema>
