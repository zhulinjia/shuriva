import type { DatasourceEngine } from "../../shared/schemas/datasource.js"

const TEXT_TYPES = new Set([
    "char",
    "character",
    "character varying",
    "varchar",
    "nchar",
    "nvarchar",
    "native character",
    "text",
    "clob",
    "tinytext",
    "mediumtext",
    "longtext",
])
const INTEGER_TYPES = new Set(["tinyint", "smallint", "mediumint", "int", "integer", "bigint", "int2", "int4", "int8", "unsigned big int"])
const NUMBER_TYPES = new Set(["numeric", "decimal", "dec", "real", "double", "double precision", "float", "float4", "float8"])

export function datasourceFieldType(
    type: string,
    engine: DatasourceEngine,
): "text" | "integer" | "number" | "date" | "boolean" | undefined {
    const name = type
        .toLowerCase()
        .trim()
        .replace(/\s*\(\s*\d+(?:\s*,\s*\d+)?\s*\)$/, "")
    if (TEXT_TYPES.has(name)) return "text"
    if (INTEGER_TYPES.has(name)) return "integer"
    if (NUMBER_TYPES.has(name)) return "number"
    if (name === "date") return "date"
    if (name === "boolean" || (name === "bool" && engine !== "mysql")) return "boolean"
}

export function supportsExactIntegerText(engine: DatasourceEngine): boolean {
    return engine !== "mysql"
}
