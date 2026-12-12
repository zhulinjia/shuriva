import { generationResponseSchema, type GenerateWorkspaceRequest } from "@shared/schemas/generation"
import { api } from "./http"

const draftResponse = { schema: generationResponseSchema, message: "模型返回的工作台草稿无效。" }

export const generateWorkspace = (input: GenerateWorkspaceRequest, signal: AbortSignal) =>
    api("/ai/generate", { method: "POST", body: input, signal, response: draftResponse })
