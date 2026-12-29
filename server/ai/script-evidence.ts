import type { ScriptFieldValues, ScriptInspectionMode } from "../datasources/inspect-field.js"

type Probe = Extract<ScriptFieldValues, { status: "success" }>
type Scalar = Probe["values"][number]

export function scriptMode(mode: unknown): mode is ScriptInspectionMode {
    return mode === "sample" || mode === "profile" || mode === "statistics"
}

function shape(value: Scalar) {
    if (typeof value === "boolean") return { type: "boolean" }
    if (typeof value === "number") return {
        type: "number", negative: value < 0, integer: Number.isInteger(value),
        magnitude: value === 0 ? undefined : Math.floor(Math.log10(Math.abs(value))),
    }
    // Describe runs using categories, not a masked string that might still
    // reproduce an entire value made of symbols or a short identifier.
    const runs: { kind: string; length: number }[] = []
    for (const ch of value) {
        const kind = /\p{N}/u.test(ch) ? "digit" : /\p{L}/u.test(ch) ? "letter" : /\s/u.test(ch) ? "space" :
            /^[.,:;_/+|-]$/.test(ch) ? "separator " + ch : "other"
        const last = runs.at(-1)
        if (last?.kind === kind) last.length++
        else runs.push({ kind, length: 1 })
    }
    return { type: "string", length: value.length, ...(runs.length < 64 && { runs }) }
}

export function structuralEvidence({ profile }: Probe, representatives?: Scalar[]) {
    const { minimum, maximum, ...facts } = profile
    return { ...facts, complete: false,
        ...(minimum !== undefined && maximum !== undefined && { bounds: [shape(minimum), shape(maximum)] }),
        ...(representatives && { shapes: representatives.map(shape) }) }
}

export type SelectShapes = (values: Scalar[], charge: (count: number) => void) => Promise<Scalar[] | undefined>
