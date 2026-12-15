import { identifier } from "@shared/schemas/table-query"
import { transformLimits as limits, type TransformSpec } from "@shared/schemas/browser-transform"

export type InputValue = string | number | boolean | null
export type SandboxJob = Pick<TransformSpec, "scope" | "output"> & {
    source: string
    checkOnly: boolean
    inputs: Record<string, InputValue>[]
}

export type EntryError = "entry_missing" | "entry_ambiguous" | "entry_async"
type Failure = EntryError | "syntax_invalid" | "contract_invalid" | "runtime_error" | "limit" | "unavailable" | "cancelled"
export type SandboxReply = { ok: true; values: (string | number | null)[] } | { ok: false; code: Failure }

export const failure = (code: Failure): SandboxReply => ({ ok: false, code })

const encoder = new TextEncoder()
export function measure(value: unknown, max: number) {
    if (value === null) return 4
    if (typeof value === "number" && Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value))) return 24
    if (typeof value === "string" && value.length <= max && !/\p{Cs}/u.test(value)) {
        const bytes = encoder.encode(value).length
        if (bytes <= max) return bytes
    }
    return Infinity
}

// Validate names once per batch. Every row must have exactly this set of own keys.
function inputFields(inputs: SandboxJob["inputs"]) {
    const fields = Object.keys(inputs[0] ?? {})
    if (!fields.length || fields.length > limits.inputs ||
        fields.some((key) => !identifier.safeParse(key).success || /\p{Cs}/u.test(key))) return
    for (const row of inputs) {
        if (!row || typeof row !== "object" || Array.isArray(row) || Object.keys(row).length !== fields.length
            || fields.some((key) => !Object.hasOwn(row, key))) return
    }
    return fields
}

export function inputSize(inputs: SandboxJob["inputs"]) {
    if (inputs.length > limits.rows) return Infinity
    if (!inputs.length) return 2
    const fields = inputFields(inputs)
    if (!fields) return Infinity
    let size = 2
    for (const [index, row] of inputs.entries()) {
        // Bound strings before encoding. Only flat, finite scalar values may cross the bridge.
        let chars = 0
        for (const key of fields) {
            const value = row[key]
            if (typeof value === "string") {
                chars += value.length
                if (size + chars > limits.inputBytes || /\p{Cs}/u.test(value)) return Infinity
            } else if (typeof value !== "boolean" && !Number.isFinite(measure(value, limits.inputBytes))) return Infinity
        }
        // Account for repeated field names and JSON escapes in the actual QuickJS payload.
        size += (index ? 1 : 0) + encoder.encode(JSON.stringify(row)).length
        if (size > limits.inputBytes) return Infinity
    }
    return size
}

export function validJob(job: SandboxJob): boolean {
    if (!job || typeof job !== "object" || Object.keys(job).length !== 5 ||
        !["source", "scope", "output", "inputs", "checkOnly"].every((key) => Object.hasOwn(job, key))) return false
    if ((job.scope !== "value" && job.scope !== "row" && job.scope !== "page")
        || (job.output !== "number" && job.output !== "text") || typeof job.source !== "string"
        || !Array.isArray(job.inputs) || job.inputs.length > limits.rows || job.checkOnly !== (job.inputs.length === 0)
        || Object.keys(job.inputs).length !== job.inputs.length) return false
    if (job.checkOnly) return true
    const fields = inputFields(job.inputs)
    return !!fields && (job.scope !== "value" || fields.length === 1)
}

export function validReply(reply: unknown, job: SandboxJob, budget: number = limits.outputBytes): SandboxReply {
    if (!reply || typeof reply !== "object" || !("ok" in reply) || Object.keys(reply).length !== 2) return failure("contract_invalid")
    if (reply.ok === false && "code" in reply) {
        const { code } = reply
        if (job.checkOnly && (code === "entry_missing" || code === "entry_ambiguous" || code === "entry_async")) {
            return failure(code)
        }
        if (code === "syntax_invalid" || code === "contract_invalid" || code === "runtime_error" || code === "limit" || code === "unavailable") {
            return failure(code)
        }
    }
    if (reply.ok !== true || !("values" in reply) || !Array.isArray(reply.values)
        || reply.values.length !== (job.checkOnly ? 0 : job.inputs.length)) return failure("contract_invalid")
    let bytes = 0
    for (const item of reply.values) {
        if (item !== null && typeof item !== (job.output === "text" ? "string" : "number")) return failure("contract_invalid")
        bytes += 4 + measure(item, limits.textBytes)
        if (bytes > budget) return failure("limit")
    }
    return { ok: true, values: reply.values }
}
