import { isApiEngine } from "../../../shared/schemas/datasource.js"
import { datasetParameters, ruleLookupSchema, ruleProposalSchema } from "../schemas/workspace-tool-input.js"
import type { WorkspaceToolDefinition } from "./types.js"

const outside = { ok: false, code: "scope_restricted", message: "请核对已授权的数据表和字段。" } as const

export const getBusinessRules = {
    name: "get_business_rules",
    description: "按表或字段分页查阅已确认的业务术语、指标、统计口径、单位及枚举字典。字段说明不足以判断取值或口径时，优先查对应字段的规则。规则总数为零时无需再查。没有字典不代表没有数据。只返回授权规则。",
    inputSchema: ruleLookupSchema,
    parametersForStep: ({ defaults }) => datasetParameters(ruleLookupSchema, defaults),
    execute({ sourceId, tableName, field, cursor = 0 }, { getDataset }) {
        const dataset = getDataset(sourceId, tableName)
        if (!dataset || (field && !dataset.columns.some(c => c.name === field))) return outside
        const rules = (field ? [] : dataset.businessRules ?? []).concat(dataset.columns
            .filter(c => !field || c.name === field).flatMap(c => c.businessRules ?? []))
        const end = cursor + 1
        return { ok: true, data: { tableName, rules: rules.slice(cursor, end), nextCursor: end < rules.length ? end : null } }
    },
} satisfies WorkspaceToolDefinition<"get_business_rules", typeof ruleLookupSchema, unknown>

export const proposeBusinessRule = {
    name: "propose_business_rule",
    description: "用户要求定义术语或保存口径时给出一条候选说明。别名可选。仅字段能附单位、枚举字典、业务时区（IANA 名称）。不猜测取值，口径不明先询问。用户确认才保存，说明不改变计算、授权或时间转换。",
    inputSchema: ruleProposalSchema,
    rawInput: true,
    execute(input, { getDataset }) {
        const dataset = getDataset(input.sourceId, input.tableName)
        if (!dataset || isApiEngine(dataset.engine) || dataset.warnings.length) return outside
        if (input.field && !dataset.columns.some(c => c.name === input.field &&
            c.capabilities?.read !== false && !c.capabilities?.masked)) return outside
        return { ok: true, data: { proposed: true, saved: false } }
    },
} satisfies WorkspaceToolDefinition<"propose_business_rule", typeof ruleProposalSchema, unknown>
