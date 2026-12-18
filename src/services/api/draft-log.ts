import { DRAFT_LOG_HEADER } from "@shared/log-headers"

export function draftLogHeaders(id?: string): Record<string, string> {
    return id ? { [DRAFT_LOG_HEADER]: id } : {}
}
