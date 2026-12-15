import { WORKSPACE_QUERY_OFFSET_LIMIT } from "@shared/schemas/workspace"

export function tablePages(offset: number, limit: number, total?: number) {
    const current = Math.floor(offset / limit) + 1
    const pages = total === undefined ? undefined : Math.ceil(total / limit)
    const maxPage = Math.floor(WORKSPACE_QUERY_OFFSET_LIMIT / limit) + 1
    return { current, pages, maxPage }
}

// Always show both ends. Keep at most seven slots even for very large tables.
export function pageNumbers(current: number, pages: number): (number | "before" | "after")[] {
    if (pages <= 7) return Array.from({ length: pages }, (_, i) => i + 1)
    if (current <= 4) return [1, 2, 3, 4, 5, "after", pages]
    if (current >= pages - 3) return [1, "before", pages - 4, pages - 3, pages - 2, pages - 1, pages]
    return [1, "before", current - 1, current, current + 1, "after", pages]
}

export function parsePageNumber(input: string, last: number) {
    const value = input.trim()
    const page = Number(value)
    return /^\d+$/.test(value) && Number.isSafeInteger(page) && page > 0 && page <= last ? page : undefined
}
