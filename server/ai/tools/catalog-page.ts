import { bindingIssue } from "./diagnostic.js"

export function pageStatus(total: number, returned: number, cursor = 0) {
    const end = cursor + returned
    return { complete: end >= total, returned, total, nextCursor: end < total ? end : null }
}

// Measure the actual UTF-8 tool envelope. Never split an individual entry, or
// return a successful empty page when no remaining item fits.
export function fitPage<T>(available: number, bytes: number, project: (count: number) => T) {
    const fits = (data: T) => Buffer.byteLength(JSON.stringify({ ok: true, data })) <= bytes
    const full = project(available)
    if (fits(full)) return full
    let low = 1
    let high = available - 1
    let best: T | undefined
    while (low <= high) {
        const count = Math.floor((low + high) / 2)
        const page = project(count)
        if (fits(page)) {
            best = page
            low = count + 1
        } else high = count - 1
    }
    return best
}

export function pageLimit() {
    return bindingIssue([], "剩余预算不足以完整返回一条目录记录。请缩小范围、读取精简结构或选用其他可行方案。", "too_big")
}
