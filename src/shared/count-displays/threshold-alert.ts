import { z } from "zod"
import { defineCountDisplay } from "./definition.js"

export const thresholdAlert = defineCountDisplay(
    "threshold-alert",
    "展示计数，超过指定阈值时提示需要处理。",
    z.strictObject({ threshold: z.int().nonnegative().describe("告警阈值，取非负安全整数。") }),
)
