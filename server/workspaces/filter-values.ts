import type { WorkspaceControl, WorkspaceQuery } from "../../shared/schemas/workspace.js"
import type { DatasourceEngine } from "../../shared/schemas/datasource.js"
import { supportsExactIntegerText } from "../datasources/field-capabilities.js"
import { ServiceError } from "../errors.js"

type Filter = WorkspaceQuery["filters"][number]
type Scalar = Exclude<Filter["value"], null>
type Numeric = { digits: bigint; exponent: number }

export function invalidParams(message: string): never {
    throw new ServiceError("invalid_input", message, "workspace_invalid_params")
}

function parseNumeric(text: string): Numeric {
    const match = text.match(/^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d{1,3}))?$/)
    const whole = match?.[2] ?? ""
    const fraction = match?.[3] ?? ""
    const exponent = Number(match?.[4] ?? 0)
    if (!match || text.length > 128 || whole.length + fraction.length === 0 || Math.abs(exponent) > 308) {
        invalidParams("请填写有效的数值。")
    }
    return { digits: BigInt(`${match[1] === "-" ? "-" : ""}${whole}${fraction}`), exponent: exponent - fraction.length }
}

function compareNumeric(left: Scalar, right: Scalar): boolean {
    const from = parseNumeric(String(left))
    const to = parseNumeric(String(right))
    const common = Math.min(from.exponent, to.exponent)
    return from.digits * 10n ** BigInt(from.exponent - common) > to.digits * 10n ** BigInt(to.exponent - common)
}

export function parseFilterValue(value: unknown, type: "integer" | "text", engine: DatasourceEngine): string | number
export function parseFilterValue(value: unknown, type: WorkspaceControl["valueType"], engine: DatasourceEngine): Scalar
export function parseFilterValue(value: unknown, type: WorkspaceControl["valueType"], engine: DatasourceEngine): Scalar {
    if (type === "text") {
        if (typeof value !== "string" || value.length === 0) invalidParams("请填写有效的文本。")
        return value
    }
    if (type === "boolean") {
        if (typeof value !== "boolean") invalidParams("请选择是或否。")
        return value
    }
    if (type === "date") {
        if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000-")) {
            invalidParams("日期需要使用 YYYY-MM-DD 格式。")
        }
        const date = new Date(value)
        if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) invalidParams("请选择有效的日期。")
        return value
    }
    if (typeof value !== "number" && typeof value !== "string") invalidParams("请填写有效的数值。")
    const text = typeof value === "string" ? value.trim() : String(value)
    if (type === "integer") {
        if (!/^[+-]?\d{1,20}$/.test(text) || (typeof value === "number" && !Number.isSafeInteger(value))) {
            invalidParams("请填写有效的整数。长整数须使用精确的数字文本。")
        }
        const exact = BigInt(text)
        if (exact < -(2n ** 63n) || exact >= 2n ** 63n) invalidParams("整数超出了可查询的范围。")
        const numeric = Number(exact)
        if (Number.isSafeInteger(numeric)) return numeric
        if (!supportsExactIntegerText(engine)) invalidParams("当前 MySQL 连接暂不支持使用超出安全整数范围的值筛选或查看详情。")
        return exact.toString()
    }
    parseNumeric(text)
    return text
}

export function getControlFilters(control: WorkspaceControl, raw: unknown, engine: DatasourceEngine): Filter[] {
    if (control.operator !== "range") {
        return [{ field: control.field, operator: control.operator, value: parseFilterValue(raw, control.valueType, engine) }]
    }
    if (!raw || typeof raw !== "object" || (!("from" in raw) && !("to" in raw))) invalidParams("范围筛选至少需要一个边界。")
    const from = "from" in raw && raw.from !== undefined ? parseFilterValue(raw.from, control.valueType, engine) : undefined
    const to = "to" in raw && raw.to !== undefined ? parseFilterValue(raw.to, control.valueType, engine) : undefined
    if (from === undefined && to === undefined) invalidParams("范围筛选至少需要一个边界。")
    if (from !== undefined && to !== undefined) {
        const reversed = control.valueType === "date" ? String(from) > String(to) : compareNumeric(from, to)
        if (reversed) invalidParams("范围的起始值不能大于结束值。")
    }
    const result: Filter[] = []
    if (from !== undefined) result.push({ field: control.field, operator: "gte", value: from })
    if (to !== undefined) result.push({ field: control.field, operator: "lte", value: to })
    return result
}
