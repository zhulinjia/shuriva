import { z } from "zod"
import { identifier } from "./common.js"

export const tableColumnFormats = [
    "plain", "badge", "date", "datetime", "datetimeMinute", "number", "currency", "percent", "relativeTime", "duration", "boolean",
    "maskedPhone",
    "tags", "progress", "rating", "json", "longText", "color", "email", "phone", "link", "image", "avatar", "file", "dictionary",
] as const

export const tableFormatLabels = {
    maskedPhone: "手机号隐藏中间四位（仅展示）", datetimeMinute: "日期时间（分钟）",
    plain: "原值", badge: "彩色标签", date: "日期", datetime: "日期时间", number: "数字", currency: "金额", percent: "百分比",
    relativeTime: "相对时间", duration: "时长（秒）", boolean: "是或否", tags: "多标签", progress: "进度", rating: "评分",
    json: "结构化数据", longText: "长文本", color: "颜色", email: "邮箱", phone: "电话", link: "链接", image: "图片",
    avatar: "头像", file: "文件信息", dictionary: "字典",
} satisfies Record<(typeof tableColumnFormats)[number], string>

export const tableTones = ["gray", "blue", "green", "red", "orange", "gold", "purple"] as const
export type TableTone = (typeof tableTones)[number]
export const tableToneLabels: Record<TableTone, string> = {
    gray: "灰色", blue: "蓝色", green: "绿色", red: "红色", orange: "橙色", gold: "金色", purple: "紫色",
}
const color = z.enum(tableTones)
const scalar = z.union([z.string().max(400), z.number().finite(), z.boolean()])
const mapping = z.strictObject({ value: scalar, label: z.string().trim().min(1).max(120), color: color.optional() })
const condition = z.strictObject({
    field: identifier.optional(),
    operator: z.enum([
        "eq", "ne", "gt", "gte", "lt", "lte", "between", "contains", "notContains", "isEmpty", "notEmpty", "in", "notIn", "expired", "withinDays",
    ]),
    value: scalar.optional(),
    values: z.array(scalar).min(1).max(50).optional(),
    compareField: identifier.optional(),
}).refine(({ operator, value, values, compareField }) => {
    if (operator === "expired" || operator === "notEmpty" || operator === "isEmpty") {
        return value === undefined && !values && !compareField
    }
    if (operator === "between" || operator === "in" || operator === "notIn") {
        return value === undefined && !compareField && !!values && (operator !== "between" || values.length === 2)
    }
    if (operator === "withinDays") {
        return !values && !compareField && typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 36500
    }
    if (operator === "contains" || operator === "notContains") {
        return !values && !compareField && typeof value === "string" && value.length > 0
    }
    return !values && (value !== undefined) !== (compareField !== undefined)
}, "请检查列规则的操作符、比较字段与条件值。")

const rule = z.strictObject({
    when: z.array(condition).min(1).max(8),
    join: z.enum(["and", "or"]).optional(),
    color,
    scope: z.enum(["cell", "row"]).optional(),
    bold: z.boolean().optional(),
    icon: z.enum(["alert", "check", "up", "down"]).optional(),
})
export type TableFormatCondition = z.infer<typeof condition>
export type TableFormatRule = z.infer<typeof rule>

const maxTablePrecision = 12
export const tablePrecisions = Array.from({ length: maxTablePrecision + 1 }, (_, index) => index)

const currencies = {
    CNY: { symbol: "¥", precision: 2 },
    USD: { symbol: "$", precision: 2 },
    EUR: { symbol: "€", precision: 2 },
    GBP: { symbol: "£", precision: 2 },
    JPY: { symbol: "JP¥", precision: 0 },
    HKD: { symbol: "HK$", precision: 2 },
} as const
export const defaultCurrency = "CNY" satisfies keyof typeof currencies
export const tableCurrencies = Object.keys(currencies) as readonly (keyof typeof currencies)[]
// decimalPlaces shifts the decimal point without converting the source to a float.
export const displayScales = {
    unit: { label: "原单位", decimalPlaces: 0, suffix: "", description: "原值" },
    cents: { label: "分转元", decimalPlaces: 2, suffix: "" },
    wan: { label: "元转万元", decimalPlaces: 4, suffix: "万", chart: "万" },
    percent: { label: "百分数（50 = 50%）", decimalPlaces: 0, suffix: "", summary: "已是百分数", description: "已经是百分数（50 表示 50%）" },
} as const
type Scale = keyof typeof displayScales
export const tableScales = Object.keys(displayScales) as readonly Scale[]
const scaleDescription = Object.values(displayScales).map(item => "description" in item ? item.description : item.label).join("、") + "。"

export function scaleLabel(scale: Scale, surface: "table" | "chart" | "summary", format?: TableFormatOptions["format"]) {
    const item = displayScales[scale]
    if (surface === "summary") return "summary" in item ? item.summary : item.label
    if (scale === "unit" && format === "percent") return "比例（0.5 = 50%）"
    return surface === "chart" && "chart" in item ? item.chart : item.label
}

export const tableTimeZones = ["UTC", "Asia/Shanghai", "local"] as const

export const formatOptionsShape = {
    format: z.enum(tableColumnFormats).optional(),
    precision: z.number().int().min(0).max(maxTablePrecision).optional(),
    currency: z.enum(tableCurrencies).optional(),
    scale: z.enum(tableScales).optional().describe(scaleDescription),
    timeZone: z.enum(tableTimeZones).optional(),
    dictionary: z.array(mapping).max(100)
        .refine((items) => new Set(items.map(({ value }) => String(value))).size === items.length, "字典原值不能重复。").optional(),
    rules: z.array(rule).max(20).optional().describe("按顺序取首个命中的样式。只能引用本次查询的输出字段。"),
}
const formatOptions = z.strictObject(formatOptionsShape)
export type TableFormatOptions = z.infer<typeof formatOptions>

export function currencyDisplay({ currency = defaultCurrency, precision }: Pick<TableFormatOptions, "currency" | "precision">) {
    const unit = currencies[currency]
    return { currency, symbol: unit.symbol, precision: precision ?? unit.precision }
}

export function compatibleScale({ scale, format }: TableFormatOptions) {
    if (!scale || scale === "unit") return true
    return scale === "percent" ? format === "percent" : format === "currency" || format === "number"
}

export function validateFormatReferences(columns: readonly TableFormatOptions[] | undefined, fields: readonly string[]) {
    const names = new Set(fields)
    return !columns?.some(({ rules }) => rules?.some(({ when }) => when.some(({ field, compareField }) =>
        (field !== undefined && !names.has(field)) || (compareField !== undefined && !names.has(compareField)),
    )))
}

export function describeFormatChanges(before?: TableFormatOptions, after?: TableFormatOptions) {
    const changes: string[] = []
    if (before?.precision !== after?.precision) changes.push("调整显示精度")
    if (before?.currency !== after?.currency) changes.push("更改币种")
    if (before?.scale !== after?.scale) changes.push("更改显示单位")
    if (before?.timeZone !== after?.timeZone) changes.push("更改显示时区")
    if (JSON.stringify(before?.dictionary ?? []) !== JSON.stringify(after?.dictionary ?? [])) changes.push("更新字典映射")
    if (JSON.stringify(before?.rules ?? []) !== JSON.stringify(after?.rules ?? [])) changes.push("更新条件格式")
    return changes
}
