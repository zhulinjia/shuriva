import { z } from "zod"
import { agentLogEntrySchema } from "../../../shared/schemas/agent-log.js"
import { assistantTraceSchema } from "../../../shared/schemas/assistant-trace.js"
import { uuidSchema } from "../../../shared/schemas/identifiers.js"

const protectedEntrySchema = z.strictObject({
    purpose: z.literal("agent-execution-entry"),
    traceId: uuidSchema,
    entry: agentLogEntrySchema,
})
export const storedAgentEntrySchema = protectedEntrySchema.refine(({ entry: { event } }) =>
    event.kind !== "detail" || event.category !== "archive")

function object(input: unknown): input is Record<string, unknown> {
    return input !== null && typeof input === "object" && !Array.isArray(input)
}

// Immutable logs can outlive a tool. Archive its protected details only after
// decryption; never copy arbitrary payloads into the ordinary trace or model.
function retired(event: Record<string, unknown>) {
    if (event.kind === "decision") return event.tool === "review_delivery" || event.reason === "review"
    if (event.kind !== "model") return false
    return event.tool === "review_delivery" || !!event.review || object(event.wire) &&
        Array.isArray(event.wire.tools) && event.wire.tools.includes("review_delivery")
}

function publicEvent(event: Record<string, unknown>) {
    if (event.kind === "model") {
        const { completed: _completed, ...rest } = event
        if (!object(rest.wire)) return rest
        const { deliveryBytes: _size, ...sizes } = rest.wire
        return { ...rest, wire: sizes }
    }
    if (event.kind === "context") {
        const { completed: _completed, ...rest } = event
        return rest
    }
    if (event.kind === "decision") {
        const { targetIndex: _index, targetProperty: _prop, requirements: _req, completed: _done, pending: _pending, ...rest } = event
        return rest
    }
    return event
}

export function readStoredEntry(input: unknown) {
    if (!object(input) || !object(input.entry) || !object(input.entry.event)) return storedAgentEntrySchema.parse(input)
    const event = input.entry.event
    if (retired(event) || event.kind === "detail" && event.category === "acceptance") {
        return protectedEntrySchema.parse({
            ...input, entry: { ...input.entry, event: { kind: "detail", category: "archive", data: event } },
        })
    }
    return storedAgentEntrySchema.parse({ ...input, entry: { ...input.entry, event: publicEvent(event) } })
}

export function readStoredTrace(input: unknown) {
    if (!object(input) || !Array.isArray(input.events)) return assistantTraceSchema.parse(input)
    const { reviewUsage: _usage, ...summary } = input
    const events = input.events.flatMap(item => {
        if (!object(item) || !object(item.event)) return [item]
        if (retired(item.event)) return []
        return [{ ...item, event: publicEvent(item.event) }]
    })
    return assistantTraceSchema.parse({ ...summary, events,
        incomplete: input.incomplete === false ? events.length < input.events.length : input.incomplete })
}
