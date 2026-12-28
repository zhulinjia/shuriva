import { traceEventSchema } from "../../shared/schemas/assistant-trace.js"
import type { AssistantActivity } from "../../shared/schemas/assistant-activity.js"
import type { TraceWriter } from "./turn-trace.js"

// Project only controlled names, status codes and timings. A requested call
// and a completed invocation are different events, even with the same name.
export function turnActivity(record?: TraceWriter) {
    const items: AssistantActivity[] = []
    const push = (entry: AssistantActivity) => {
        if (items.length === 96) items.splice(48, 2, { kind: "system", tool: "omitted", code: "omitted" })
        items.push(entry)
    }
    const write: TraceWriter = value => {
        record?.(value)
        const event = traceEventSchema.safeParse(value).data
        if (event?.kind === "tool") push({ kind: event.system ? "system" : "tool", tool: event.tool, code: event.code, elapsedMs: event.elapsedMs })
        if (event?.kind === "model") push({ kind: "model", tool: event.tool ?? event.purpose, code: event.action, elapsedMs: event.elapsedMs })
        if (event?.kind === "decision") {
            const { tool, detail, reason } = event
            if (event.cached && tool && detail) {
                push({ kind: "reuse", tool, code: detail })
            } else if (["repair", "retry", "correction"].includes(reason)) {
                push({ kind: "system", tool: reason, code: reason })
            }
        }
    }
    const describe = (ok: boolean) => push({ kind: "system", tool: "describe_dataset", code: ok ? "ok" : "unavailable" })
    return { items, write, describe }
}
