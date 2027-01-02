import type { z } from "zod"
import type { ProposalStore } from "./proposal-store.js"
import { proposalInspectionSchema } from "./schemas/proposal-correction.js"
import { declarations } from "./tools/declarations.js"
import { parseToolInput, rejectedInput, rejectionFeedback, type Feedback } from "./validation-feedback.js"
import { atLocation, entryContract, proposalFeedback, structure } from "./proposal-view.js"
import { aiFailure } from "./failure.js"
import type { Call, Progress, Turn } from "./turn-state.js"
import { checkDelivery } from "./turn-recovery.js"
import { privateDecision } from "./turn-privacy.js"

export const inspectionTools = declarations([{
    name: "inspect_proposal", inputSchema: proposalInspectionSchema, rawInput: true,
    description: "用同一 revision 和 items 一次查看多个部分，每项计一次用量。overview 看结构索引，issues 看问题，changes 看相邻失败提案差异，component、operation、query 按 index 看配置结构，layout 看布局。仅返回安全属性、技术设置与位置，不产生绑定或执行回执。",
}])

type Active = NonNullable<ProposalStore["active"]>
type Input = z.infer<typeof proposalInspectionSchema>["items"][number]
type Path = Feedback["path"]

function invalid(key: keyof Input, reason: string): never {
    throw rejectedInput([{ tool: "inspect_proposal", path: [key], code: "invalid_reference", reason }])
}

const groups = { component: "components", operation: "operations", query: "queries" }
const children = ["columns", "controls", "pageFilters", "series", "analysis", "appearance", "time", "period",
    "changes", "component", "query", "layout", "children"]

// Ambiguous references have no reliable index. These private lookup keys
// never appear in the inspection or become binding evidence.
function references(candidate: unknown, collection: string) {
    const entries = atLocation(candidate, [collection])
    const indices = new Map<string, number>()
    if (Array.isArray(entries)) for (const [index, entry] of entries.entries()) {
        const id = atLocation(entry, ["id"])
        if (typeof id === "string" && id) indices.set(id, indices.has(id) ? -1 : index)
    }
    return (id: unknown) => typeof id === "string" ? indices.get(id) ?? -1 : -1
}

type Links = { query: ReturnType<typeof references>; component: ReturnType<typeof references> }

// Only follow known structural edges, never caller-supplied keys.
function* outline(node: unknown, path: Path, expand: boolean, links: Links): Generator<object> {
    const group = path.at(-1) === "component" ? "components" : path.at(-1) === "query" ? "queries" :
        path[1] === "layout" ? "layout" : path.length === 3 ? path[1] : undefined
    const contract = entryContract(group, node)
    const queryIndex = links.query(atLocation(node, ["queryId"]))
    const componentIndex = links.component(atLocation(node, ["componentId"]))
    yield { path, contract, ...structure(node), ...(queryIndex >= 0 && { queryIndex }),
        ...(componentIndex >= 0 && { componentIndex }) }
    if (!expand || path.length >= 16 || !node || typeof node !== "object") return
    for (const name of children) {
        const value = atLocation(node, [name])
        if (Array.isArray(value)) {
            for (const [index, entry] of value.entries()) yield* outline(entry, [...path, name, index], true, links)
        } else if (value && typeof value === "object") yield* outline(value, [...path, name], true, links)
    }
}

function* items(active: Active, { section, index }: Input): Generator<object> {
    const { args } = active.original
    const links = { query: references(args.candidate, "queries"), component: references(args.candidate, "components") }
    if (section in groups) {
        const group = groups[section as keyof typeof groups]
        const entries = atLocation(args.candidate, [group])
        if (index === undefined || !Array.isArray(entries) || index >= entries.length) invalid("index", "请按 overview 返回的当前下标查看。")
        yield* outline(entries[index], ["candidate", group, index], true, links)
        return
    }
    if (index !== undefined) invalid("index", "此部分无需 index。")
    if (section === "changes") {
        if (!active.difference) invalid("section", "当前修订没有可比较的前一份失败提案。")
        yield* active.difference.entries
        return
    }
    if (section === "issues") {
        for (const issue of active.validation) {
            yield { ...issue, ...proposalFeedback(args, issue) }
        }
        return
    }
    if (section === "overview") {
        for (const group of Object.values(groups)) {
            const entries = atLocation(args.candidate, [group])
            if (!Array.isArray(entries)) continue
            for (const [i, entry] of entries.entries()) yield* outline(entry, ["candidate", group, i], false, links)
        }
    }
    const layout = atLocation(args.candidate, ["layout"])
    if (layout !== undefined) yield* outline(layout, ["candidate", "layout"], section === "layout", links)
}

