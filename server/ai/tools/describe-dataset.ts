import { supportsWorkspaceControl, workspaceControlTypes } from "../../../shared/workspace-controls.js"
import { datasetParameters, describeDatasetInputSchema } from "../schemas/workspace-tool-input.js"
import { datasourceFieldType } from "../../datasources/field-capabilities.js"
import { describeRules } from "../../datasources/ai-metadata.js"
import type { WorkspaceToolContext, WorkspaceToolDefinition } from "./types.js"

export const datasetPageSize = 40
const operators = Object.keys(workspaceControlTypes) as (keyof typeof workspaceControlTypes)[]

export const describeDataset = {
    name: "describe_dataset",
    provides: "dataset",
    description: "分页查看已授权数据集的字段、类型、业务说明及已确认指标。数据库还提供主键和关系，接口提供运行时输入、分页、排序及自动读取能力。无业务记录。businessRuleCount 是该数据集的已授权业务规则总数，零表示没有可查规则。不能把字段行号当作表引用。",
    inputSchema: describeDatasetInputSchema,
    parametersForStep: ({ defaults }) => datasetParameters(describeDatasetInputSchema, defaults),
    execute({ sourceId, tableName, cursor = 0, relationCursor = 0 }, { getDataset, recordPage }: Pick<WorkspaceToolContext, "getDataset" | "recordPage">) {
        const dataset = getDataset(sourceId, tableName)
        if (!dataset) return { ok: false, code: "scope_restricted", message: "该数据集在本次可用范围之外。" }
        const { api } = dataset
        const end = cursor + datasetPageSize
        let remainingMetrics = 8
        const columns = dataset.columns.slice(cursor, end).map((column) => {
            const valueType = datasourceFieldType(column.type, dataset.engine)
            const metrics = column.businessRules?.flatMap(rule => rule.metric ? [{ label: rule.label, ...rule.metric }] : [])
            const shown = metrics?.slice(0, remainingMetrics) ?? []
            remainingMetrics -= shown.length
            return {
                name: column.name,
                ...(shown.length && { metrics: shown }),
                ...(metrics && metrics.length > shown.length && { moreMetrics: true }),
                type: column.type,
                ...(column.defaultVisible === false && { defaultVisible: false }),
                ...(column.capabilities && { capabilities: column.capabilities }),
                valueType,
                ...(!api && { controlOperators: valueType && column.capabilities?.filter !== false
                    ? operators.filter((operator) => supportsWorkspaceControl(operator, valueType)) : [] }),
                nullable: column.nullable,
                description: column.capabilities?.read === false ? undefined
                    : describeRules(column.businessRules ?? [], column.description)?.slice(0, 350),
            }
        })
        const relations = dataset.relations.slice(relationCursor, relationCursor + 8)
        recordPage?.(sourceId, tableName, columns.map(({ name }) => name), relations)
        return {
            ok: true,
            data: {
                sourceId,
                name: dataset.name,
                businessRuleCount: dataset.columns.reduce((n, c) => n + (c.businessRules?.length ?? 0), dataset.businessRules?.length ?? 0),
                kind: api ? dataset.engine : dataset.kind,
                // Project capabilities explicitly. Binding revisions and raw input choices stay server-side.
                ...(api && { api: {
                    inputs: api.inputs.map(({ key, label, type, required, list }) => ({
                        key, label: label?.slice(0, 48), type, required: !!required, ...(list && { list }),
                    })),
                    pagination: api.pagination, total: api.total, automatic: api.automatic,
                    sort: api.sort.filter(key => columns.some(c => c.name === key)),
                } }),
                description: dataset.description?.slice(0, 350),
                columns,
                nextCursor: end < dataset.columns.length ? end : null,
                primaryKey: dataset.primaryKey,
                rowKeyField: dataset.rowKeyField,
                relations: relations.map(({ description, ...relation }) => ({
                    ...relation,
                    description: description?.slice(0, 200),
                })),
                relationsTruncated: relationCursor + 8 < dataset.relations.length,
                nextRelationCursor: relationCursor + 8 < dataset.relations.length ? relationCursor + 8 : null,
                warnings: dataset.warnings,
            },
        }
    },
} satisfies WorkspaceToolDefinition<"describe_dataset", typeof describeDatasetInputSchema, unknown>
