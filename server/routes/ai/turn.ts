import type { FastifyRequest, FastifyReply } from "fastify"
import { bindingReasonSchema } from "../../../shared/schemas/assistant-trace.js"
import { assistantResponseSchema, assistantTurnSchema, taskBlocker, type AssistantResponse } from "../../../shared/schemas/assistant-turn.js"
import { TRANSFORM_HEADER, TRANSFORM_PROTOCOL } from "../../../shared/schemas/browser-transform.js"
import type { Application } from "../../application.js"
import { ServiceError } from "../../errors.js"
import { startAssistantRequest } from "../../http/assistant-request.js"
import { draftLogKey } from "../../http/workspace-log.js"
import { withRequestSignal } from "../../http/request-signal.js"
import { parseInput } from "../../http/validation.js"

type Services = Pick<Application, "assistant" | "sessions" | "diagnostics">

export async function submitTurn(request: FastifyRequest, reply: FastifyReply, services: Services) {
    const { trace, session, authenticated } = startAssistantRequest(request, services.sessions)
    const input = parseInput(assistantTurnSchema, request.body, "请求内容无效，请刷新页面后重试。")
    trace.requestId = input.requestId
    const { traceId } = trace
    const run = services.diagnostics.start(session, input.requestId, traceId)
    const timeline = services.diagnostics.track(input, traceId, input.editor?.kind === "saved" ? undefined : draftLogKey(request))
    const started = performance.now()
    let proposal: AssistantResponse["proposal"]
    let dialogueRef: string | undefined
    let activity: AssistantResponse["activity"]
    let transcript: AssistantResponse["transcript"]
    let feedback: AssistantResponse["feedback"]
    try {
        const blocks = await withRequestSignal(reply, (signal) => services.assistant.turn(input, {
            journal: timeline.journal,
            record(event) {
                timeline.record(event)
                if (event.kind === "decision" && (event.reason === "correction" || event.reason === "split")) {
                    run.adjustingFilters(event.reason === "correction" && bindingReasonSchema.safeParse(event.issue).success)
                }
            },
            session, signal, transformProtocol: request.headers[TRANSFORM_HEADER] === TRANSFORM_PROTOCOL,
            onProposal(value) { proposal = value },
            onDialogue(ref) { dialogueRef = ref },
            onActivity(value) { activity = value },
            onTranscript(value) { transcript = value },
            onFeedback(value) { feedback = value },
            assertCurrent() {
                if (!authenticated()) throw new ServiceError("unauthorized", "登录已失效，请重新登录。")
            },
            onStage(stage) { trace.stage = stage; run.stage(stage); timeline.record({ kind: "stage", stage }) },
            onToolEvent(event) {
                run.tool(event)
                request.log.info({ traceId, ...event }, "Assistant tool completed")
            },
            onDraftRejected(issues, rule, detail) {
                trace.rejected = issues[0]?.path
                const binding = bindingReasonSchema.safeParse(detail?.code).data
                if (issues[0]) timeline.record({ kind: "rejection", code: issues[0].code, issues: issues.length, path: issues[0].path, rule,
                    ...(binding && { binding, filterableCount: detail?.constraint?.filterableCount,
                        queryResolved: binding.startsWith("control_") ? binding !== "control_query" : undefined }) })
                request.log.warn({ traceId, issues, rule }, "Assistant candidate rejected")
            },
            onUsage(usage) {
                trace.attempted = usage.repair === "attempted"
                timeline.usage(usage)
                const { requests: reservedRequests, bytes: reservedBytes, ...decisions } = usage
                request.log.info({ traceId, provider: input.aiModel.provider, reservedRequests, reservedBytes, ...decisions, stage: trace.stage,
                    elapsedMs: Math.round(performance.now() - started) }, "Assistant turn ended")
            },
        }))
        const response = assistantResponseSchema.parse({ requestId: input.requestId, traceId, blocks, dialogueRef, feedback, activity, transcript, ...(proposal && { proposal }) })
        reply.header("Cache-Control", "no-store")
        request.log.info({ traceId, kinds: response.blocks.map(({ kind }) => kind) }, "Assistant results delivered")
        run.finish(timeline.complete(response), taskBlocker(response.blocks))
        return response
    } catch (error) {
        if (authenticated()) {
            trace.activity = activity
            trace.dialogueRef = dialogueRef
        }
        const state = error instanceof ServiceError && error.reason === "ai_cancelled" ? "cancelled" : "failed"
        run.finish(state)
        timeline.fail(state, error)
        throw error
    }
}
