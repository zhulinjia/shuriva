import { z } from "zod"
import { componentTitle, identifier } from "./common.js"

export const chartSchema = z.strictObject({
    id: identifier, type: z.literal("chart"), title: componentTitle, queryId: identifier,
    chartType: z.enum(["line", "bar"]), xField: identifier, yField: identifier,
}).describe("展示查询返回的有序数据点，xField 为横轴，yField 为数值列。")