// Pull one entry from each section at a time. A short section leaves its
// unused bytes to the others. The result never exceeds one shared page.
function pageOf(active: Active, request: Input) {
    const { section, index, cursor = 0 } = request
    const source = items(active, request)
    let first = source.next()
    for (let i = 0; i < cursor && !first.done; i++) first = source.next()
    if (cursor && first.done) invalid("cursor", "请使用当前修订同一部分的 nextCursor。")
    const details: object[] = []
    const page = { section, index, cursor, details, returned: 0, total: cursor, nextCursor: null as number | null }
    const max = Number.MAX_SAFE_INTEGER
    const bytes = Buffer.byteLength(JSON.stringify({ ...page, returned: max, total: max, nextCursor: max })) + 1
    return { page, bytes, take(room: number) {
        if (first.done) return 0
        const size = Buffer.byteLength(JSON.stringify(first.value)) + 1
        if (size > room) {
            page.nextCursor = cursor + page.returned
            do {
                page.total++
                first = source.next()
            } while (!first.done)
            return 0
        }
        details.push(first.value)
        page.total++
        page.returned++
        first = source.next()
        return size
    } }
}

export async function inspectProposal(turn: Turn, progress: Progress, calls: Call[]) {
    const active = progress.proposals.active
    if (!active || active.original.tool !== "propose_workspace" || turn.privateContext || privateDecision(turn) ||
        turn.candidates.accepted || !turn.tools.tools.propose_workspace) throw aiFailure("ai_invalid_tool_call")
    await checkDelivery(turn)
    const revision = active.revision
    const requests = calls.flatMap(({ args }, callIndex) => {
        const parsed = parseToolInput(proposalInspectionSchema, args)
        if (!parsed.success) throw rejectedInput(parsed.validation.map(issue => ({ ...issue, tool: "inspect_proposal", callIndex })))
        if (parsed.data.revision !== revision) throw rejectedInput([{ tool: "inspect_proposal", path: ["revision"],
            code: "revision", callIndex, reason: "仅能查看当前有效的同一修订，本批未执行。" }])
        return parsed.data.items.map((item, i) => ({ item, i, callIndex }))
    })
    if (requests.length > turn.tools.remainingCalls) throw rejectedInput([{ tool: "inspect_proposal", path: ["items"],
        code: "too_big", reason: "查看项超过剩余工具额度，整批未执行。可减少查看项或直接使用已有反馈。" }])
    let room = turn.tools.pageBytes - Buffer.byteLength(JSON.stringify({ ok: true, data: { revision, pages: [] } }))
    const seen = new Set<string>()
    const available = new Set<string>()
    // Resolve all cursors against the previous dispatch. Never consume a page
    // from a sibling request or publish partial results on a later failure.
    const sections = requests.map(({ item, i, callIndex }) => {
        try {
            const key = (cursor: number) => JSON.stringify([item.section, item.index, cursor])
            const current = key(item.cursor ?? 0)
            if (item.cursor && !active.pages.has(current)) invalid("cursor", "请使用当前修订同一部分的 nextCursor。")
            if (seen.has(current)) invalid("section", "本批已请求同一页，请移除重复项。")
            seen.add(current)
            const part = pageOf(active, item)
            room -= part.bytes
            return { ...part, key }
        } catch (error) {
            const issues = rejectionFeedback(error)
            if (!issues) throw error
            throw rejectedInput(issues.map(issue => ({ ...issue, path: ["items", i, ...issue.path], callIndex })))
        }
    })
    let pending = sections
    while (pending.length) pending = pending.filter(section => {
        const consumed = section.take(room)
        room -= consumed
        return consumed > 0
    })
    const pages = sections.map(({ page, key }, index) => {
        if (room < 0 || page.total && !page.returned) throw rejectedInput([{ tool: "inspect_proposal",
            path: ["items", requests[index]!.i], callIndex: requests[index]!.callIndex, code: "too_big",
            reason: "合计容量不足以返回每项的首条信息，整批未执行。可减少查看项或直接使用已有反馈。" }])
        if (page.nextCursor !== null) available.add(key(page.nextCursor))
        return page
    })
    const result = { revision, pages }
    turn.tools.accountInspection(result, pages.length)
    if ([...seen].every(key => active.pages.get(key) === "seen") && !turn.budget.progress.duplicate()) throw aiFailure("ai_no_progress")
    for (const key of seen) active.pages.set(key, "seen")
    for (const key of available) if (!active.pages.has(key)) active.pages.set(key, "available")
    progress.inspection = result
    turn.failures.resolveLookup("inspect_proposal", progress)
    if (turn.options.journal) for (const [index, call] of calls.entries()) {
        const own = pages.filter((_, i) => requests[i]!.callIndex === index)
        turn.options.journal.tool(turn, call, { ok: true, data: { revision, pages: own } })
    }
}
