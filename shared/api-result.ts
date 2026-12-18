import type { ApiCapability } from "./schemas/api-source.js"
import type { ApiPageResult } from "./schemas/api-workspace.js"

export function incomplete(data: ApiPageResult, capabilities: ApiCapability) {
    return data.partial || data.truncated || !!data.more || (data.total !== undefined && data.total > data.rows.length) ||
        capabilities.pagination !== "none" && data.more === undefined
}

export function singleResultIssue(data: ApiPageResult, capabilities: ApiCapability) {
    if (incomplete(data, capabilities)) return "接口结果不完整或还有分页，无法展示完整结果。请缩小范围或改用表格。"
    if (data.rows.length > 1) return "接口返回多条记录，请缩小范围或改用表格。"
}
