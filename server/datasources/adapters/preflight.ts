import { ServiceError } from "../../errors.js"

// Do not forward server text, identifiers, SQL, parameter values or paths.
const diagnostics: Record<string, string> = {
    "42601": "目标方言的 SQL 语法不正确，请核对函数、括号和子句顺序。",
    "42703": "字段或别名在当前作用域内不可用，请检查 SELECT、JOIN 和分组引用。",
    "42702": "字段引用不唯一，请使用明确的表别名。",
    "42803": "非聚合输出必须出现在 GROUP BY 中，聚合后的条件请使用 HAVING。",
    "42804": "表达式类型不一致，请核对比较、分支和返回类型。",
    "42883": "目标数据库找不到匹配的函数或运算符，请核对参数类型，必要时显式转换。",
    "42P18": "数据库无法确定占位符类型，请使用明确的类型转换。",
    "42P01": "表或关联别名在当前作用域内不可用，请核对来源和 FROM。",
    "42P10": "排序、去重或分组引用不符合目标数据库要求，请核对输出列。",
    "22007": "日期或时间格式无效，请按目标列类型指定日期或区间。",
}
const equivalents: Record<string, string> = {
    ER_PARSE_ERROR: "42601", ER_BAD_FIELD_ERROR: "42703", ER_NON_UNIQ_ERROR: "42702",
    ER_WRONG_FIELD_WITH_GROUP: "42803", ER_MIX_OF_GROUP_FUNC_AND_FIELDS: "42803",
    ER_INVALID_GROUP_FUNC_USE: "42803", ER_WRONG_PARAMCOUNT_TO_NATIVE_FCT: "42883",
    ER_NO_SUCH_TABLE: "42P01", ER_SP_DOES_NOT_EXIST: "42883",
}

export function preflightError(error: unknown) {
    if (error instanceof ServiceError) return error
    const code = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : ""
    if (code === "42501" || code === "ER_TABLEACCESS_DENIED_ERROR" || code === "ER_COLUMNACCESS_DENIED_ERROR") {
        return new ServiceError("forbidden", "当前数据库连接未获准读取该数据。")
    }
    if (code === "57014" || code === "ER_QUERY_TIMEOUT") {
        return new ServiceError("unavailable", "数据库预检超时或已取消。", "query_interrupted")
    }
    if (code === "SQLITE_ERROR" && error instanceof Error) {
        const reason = /no such column/i.test(error.message) ? "42703" : /ambiguous column/i.test(error.message) ? "42702"
            : /no such table/i.test(error.message) ? "42P01" : /function/i.test(error.message) ? "42883"
            : /aggregate|GROUP BY|HAVING/i.test(error.message) ? "42803" : "42601"
        return new ServiceError("invalid_input", diagnostics[reason]!, "sql_invalid")
    }
    const diagnostic = diagnostics[equivalents[code] ?? code]
    if (typeof diagnostic === "string") return new ServiceError("invalid_input", diagnostic, "sql_invalid")
    if (/^(42|22|0A)/.test(code)) return new ServiceError("invalid_input", "请核对当前方言支持的表达式和参数类型。", "sql_invalid")
    return new ServiceError("unavailable", "无法完成数据库预检，请检查数据源连接。")
}
