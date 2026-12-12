import { z } from "zod"
import { uuidSchema } from "../../../shared/schemas/identifiers.js"

export const listDatasetsInputSchema = z
    .object({
        sourceId: uuidSchema.optional().describe("可选。仅列出该已选来源的表和视图。"),
        search: z.string().trim().max(120).optional().describe("可选。按数据集名称或业务说明搜索。"),
        cursor: z.number().int().min(0).max(5_000).optional().describe("可选。使用工具上次返回的 nextCursor。"),
    })
    .strict()

export const describeDatasetInputSchema = z
    .object({
        sourceId: uuidSchema.describe("目标数据集所属的已选来源 ID。"),
        tableName: z.string().min(1).max(255).describe("目标表或视图的准确名称。"),
        relationCursor: z.number().int().min(0).optional().describe("按 nextRelationCursor 分页读取关系。"),
        cursor: z.number().int().min(0).max(10_000).optional().describe("可选。使用工具上次返回的 nextCursor 读取后续字段。"),
    })
    .strict()

export const listCapabilitiesInputSchema = z
    .object({
        category: z.enum(["query", "component", "interaction"]).optional().describe("可选。只查看查询、组件或交互的一类能力。"),
    })
    .strict()

export const validateDraftInputSchema = z
    .object({ document: z.object({}).passthrough().describe("需要预检的完整候选工作台文档。") })
    .strict()

export const validateCountEditInputSchema = z.strictObject({ changes: z.looseObject({}) })
