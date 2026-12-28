import type { FieldAnalysis } from "../../shared/schemas/datasource-metadata.js"
import type { SourceDictionary } from "../../shared/schemas/source-dictionary.js"

// Only declared choices are knowable from metadata. No enumeration of live records here.
export function dictionaryReuse({ entries, removed, disabled }: SourceDictionary, options?: readonly string[]) {
    if (disabled || !entries.length) return
    if (options?.some(v => !entries.some(e => e.value === v) && !removed.includes(v))) return "incomplete"
    const colors = new Set(entries.flatMap(e => e.color ?? []))
    return colors.size >= 2 && colors.size === entries.length ? "distinct_colors" : "labels"
}

export type DictionaryClassification = Pick<FieldAnalysis, "sensitivity" | "dictionary">

// A new workspace may supply the missing structure assessment. It cannot
// contradict a stored decision or change the field's value permission.
export function dictionaryEligibility(analysis?: DictionaryClassification) {
    if (!analysis) return "classify"
    if (analysis.sensitivity !== "normal" || analysis.dictionary === false) return "excluded"
    return analysis.dictionary ? "recommended" : "classify"
}

// Only the server attaches a physical binding and revision. Neither is part
// of the model tool input or the public dictionary management endpoint.
export type DictionaryAssessment = {
    binding: string
    metadataRevision: number
    classification: DictionaryClassification
}
