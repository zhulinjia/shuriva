import type { DatasourceEngine } from "../../shared/schemas/datasource.js"

import { normalizeFieldType, textOrNumericType } from "../../shared/row-scope.js"

export function datasourceFieldType(
    type: string,
    engine: DatasourceEngine,
): "text" | "integer" | "number" | "date" | "boolean" | undefined {
    const comparable = textOrNumericType(type)
    if (comparable) return comparable
    const name = normalizeFieldType(type)
    if (name === "date") return "date"
    if (name === "boolean" || (name === "bool" && engine !== "mysql")) return "boolean"
}

export function supportsExactIntegerText(engine: DatasourceEngine): boolean {
    return engine !== "mysql"
}
