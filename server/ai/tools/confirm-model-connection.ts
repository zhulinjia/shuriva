import type { z } from "zod"
import { connectionReplySchema } from "../schemas/model-output.js"
import type { ModelOutputContract } from "./types.js"

export const confirmModelConnection = {
    name: "confirm_model_connection",
    tool: {
        description: "确认已收到模型连接测试。此操作只返回确认状态。",
        inputSchema: connectionReplySchema,
    },
} satisfies ModelOutputContract<"confirm_model_connection", z.infer<typeof connectionReplySchema>>
