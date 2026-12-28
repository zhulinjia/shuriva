import { z } from "zod"
import { fieldAnalysisSchema } from "../../../shared/schemas/datasource-metadata.js"
import type { DescriptionTarget } from "../../datasources/ai-metadata.js"
import type { Feedback } from "../validation-feedback.js"
import type { WorkspaceModelOptions } from "../workspace-model.js"

export const DESCRIPTION_BATCH_SIZE = 40
export const DESCRIPTION_TEXT_LIMIT = 160
export const generatedDescriptionsSchema = z.strictObject({
    descriptions: z.array(z.strictObject({
        index: z.number().int().min(1).max(DESCRIPTION_BATCH_SIZE),
        text: z.string().min(1).max(DESCRIPTION_TEXT_LIMIT)
            .refine(text => text.trim().length > 0 && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(text), {
                params: { publicReason: "说明须为非空单行文本，不能包含换行或控制字符。" },
            }).describe("非空单行说明，不含控制字符。"),
        analysis: fieldAnalysisSchema.required({ dictionary: true }).optional().describe("字段必须填写分析，表说明省略此项。"),
    })).min(1).max(DESCRIPTION_BATCH_SIZE),
})

export type GeneratedDescription = z.infer<typeof generatedDescriptionsSchema>["descriptions"][number]
export type { DescriptionTarget }
export type DescriptionGenerator = (
    targets: DescriptionTarget[], signal: AbortSignal, beforeSend: (bytes: number) => void,
    validation?: Feedback[], usage?: Pick<WorkspaceModelOptions, "onTokens" | "maxOutputTokens">,
) => Promise<unknown>
