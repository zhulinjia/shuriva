import { z } from "zod"
import { chartSeriesSchema } from "../../../shared/schemas/workspace-blocks/chart.js"

// A saved chart can own a separate legend name. Model proposals use one
// field-to-name map, leaving independent saved names to the editor.
const series = chartSeriesSchema.omit({ label: true })
const patch = series.extend({ mark: series.shape.mark.nullable() })
export const modelChartSeries = z.array(series).min(1).max(7).optional()
    .describe("额外指标和各自的图形、纵轴。显示名统一写在组件的 fieldLabels。")
export const modelChartSeriesPatch = z.array(patch).max(7).nullish()
    .describe("额外指标最终列表，显示名用 fieldLabels。继承未改选项，mark 为 null 恢复默认图形，空数组或 null 清除列表。")
