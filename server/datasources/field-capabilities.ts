import type { DatasourceEngine } from "../../shared/schemas/datasource.js"
import type { WorkspaceControl } from "../../shared/schemas/workspace.js"
import { supportsWorkspaceControl, workspaceControlTypes } from "../../shared/workspace-controls.js"
import { normalizeFieldType, textOrNumericType } from "../../shared/field-types.js"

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

export function isDateTime(type: string) {
    return /^(?:date|datetime|timestamp(?: with(?:out)? time zone)?|timestamptz)(?:\(\d+\))?$/i.test(type.trim())
}

type Value = WorkspaceControl["valueType"]
type Operator = WorkspaceControl["operator"]
type ControlField = { kind: Value | "datetime" | "uuid" | "enum"; valueType: Value; operators: Operator[] }
const operators = Object.keys(workspaceControlTypes) as Operator[]

// Resolve only interactive comparisons. A UUID or enum is not a general
// text column and must not acquire text functions, aggregates or write access.
export function controlField(type: string, engine: DatasourceEngine): ControlField | undefined {
    const valueType = datasourceFieldType(type, engine)
    if (valueType) return { kind: valueType, valueType, operators: operators.filter(op => supportsWorkspaceControl(op, valueType)) }
    if (isDateTime(type)) return { kind: "datetime", valueType: "date", operators: ["eq", "range"] }
    const name = normalizeFieldType(type)
    if (engine === "postgresql" && name === "uuid") return { kind: "uuid", valueType: "text", operators: ["eq"] }
    if ((engine === "mysql" || engine === "postgresql") && name === "enum") {
        return { kind: "enum", valueType: "text", operators: ["eq"] }
    }
}
