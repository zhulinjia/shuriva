import type { DraftRequest } from "./draft-validation.js"
import { decimal } from "../../shared/decimal.js"
import type { ValueFormat } from "../../shared/schemas/workspace-blocks/value-format.js"

const names = {
    baseline: /基准(?:值|线)?|对比值|\bbaseline\b/iu,
    target: /目标(?:线|值|金额)?|达标线|\b(?:target|goal)(?:\s+line)?\b/iu,
    warning: /(?:预警|警戒|告警|警示)(?:线|值|阈值)?|\b(?:warning|alert)(?:\s+line)?\b/iu,
}
type Threshold = keyof typeof names

const assignment = /^\s*(?:设置为?|设为|设成|改为|改成|为|是|等于|在|到|[:=]|to|at|is)\s*/iu
const rawMarker = /^(?:按?原始单位|原始?值|raw)\s*/iu
// A date, a moving-average window or a partial unit must never match a line.
const amount = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*(万元?|元|分|%)?\s*(?=$|并|和|及|同时|再|且|然后|预警|目标|、|[.。]$)/u
const denied = /取消|清除|删除|移除|不要|不设|不是|别设|无需|\b(?:not|never|remove|clear|delete)\b/iu

// Convert an explicit display unit back to the original measure. Free-form axis
// captions do not establish a currency, data scale or exchange rate.
function rawExponent(unit: string | undefined, format?: ValueFormat) {
    const scale = format?.scale
    if (unit === "%") return format?.format === "percent" ? scale === "percent" ? 0 : -2 : undefined
    if (format?.format === "percent") return
    if (!unit) return !scale || scale === "unit" ? 0 : undefined
    if (unit === "万" && scale === "wan") return 4
    if (format?.currency && format.currency !== "CNY") return
    if (format?.format !== "currency" && scale !== "cents" && scale !== "wan") return
    const base = scale === "cents" ? 2 : 0
    if (unit === "元") return base
    if (unit === "分") return base - 2
    if (unit === "万元") return base + 4
}

function matchesAmount(text: string, value: number, format?: ValueFormat) {
    const input = text.trim().replace(assignment, "")
    const raw = rawMarker.test(input)
    const literal = amount.exec(raw ? input.replace(rawMarker, "").replace(assignment, "") : input)
    if (!literal) return false
    const [, digits, unit] = literal
    const exponent = raw && !unit ? 0 : rawExponent(unit, format)
    if (exponent === undefined || (raw && exponent !== 0)) return false
    // Match decimal digits exactly, including cases like 0.29 yuan = 29 cents.
    const given = decimal(digits!.replace(/^[+-]?(?=\.)/, "$&0"))
    const expected = decimal(value)
    if (!given || !expected) return false
    const shift = expected.scale - given.scale + exponent
    return shift >= 0 ? given.units * 10n ** BigInt(shift) === expected.units
        : given.units === expected.units * 10n ** BigInt(-shift)
}

function uniqueClause(clauses: string[], targets: string[]) {
    const relevant = clauses.length > 1
        ? clauses.filter(part => targets.some(name => name && part.includes(name.normalize("NFKC")))) : clauses
    return relevant.length === 1 ? relevant[0] : undefined
}

export function confirmedThreshold(request: DraftRequest, key: Threshold, value: number, format?: ValueFormat, targets: string[] = []): boolean {
    const role = names[key]
    const others = Object.values(names).filter(name => name !== role)
    const hasOther = (text: string) => others.some(name => name.test(text))
    const earlier = [...request.clarification?.split("\n").reverse() ?? [], request.goal]
    // A bare numeric answer can resolve one previously requested line, never both.
    for (const statement of [request.instruction, ...earlier]) {
        if (!statement) continue
        const text = statement.normalize("NFKC").replace(/(?<=\d),(?=\d{3}(?:\D|$))/gu, "")
        if (statement === request.instruction && !role.test(text) && !hasOther(text) &&
            /^(?:按?原始单位|原始?值|raw|[+\-.\d])/iu.test(text.trim()) &&
            earlier.some((item) => item && role.test(item) && !denied.test(item)) &&
            !earlier.some((item) => item && hasOther(item))) return matchesAmount(text, value, format)
        const clauses = text.split(/[,;。!?\n]/u).filter(part => role.test(part))
        if (!clauses.length) continue
        const clause = uniqueClause(clauses, targets)
        if (!clause || denied.test(clause)) return false
        const name = role.exec(clause)!
        return matchesAmount(clause.slice(name.index + name[0].length), value, format)
    }
    return false
}

// Require both a direction and a user-provided amount for a new record or KPI alert.
export function confirmedWarning(request: DraftRequest, operator: "gt" | "lt", value: number, format?: ValueFormat, targets: string[] = []) {
    const above = /高于|大于|超过|超出|多于|上穿|>(?!=)|\b(?:above|over|greater than)\b/iu
    const below = /低于|小于|少于|不足|跌破|下穿|<(?!=)|\b(?:below|under|less than)\b/iu
    const [match, reverse] = operator === "gt" ? [above, below] : [below, above]
    const history = [request.instruction, ...request.clarification?.split("\n").reverse() ?? [], request.goal]
    let repliedWithAmount = false
    for (const raw of history) {
        if (!raw) continue
        const statement = raw.normalize("NFKC").replace(/(?<=\d),(?=\d{3}(?:\D|$))/gu, "")
        const conditions = statement.split(/[,;。!?\n]/u).filter(part =>
            above.test(part) || below.test(part) || names.warning.test(part) && /\d/u.test(part))
        // A second threshold must not borrow the first one's direction or amount.
        const text = conditions.length > 1 ? uniqueClause(conditions, targets) : statement
        if (!text) return false
        if (denied.test(text) || reverse.test(text) || /[<>]\s*=|[≤≥]/u.test(text)) return false
        if (!match.test(text)) {
            if (!repliedWithAmount && /\d/u.test(text)) {
                // A follow-up may replace the amount, but it cannot infer a direction.
                if (!matchesAmount(text, value, format)) return false
                repliedWithAmount = true
            }
            continue
        }
        const parts = text.split(match)
        if (parts.length !== 2 || /(?:不|未|并非|非|不能|不可|不得|无须|无需)\s*$/u.test(parts[0]!) ||
            /^\s*(?:或?等于|=|or equal)/iu.test(parts[1]!)) return false
        if (repliedWithAmount) return true
        // The noun after 的 is arbitrary. Validate the full preceding number and unit before accepting it.
        const literal = parts[1]!.split(/(?:的|时|则|就|触发|提醒|预警|告警|显示|标记|[,;。!])/u, 1)[0]!
        if (literal.trim()) return matchesAmount(literal, value, format)
        return confirmedThreshold(request, "warning", value, format, targets)
    }
    return false
}
