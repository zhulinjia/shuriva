import type { BusinessRule } from "@shared/schemas/source-semantics"
import type { DatasourceTable } from "@shared/schemas/datasource-metadata"
import { createClientId } from "@shared/client-id"

type Metric = NonNullable<BusinessRule["metric"]>
type Condition = Metric["filters"][number]
export type ConditionDraft = Omit<Condition, "value"> & {
    id: string; kind: "text" | "number" | "boolean" | "null" | "empty"; value: string
}
export type MetricDraft = Omit<Metric, "filters"> & { filters: ConditionDraft[] }

export function editMetric(metric: Metric): MetricDraft {
    return { ...metric, filters: metric.filters.map(({ value, ...rest }) => ({
        ...rest, id: createClientId(), value: String(value ?? ""),
        kind: value === null ? "null" : value === "" ? "empty" :
            typeof value === "number" ? "number" : typeof value === "boolean" ? "boolean" : "text",
    })) }
}

function conditionValue({ kind, value }: ConditionDraft) {
    if (kind === "null") return null
    if (kind === "empty") return ""
    if (kind === "boolean") return value === "true"
    if (!value.trim()) throw new Error("请填写每项条件的比较值，或移除不需要的条件。")
    if (kind === "text") return value
    const number = Number(value)
    if (!Number.isFinite(number) || Number.isInteger(number) && !Number.isSafeInteger(number)) {
        throw new Error("条件数值无效或过大，请核对后重试。")
    }
    return number
}

export function readMetric(table: DatasourceTable, field: string, metric: MetricDraft): Metric {
    const names = [field, ...(metric.timeField ? [metric.timeField] : []), ...metric.filters.map(item => item.field)]
    if (names.some(name => !table.columns.some(column => column.name === name))) {
        throw new Error("请选择当前表中的指标字段、筛选字段和时间字段。")
    }
    return { ...metric, filters: metric.filters.map(item =>
        ({ field: item.field, operator: item.operator, value: conditionValue(item) })) }
}
