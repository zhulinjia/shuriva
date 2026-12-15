import type { FastifyReply, FastifyRequest } from "fastify"
import { transformCancelRequestSchema, transformCancelResponseSchema, transformProposalSchema,
    transformRepairRequestSchema } from "../../../shared/schemas/transform-access.js"
import type { Application } from "../../application.js"
import { withRequestSignal } from "../../http/request-signal.js"
import { parseInput } from "../../http/validation.js"
import { transformActor } from "../workspaces/transform-actor.js"

type Services = Pick<Application, "transformTickets" | "sessions">

export async function repairTransform(request: FastifyRequest, reply: FastifyReply, services: Services) {
    const input = parseInput(transformRepairRequestSchema, request.body, "脚本修复请求无效。")
    const actor = transformActor(request, services.sessions)
    const result = await withRequestSignal(reply, (signal) => services.transformTickets.repair(input, actor, signal))
    actor.assertCurrent()
    return transformProposalSchema.parse(result)
}

export function cancelTransform(request: FastifyRequest, services: Services) {
    const { ref } = parseInput(transformCancelRequestSchema, request.body, "脚本提案引用无效。")
    return transformCancelResponseSchema.parse(services.transformTickets.cancel(ref, transformActor(request, services.sessions)))
}
