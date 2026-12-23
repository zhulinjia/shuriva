import type { z } from "zod"
import { draftPropertySchema } from "../../shared/schemas/assistant-trace.js"
import { aiFailure } from "./failure.js"
import type { WorkspaceDraftIssue } from "./tools/types.js"

// Only public protocol names and static rules cross the provider boundary.
// Never forward a Zod message, dynamic key, rejected value, SQL or storage exception.
export type Feedback = { code: string; path: (string | number)[]; reason: string }
const contractKeys = new Set([
    "actions", "kind", "targetId", "aspect", "outputs", "measure", "aggregate", "intent", "conditions", "continuation",
    "tableName", "sourceId", "candidate", "presentation", "independent", "includeCount", "period", "periods", "ranges", "groupBy",
    "unit", "range", "timeBucket", "timeZone", "offset", "direction", "target", "distinctField",
    "targetRef", "output", "existingIntent", "source", "question", "kpi", "analysis", "having",
    "chart", "query", "component", "filter", "action", "name", "cursor", "sql", "relationCursor", "search", "category",
    ...Array.from({ length: 16 }, (_, index) => "fix" + (index + 1)),
])

function pathOf(path: readonly PropertyKey[]) {
    return path.slice(0, 16).map(key => typeof key === "number" ? key :
        typeof key === "string" && (contractKeys.has(key) || draftPropertySchema.safeParse(key).success) ? key : "*")
}

export function schemaFeedback(error: z.ZodError, prefix: string[] = []): Feedback[] {
    return error.issues.slice(0, 6).map(issue => {
        const path = pathOf([...prefix, ...issue.path])
        let reason = "参数组合不符合当前工具协议，核对模式、必填项和互斥项。"
        switch (issue.code) {
            case "custom":
                if (path[0] === "measure") reason = "仅 aggregate 模式需要 measure，指定已核实的函数和字段。"
                if (path[0] === "title") reason = "标题加上自动生成的时段名称后不能超过 120 个字符，请缩短标题。"
                if (path[0] === "chart") reason = "图表需要且仅支持一个分组维度。"
                if (path[0] === "mode") reason = "明细投影和控件使用 rows；分组需要 count 或 aggregate，不能混入明细参数。"
                if (path[0] === "periods" && path.includes("ranges")) reason = "检查每个时段的结构和边界，同一时段列表不能重复。"
                if (path[0] === "periods" && path.length === 1) reason = "单时段 period 与多时段 periods 不能同时提交。"
                if (path[0] === "groupBy" && path.length === 1) reason = "时间桶字段不能同时作为原始分组维度。请明确选择分组粒度。"
                if (path[0] === "timeZone") reason = "请使用有效的 IANA 时区标识。"
                break
            case "invalid_type": reason = "缺少参数或类型错误，需要 " + issue.expected; break
            case "too_big": reason = "超出上限 " + issue.maximum; break
            case "too_small": reason = "未达到下限 " + issue.minimum; break
            case "invalid_value": {
                // These contracts contain only static enum/literal choices.
                const choices = issue.values.filter(v => typeof v === "string" && /^[a-zA-Z0-9_.*-]{1,32}$/.test(v))
                reason = choices.length && choices.length <= 32 ? "可选值为 " + choices.join(" / ") : "使用该位置协议中列出的合法选项。"
                break
            }
            case "invalid_format": reason = "格式不符合协议要求。"; break
            case "invalid_union": reason = "对象结构与所选操作或类型不符。"; break
            case "unrecognized_keys": reason = "包含协议未声明的属性，只提交工具允许的字段。"; break
        }
        return { path, code: issue.code, reason }
    })
}

const controlReasons = {
    operator: "筛选方式与列类型冲突，只可从该列 controlOperators 选择。",
    unsupported: "该字段不支持交互筛选，请重新规划可执行的方案。",
    default: "只有文本等值筛选支持默认值。",
    uuid: "筛选框初始值需要完整的 UUID。",
    enum: "筛选框初始值不属于该列的枚举，请核实合法取值。",
}

export function draftFeedback(issues: readonly Pick<WorkspaceDraftIssue, "code" | "path" | "rule" | "parameterIssue" | "controlConstraint">[]): Feedback[] {
    return issues.slice(0, 6).map(issue => {
        const path = pathOf(issue.path)
        let reason = "检查该属性的类型、取值和引用关系。"
        if (issue.controlConstraint) reason = controlReasons[issue.controlConstraint]
        else if (path.includes("apiActions")) {
            return { path: ["actions"], code: issue.code, reason: "接口操作必须通过授权目录核实，不能用编辑操作改写已有绑定。" }
        }
        else if (path.at(-1) === "title") reason = "标题必须是非空文本且不能超过协议中的长度上限。"
        else if (path.includes("version")) reason = "新工作台必须使用 version 2。"
        else if (issue.code === "invalid_filter") reason = "保留已保存条件的引用及绑定。不能把受保护的值移动到其他查询、字段或运算符。"
        else if (path.includes("operations") && path.length === 1) reason = "操作与当前编辑范围或可用目标冲突，请检查目标和操作类型。"
        else if (path.includes("sql")) reason = "含常量的 SQL 必须能独立完整预览。请改用结构化查询或单独提交待预览的完整语句。"
        else if (path.includes("count") && path.includes("aggregates")) reason = "记录计数卡要求明细查询。展示聚合结果应使用绑定聚合输出字段的指标卡。"
        else if (path.includes("having")) reason = "核对聚合别名、输出类型及该类型允许的筛选运算符和取值。"
        else if (issue.code === "invalid_binding" && path.some(k => ["kpi", "analysis", "recordView", "threshold", "baseline"].includes(String(k))))
            reason = "原有私密阈值不能改绑到其他查询、字段或预警方向。保留原绑定或清除旧设置。"
        else if (issue.parameterIssue) reason = "参数与已核实的字段类型、取值范围或查询能力不兼容。"
        else if (path.includes("period") || path.includes("periods") || path.includes("range")) reason = "时段须绑定已核实的日期字段。固定范围为有效的 YYYY-MM-DD 起止日期，动态范围使用有效单位及数量。"
        else if (path.includes("datasourceId") || path.includes("sourceId")) reason = "来源不可用于本次操作。请仅使用当前授权范围内已核实的来源。"
        else if (path.includes("filters")) reason = "按已核实的字段类型和允许的运算符修正条件，保留用户约束。"
        else if (path.includes("controls")) reason = "检查控件字段、操作能力和默认值类型。"
        else if (path.includes("orderBy")) reason = "按实际输出的维度或度量排序。"
        else if (path.includes("aggregates") || path.includes("measure")) reason = "检查聚合函数、字段类型与分组，求和和平均值需要数值列。"
        else if (path.includes("fields") || path.includes("columns")) reason = "仅引用已核实的输出字段，检查拼写、投影和列绑定。"
        else if (path.includes("queryId")) reason = "组件必须绑定本次可用的查询。"
        else if (path.includes("editPlan")) reason = "修改超出计划或遗漏已声明的操作，保持目标和更新范围。"
        return { code: issue.rule ?? issue.code, path, reason }
    })
}

const feedback = new WeakMap<object, Feedback[]>()
export function rejectedInput(issues: Feedback[]) {
    const error = aiFailure("ai_invalid_tool_call")
    feedback.set(error, issues)
    return error
}

export function rejectionFeedback(error: unknown) {
    return error && typeof error === "object" ? feedback.get(error) : undefined
}
