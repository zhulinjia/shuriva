import { periodSchema } from "../time-range.js"
import { valueFormatSchema } from "./value-format.js"
import { statisticLabels } from "./statistic-labels.js"
import { z } from "zod"
import { componentTitle, identifier } from "./common.js"

export const metricSchema = z
    .object({ id: identifier, type: z.literal("metric"), title: componentTitle, queryId: identifier, field: identifier, fieldLabels: statisticLabels.optional(),
        period: periodSchema.optional(), valueFormat: valueFormatSchema.optional() })
    .strict()
    .describe("展示查询首行的指定字段值。")
