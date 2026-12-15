import { z } from "zod"
import { componentTitle, identifier } from "./common.js"

export const metricSchema = z
    .object({ id: identifier, type: z.literal("metric"), title: componentTitle, queryId: identifier, field: identifier })
    .strict()
    .describe("展示查询首行的指定字段值。")
