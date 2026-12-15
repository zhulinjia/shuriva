import { z } from "zod"
import { filterSchema, querySchema, interactiveDocument, tableColumnsSchema, WORKSPACE_QUERY_FILTER_LIMIT } from "../../../../shared/schemas/workspace.js"

const title = interactiveDocument.shape.title
const id = querySchema.shape.id
const operation = z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("workspace.rename"), title }),
    z.strictObject({ type: z.literal("component.rename"), componentId: id, title }),
    z.strictObject({
        type: z.literal("table.columns"), componentId: id, columns: tableColumnsSchema,
        appendFields: querySchema.shape.fields.optional().describe("仅普通单表明细。只填本轮已核实且需要追加的新输出字段，每项也要列在 columns 中。"),
    }),
    z.strictObject({ type: z.literal("query.addFilter"), queryId: id, filter: filterSchema }),
])

export const workspaceOperationsSchema = z.strictObject({
    operations: z.array(operation).min(1).max(WORKSPACE_QUERY_FILTER_LIMIT),
})
export type WorkspaceOperation = z.infer<typeof operation>
