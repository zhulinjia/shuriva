import {
    sourceImpactSchema, sourceRepairResultSchema, sourceRepairSchema, type SourceRepair,
} from "@shared/schemas/source-repair"
import { api, ApiError } from "./http"

export function sourceImpact(id: string, cursor: number, signal: AbortSignal) {
    return api(`/datasources/${encodeURIComponent(id)}/impact?cursor=${cursor}`, {
        signal, response: { schema: sourceImpactSchema, message: "工作台依赖信息不完整，请重新检查。" },
    })
}

export async function repairSource(id: string, request: SourceRepair) {
    const body = sourceRepairSchema.safeParse(request)
    if (!body.success) throw new ApiError(400, "请核对要替换的字段。")
    const result = await api(`/datasources/${encodeURIComponent(id)}/repair`, {
        method: "POST", body: body.data,
        response: { schema: sourceRepairResultSchema, message: "无法确认修复结果，请重新检查工作台依赖。" },
    })
    const valid = request.confirm ? !result.confirm && result.revision > request.revision :
        !!result.confirm && result.revision === request.revision && result.changes.length > 0
    if (!valid) throw new ApiError(502, "修复状态已变化，请重新检查工作台依赖。")
    return result
}
