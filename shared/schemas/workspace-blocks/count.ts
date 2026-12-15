import { z } from "zod"
import { componentTitle, identifier } from "./common.js"
import type { CountDisplayConfig } from "../../count-displays/definition.js"
import { fixedFiltersSchema } from "../workspace-query.js"

export const countSchema = z.strictObject({
    id: identifier,
    type: z.literal("count"),
    title: componentTitle,
    queryId: identifier,
    filters: fixedFiltersSchema.optional().describe("仅此计数卡使用的固定条件，与查询固定条件及共享控件同时生效。"),
    filtersFrom: z.strictObject({
        tableId: identifier,
        controlIds: z.array(identifier).min(1).max(8),
    }).optional().describe("引用同一查询的表格 ID 和要共同应用的筛选控件 ID。"),
})

export function makeCountBlockSchema(display: z.ZodType<CountDisplayConfig>) {
    return countSchema.extend({ display: display.optional() })
        .describe("统计匹配全部条件的记录数，独立于表格分页。省略 display 使用普通计数卡。")
}
