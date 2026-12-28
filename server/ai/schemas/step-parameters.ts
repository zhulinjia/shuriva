import { z } from "zod"
import { isReadStatement } from "../../datasources/sql/syntax.js"
import type { ToolStep } from "../tools/types.js"
import { canCreateSqlList, sqlDestinationHelp } from "../tool-policy.js"
import { datasetParameters, proposeSqlSchema, queryDatasetInputSchema, validateSqlSchema } from "./workspace-tool-input.js"

export function apiContract({ defaults, target, append }: ToolStep) {
    const inputSchema = target !== "new" && !append
        ? queryDatasetInputSchema.extend({ independent: queryDatasetInputSchema.shape.independent.unwrap()
            .describe("当前没有追加计划。独立查询需填 true，追加到原页面请先声明 add 计划。") })
        : queryDatasetInputSchema
    return { inputSchema, outline: datasetParameters(inputSchema, defaults) }
}

// The server can only propose a mutation, never run it. A file or a standalone
// turn cannot even propose one. The same policy applies to optional validation.
export function sqlContract(step: ToolStep, propose: boolean) {
    const { sqlSources, target, defaults, standaloneOnly } = step
    const mutation = !standaloneOnly && sqlSources.some(source => source.engine !== "file")
    const creation = !standaloneOnly && target === "new" && canCreateSqlList()
    const modes = proposeSqlSchema.shape.destination.options.filter(dest =>
        dest === "query" || (dest === "create" ? creation : mutation))
    const sql = mutation ? validateSqlSchema.shape.sql : validateSqlSchema.shape.sql.describe("只读 SELECT 或 WITH。输出列名唯一，参数用 :name。")
    const shape = propose ? proposeSqlSchema.extend({ sql, destination: z.enum(modes).describe(sqlDestinationHelp(modes)) }) : validateSqlSchema.extend({ sql })
    const source = "请从已授权的数据库或文件来源中选择。"
    const readOnly = "该来源或当前操作仅允许只读 SELECT 或 WITH。"
    const parameters = "写入提案不可提供 parameters，仅 SELECT 或 WITH 支持参数。"
    const inputSchema = shape.superRefine((input, ctx) => {
        const available = sqlSources.find(item => item.id === input.sourceId)
        if (!available) ctx.addIssue({ code: "custom", path: ["sourceId"], params: { publicReason: source } })
        else if (!isReadStatement(input.sql)) {
            if (!mutation || available.engine === "file") {
                ctx.addIssue({ code: "custom", path: ["sql"], params: { publicReason: readOnly } })
            } else if (input.parameters) {
                ctx.addIssue({ code: "custom", path: ["parameters"], params: { publicReason: parameters } })
            }
        }
    })
    const outline = defaults?.sourceId ? shape.extend({ sourceId: shape.shape.sourceId.optional() }) : shape
    const description = (propose ? "提交原生 SQL。显式列名和唯一别名。" : "可选预检 SQL 并获取输出列或诊断。直接提交也会预检。") +
        (mutation ? "仅用户明确要求时可提议 INSERT、UPDATE、DELETE（文件除外），写入须另行预检确认。" : readOnly)
    return { inputSchema, outline, description }
}
