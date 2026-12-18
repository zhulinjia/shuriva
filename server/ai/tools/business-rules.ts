import { ruleLookupSchema, ruleProposalSchema } from "../schemas/workspace-tool-input.js"
import type { WorkspaceToolDefinition } from "./types.js"

const outside = { ok: false, code: "scope_restricted", message: "请核对已授权的数据表和字段。" } as const

export const getBusinessRules = {
    name: "get_business_rules",
    description: "分页查阅授权表或字段的已确认业务术语、可引用的指标、统计口径、单位及枚举字典。没有字典不代表没有数据。绝不读取业务记录。",
    inputSchema: ruleLookupSchema,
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
    description: "仅当用户要求定义术语或保存业务口径时提出候选说明。只向用户展示建议，不能保存或授权。",
    inputSchema: ruleProposalSchema,
    execute(input, { getDataset }) {
        const dataset = getDataset(input.sourceId, input.tableName)
        if (!dataset || (input.field && !dataset.columns.some(c => c.name === input.field))) return outside
        return { ok: true, data: { proposed: true, saved: false } }
    },
} satisfies WorkspaceToolDefinition<"propose_business_rule", typeof ruleProposalSchema, unknown>
