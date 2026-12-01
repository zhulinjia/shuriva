import { querySchema } from "../../src/shared/workspace-schema.js"
import type { WorkspaceControl, WorkspaceDocument, WorkspaceQuery, WorkspaceRuntimeParams } from "../../src/shared/workspace-schema.js"
import type { DatasourceEngine, QueryRow } from "../datasources/contracts.js"
import type { DatasourceService } from "../datasources/service.js"
import { ServiceError } from "../errors.js"
import {
    getFixedRowFilters,
    getWorkspaceComponentBinding,
    validateWorkspaceBindings,
    validateWorkspaceComponentBinding,
} from "./runtime-validation.js"
import type { WorkspaceBindingSource } from "./runtime-validation.js"

type Filter = WorkspaceQuery["filters"][number]
type Scalar = Exclude<Filter["value"], null>
type Numeric = { digits: bigint; exponent: number }

function invalidParams(message: string): never {
    throw new ServiceError("invalid_input", message, "workspace_invalid_params")
}

async function readBindingSource(sources: DatasourceService, id: string): Promise<WorkspaceBindingSource> {
    const source = sources.getPublic(id)
    if (!source) throw new ServiceError("not_found", "工作台的数据源不存在。")
    const schema = await sources.describe(id)
    const partial = schema.warnings.some((warning) => warning.code === "tables_truncated" || warning.code === "columns_truncated")
    return { engine: source.engine, tables: schema.tables, primaryKeyTables: partial ? [] : schema.tables }
}

export async function validateWorkspaceForSave(sources: DatasourceService, document: WorkspaceDocument): Promise<void> {
    if (document.version === 1) return
    const ids = [...new Set(document.queries.map((query) => query.datasourceId))]
    const metadata = new Map(await Promise.all(ids.map(async (id) => [id, await readBindingSource(sources, id)] as const)))
    validateWorkspaceBindings(document, (id) => metadata.get(id))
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

function parseValue(value: unknown, type: WorkspaceControl["valueType"], engine: DatasourceEngine): Scalar {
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
        if (engine === "mysql") invalidParams("当前 MySQL 连接暂不支持使用超出安全整数范围的值筛选或查看详情。")
        return exact.toString()
    }
    parseNumeric(text)
    return text
}

function getControlFilters(control: WorkspaceControl, raw: unknown, engine: DatasourceEngine): Filter[] {
    if (control.operator !== "range") {
        return [{ field: control.field, operator: control.operator, value: parseValue(raw, control.valueType, engine) }]
    }
    if (!raw || typeof raw !== "object" || (!("from" in raw) && !("to" in raw))) invalidParams("范围筛选至少需要一个边界。")
    const from = "from" in raw && raw.from !== undefined ? parseValue(raw.from, control.valueType, engine) : undefined
    const to = "to" in raw && raw.to !== undefined ? parseValue(raw.to, control.valueType, engine) : undefined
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

function executeBoundQuery(sources: DatasourceService, query: WorkspaceQuery): Promise<QueryRow[]> {
    const parsed = querySchema.safeParse(query)
    if (!parsed.success) invalidParams("固定条件和运行条件超出查询限制，请减少条件后重试。")
    return sources.execute(parsed.data)
}

export async function executeWorkspaceComponent(
    sources: DatasourceService,
    document: WorkspaceDocument,
    componentId: string,
    params: WorkspaceRuntimeParams = {},
): Promise<QueryRow[]> {
    const binding = getWorkspaceComponentBinding(document, componentId)
    const { component, query, row } = binding
    const requestedControls = Object.entries(params.controls ?? {})
    if (row) {
        if (params.rowKey === undefined || requestedControls.length || params.orderBy || params.offset !== undefined) {
            invalidParams("行详情只接受所选记录的主键。")
        }
        const source = await readBindingSource(sources, query.datasourceId)
        const type = validateWorkspaceComponentBinding(binding, () => source)
        if (!type) throw new ServiceError("invalid_input", "行主键不可用。", "workspace_invalid_row_binding")
        const key = type === "text" && typeof params.rowKey === "string" ? params.rowKey : parseValue(params.rowKey, type, source.engine)
        return executeBoundQuery(sources, {
            ...query,
            filters: [...getFixedRowFilters(query, row), { field: row.keyField, operator: "eq", value: key }],
            limit: 1,
            offset: 0,
        })
    }

    if (params.rowKey !== undefined) invalidParams("该组件未绑定行主键。")
    if (component.type !== "table") {
        if (requestedControls.length || params.orderBy || params.offset !== undefined) invalidParams("该组件没有筛选、排序或分页参数。")
        return sources.execute(query)
    }
    if (params.orderBy && !query.fields.includes(params.orderBy.field)) invalidParams("只能按当前表格的显示字段排序。")
    const filters = [...query.filters]
    if (requestedControls.length) {
        const controls = new Map(binding.controls?.map((control) => [control.id, control]))
        if (requestedControls.some(([id]) => !controls.has(id))) invalidParams("请求包含未绑定的筛选条件。")
        const source = await readBindingSource(sources, query.datasourceId)
        validateWorkspaceComponentBinding(binding, () => source)
        for (const [id, value] of requestedControls) {
            const control = controls.get(id)
            if (!control) invalidParams("请求包含未绑定的筛选条件。")
            filters.push(...getControlFilters(control, value, source.engine))
        }
    }
    return executeBoundQuery(sources, {
        ...query,
        filters,
        orderBy: params.orderBy ?? query.orderBy,
        offset: params.offset ?? query.offset,
    })
}
