import { kpiSchema, sectionsSchema } from "./statistics.js"
import { layoutShape } from "./layout.js"
import { z } from "zod"
import type { CountDisplayConfig } from "../../count-displays/definition.js"
import { chartSchema } from "./chart.js"
import { makeCountBlockSchema } from "./count.js"
import { detailSchema, interactiveDetail } from "./detail.js"
import { metricSchema } from "./metric.js"
import { placeholderSchema } from "./placeholder.js"
import { interactiveTable, proposalTable, tableSchema } from "./table.js"

export { countSchema } from "./count.js"
export {
    interactiveTable,
    proposalTable,
    rowsReferenceSchema,
    tableColumnsSchema,
    type WorkspaceControl,
    type WorkspaceTableColumn,
} from "./table.js"

// The first document version predates interactive controls, charts and counts.
export const workspaceComponentSchema = z.discriminatedUnion("type", [tableSchema, metricSchema, detailSchema, placeholderSchema])

export function makeWorkspaceBlockSchema<T extends typeof interactiveTable | typeof proposalTable, S extends z.ZodRawShape>(
    display: z.ZodType<CountDisplayConfig>,
    table: T,
    extra: S,
) {
    return z.discriminatedUnion("type", [
        table,
        metricSchema.extend({ ...layoutShape, kpi: kpiSchema.optional() }).extend(extra).describe(metricSchema.description!),
        interactiveDetail.extend({ ...layoutShape, sections: sectionsSchema.optional() }).extend(extra).describe(interactiveDetail.description!),
        placeholderSchema.extend({ layout: layoutShape.layout }).describe(placeholderSchema.description!),
        makeCountBlockSchema(display).extend({ ...layoutShape, kpi: kpiSchema.optional() }),
        chartSchema.extend(layoutShape).extend(extra).describe(chartSchema.description!),
    ])
}
