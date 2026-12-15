import { z } from "zod"
import { componentTitle, identifier } from "./common.js"

export const placeholderSchema = z
    .object({ id: identifier, type: z.literal("placeholder"), title: componentTitle, description: z.string().min(1).max(400) })
    .strict()
    .describe("用户要求的功能暂未支持时，在原位置说明缺口，无数据绑定。")
