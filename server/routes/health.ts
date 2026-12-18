import type { FastifyReply } from "fastify"

// Public orchestrator endpoints disclose no configuration or dependency details.
export function health(reply: FastifyReply, isReady?: () => boolean) {
    reply.header("Cache-Control", "no-store")
    try {
        if (!isReady || isReady()) return { status: "ok" }
    } catch {
        // An unavailable local store does not mean the process itself is dead.
    }
    return reply.code(503).send({ status: "unavailable" })
}
