import type { WorkspaceControl, WorkspaceQuery } from "../../shared/schemas/workspace.js"
import type { DatasourceEngine } from "../../shared/schemas/datasource.js"
import { compareNumeric, invalidParams, parseControlValue } from "../datasources/filter-values.js"

type Filter = WorkspaceQuery["filters"][number]

export function getControlFilters(control: WorkspaceControl, raw: unknown, engine: DatasourceEngine): Filter[] {
    if (control.operator !== "range") {
        return [{ field: control.field, operator: control.operator, value: parseControlValue(raw, control.valueType, engine) }]
    }
    if (!raw || typeof raw !== "object" || (!("from" in raw) && !("to" in raw))) invalidParams("范围筛选至少需要一个边界。")
    const from = "from" in raw && raw.from !== undefined ? parseControlValue(raw.from, control.valueType, engine) : undefined
    const to = "to" in raw && raw.to !== undefined ? parseControlValue(raw.to, control.valueType, engine) : undefined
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
