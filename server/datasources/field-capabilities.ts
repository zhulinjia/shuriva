import type { DatasourceEngine } from "../../shared/schemas/datasource.js"

import { normalizeFieldType, rowScopeType } from "../../shared/row-scope.js"

const NUMBER_TYPES = new Set(["numeric", "decimal", "dec", "real", "double", "double precision", "float", "float4", "float8"])

export function datasourceFieldType(
    type: string,
    engine: DatasourceEngine,
): "text" | "integer" | "number" | "date" | "boolean" | undefined {
    const comparable = rowScopeType(type)
    if (comparable) return comparable
    const name = normalizeFieldType(type)
    if (NUMBER_TYPES.has(name)) return "number"
    if (name === "date") return "date"
    if (name === "boolean" || (name === "bool" && engine !== "mysql")) return "boolean"
}

export function supportsExactIntegerText(engine: DatasourceEngine): boolean {
    return engine !== "mysql"
}
