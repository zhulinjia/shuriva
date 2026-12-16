import { catalogAcceptanceSchema, catalogDiffSchema } from "@shared/schemas/datasource-metadata"
import { profileRequestSchema, profileResponseSchema, relationCheckSchema, suggestedRelationSchema, type SuggestedRelation } from "@shared/schemas/source-insights"
import { api } from "./http"

export function acceptStructure(id: string, version: string) {
    return api(`/datasources/${encodeURIComponent(id)}/catalog`, {
        method: "POST", body: catalogAcceptanceSchema.parse({ version }),
        response: { schema: catalogDiffSchema, message: "结构版本无效，请刷新后重试。" },
    })
}

export function analyzeField(id: string, table: string, field: string) {
    return api(`/datasources/${encodeURIComponent(id)}/profile`, {
        method: "POST", body: profileRequestSchema.parse({ table, field }),
        response: { schema: profileResponseSchema, message: "字段分析响应无效。" },
    })
}

export function checkRelation(id: string, relation: SuggestedRelation) {
    return api(`/datasources/${encodeURIComponent(id)}/validate-relation`, {
        method: "POST", body: suggestedRelationSchema.parse(relation),
        response: { schema: relationCheckSchema, message: "关联验证响应无效。" },
    })
}
