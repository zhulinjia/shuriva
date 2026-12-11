import { workspaceDraftOutputSchema, workspaceV1DocumentSchema, workspaceV2DocumentSchema } from "../../../src/shared/workspace-schema.js"
import type { z } from "zod"
import type { ModelOutputContract } from "./types.js"

export const submitWorkspaceDraft = {
    name: "submit_workspace_draft",
    tool: {
        description: "提交完整的工作台草稿，供服务端校验后预览。只接收草稿，不执行查询或保存工作台。",
        inputSchema: workspaceV1DocumentSchema,
    },
} satisfies ModelOutputContract<"submit_workspace_draft", z.output<typeof workspaceV1DocumentSchema>>

export const submitWorkspaceDraftWithInteractions = {
    ...submitWorkspaceDraft,
    tool: {
        ...submitWorkspaceDraft.tool,
        // Ask for all five document fields explicitly. This keeps the wire schema within
        // Anthropic's ten-optional-property budget. Local parsing still fills old defaults.
        inputSchema: workspaceDraftOutputSchema.meta({ required: Object.keys(workspaceV2DocumentSchema.shape) }),
    },
} satisfies ModelOutputContract<"submit_workspace_draft", z.output<typeof workspaceDraftOutputSchema>>
