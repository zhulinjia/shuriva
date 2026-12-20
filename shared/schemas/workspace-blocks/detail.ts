import { periodSchema } from "../time-range.js"
import { z } from "zod"
import { componentTitle, identifier } from "./common.js"

export const detailSchema = z
    .object({ id: identifier, type: z.literal("detail"), title: componentTitle, queryId: identifier, period: periodSchema.optional() })
    .strict()
    .describe("展示绑定查询的首行记录。")

export const interactiveDetail = detailSchema
    .extend({
        rowFrom: z
            .strictObject({ componentId: identifier, keyField: identifier })
            .describe("从同源同表的表格打开详情。表格查询必须返回已确认的单列主键。")
            .optional(),
    })
    .describe("有表格行绑定时展示所选记录，否则展示绑定查询的首行。")
