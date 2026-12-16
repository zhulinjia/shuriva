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

export function normalizeFieldType(type: string) {
    return type.toLowerCase().trim().replace(/\s*\(\s*\d+(?:\s*,\s*\d+)?\s*\)$/, "")
}

// Row predicates accept only exact text or integer equality on both sides of the API.
export function rowScopeType(type: string) {
    const name = normalizeFieldType(type)
    if (TEXT_TYPES.has(name)) return "text"
    if (INTEGER_TYPES.has(name)) return "integer"
}
