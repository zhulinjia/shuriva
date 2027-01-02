import type { WorkspaceQuery } from "../../shared/schemas/workspace.js"

export type MeasurementProjection = {
    simple: boolean
    grouped: boolean
    unprojectedGrouping: boolean
    annotations?: WorkspaceQuery["annotations"]
    directSource: boolean
    filtered: boolean
    limited: boolean
}

export type QueryGrain = {
    resultGrain: "rows" | "grouped" | "aggregate" | "distinct" | "unknown"
    unprojectedGrouping?: true
    distinct?: true
    indirectSource?: true
    filtered?: true
    limited?: true
}

// Only disclose properties of the compiled outer SELECT, never the grouping
// expressions, their operands or parameters. Measures alone do not prove an
// ungrouped aggregate when the compiler projection is unavailable.
export function queryGrain(projection?: MeasurementProjection, known?: WorkspaceQuery["annotations"]): QueryGrain {
    // Persisted positive evidence can establish grouping or DISTINCT without
    // a live scope. It cannot establish the absence of a hidden GROUP BY.
    if (!projection) {
        if (known?.dimensions?.length) return { resultGrain: "grouped", ...(known.unique && { distinct: true }) }
        return { resultGrain: known?.unique ? "distinct" : "unknown" }
    }
    const { grouped, unprojectedGrouping, annotations, simple, directSource, filtered, limited } = projection
    const resultGrain = grouped || unprojectedGrouping || annotations?.dimensions?.length ? "grouped"
        : annotations?.measures?.length ? "aggregate"
        : annotations?.unique ? "distinct" : simple ? "rows" : "unknown"
    return {
        resultGrain,
        ...(unprojectedGrouping && { unprojectedGrouping: true }),
        ...(annotations?.unique && resultGrain !== "distinct" && { distinct: true }),
        ...(!directSource && { indirectSource: true }),
        ...(filtered && { filtered: true }),
        ...(limited && { limited: true }),
    }
}
