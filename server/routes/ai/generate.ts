import type { FastifyRequest, FastifyReply } from "fastify"
import { generationSchema } from "../../../shared/schemas/generation.js"
import type { WorkspaceGenerator } from "../../ai/service.js"
import { withRequestSignal } from "../../http/request-signal.js"
import { parseInput } from "../../http/validation.js"
import { ServiceError } from "../../errors.js"

export async function generateWorkspace(request: FastifyRequest, reply: FastifyReply, generator: Pick<WorkspaceGenerator, "generate">) {
    const input = parseInput(generationSchema, request.body, "Invalid generation request")
    const started = performance.now()
    let model: string | undefined
    try {
        const document = await withRequestSignal(reply, (signal) => generator.generate(input, {
            signal,
            onModel: (selected) => { model = selected },
            onToolEvent: (event) => request.log.info({ aiTool: event }, "AI workspace tool completed"),
            onDraftRejected: (diagnostics) => request.log.warn({ aiDraftIssues: diagnostics }, "AI workspace draft rejected"),
        }))
        request.log.info({ model, elapsedMs: Math.round(performance.now() - started), documentVersion: document.version }, "Workspace generated")
        return { document }
    } catch (error) {
        const code = error instanceof ServiceError ? error.reason ?? error.code : "unknown"
        request.log.warn({ model, elapsedMs: Math.round(performance.now() - started), code }, "Workspace generation failed")
        throw error
    }
}
