import type { FastifyReply } from "fastify"

export async function withRequestSignal<T>(reply: FastifyReply, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController()
    const onClose = () => {
        if (!reply.raw.writableEnded) controller.abort()
    }
    reply.raw.once("close", onClose)
    if (reply.raw.destroyed) onClose()
    try {
        return await work(controller.signal)
    } finally {
        reply.raw.off("close", onClose)
    }
}
