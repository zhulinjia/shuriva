import { z } from "zod"

export const displayLimits = {
    rules: 8, literal: 256, depth: 8, perRule: 32, perColumn: 128, bytes: 8192, documentBytes: 65536,
    pageNodes: 100_000, pageBytes: 2 * 1024 * 1024, rows: 200,
} as const

export const textOperators = ["text.eq", "text.startsWith", "text.endsWith", "text.contains"] as const
export const displayRuleId = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)
export function isDisplayDomain(value: string) {
    return !!value && !/[@\s/\\]/.test(value)
}
const literal = z.string().min(1).max(512).refine((s) => [...s].length <= displayLimits.literal && !/\p{Cs}/u.test(s))
const cell = z.strictObject({ op: z.literal("cell") })
const input = z.discriminatedUnion("op", [
    cell,
    z.strictObject({ op: z.literal("text.afterOnce"), input: cell, separator: literal.refine((s) => [...s].length === 1) }),
])
const comparison = z.strictObject({
    op: z.enum(textOperators), input, expected: literal, case: z.enum(["exact", "asciiInsensitive"]).optional(),
})
const empty = z.strictObject({ op: z.literal("isEmpty"), input: cell })
export type DisplayCondition = z.infer<typeof comparison> | z.infer<typeof empty>
    | { op: "all" | "any"; items: DisplayCondition[] }
const condition: z.ZodType<DisplayCondition> = z.lazy(() => z.discriminatedUnion("op", [
    comparison, empty,
    z.strictObject({ op: z.enum(["all", "any"]), items: z.array(condition).min(1).max(displayLimits.perRule) }),
]))

// Bound input before Zod recursively visits it, including invalid branches and cyclic JS inputs.
function bounded(value: unknown) {
    const stack = [{ value, depth: 0 }]
    let nodes = 0
    let objects = 0
    while (stack.length) {
        const item = stack.pop()!
        if (typeof item.value === "string" && item.value.length > 512) return false
        if (!item.value || typeof item.value !== "object") continue
        if (++objects > 72) return false
        const array = Array.isArray(item.value)
        const depth = item.depth + (array ? 0 : 1)
        if (depth > displayLimits.depth + 1 || Object.keys(item.value).length > 32) return false
        if (Object.hasOwn(item.value, "op") && ++nodes > displayLimits.perRule) return false
        for (const child of Object.values(item.value)) stack.push({ value: child, depth })
    }
    return true
}

export const displayRuleSchema = z.unknown().refine(bounded, { message: "规则嵌套过深或过于复杂。", abort: true }).pipe(z.strictObject({
    id: displayRuleId,
    when: condition,
    then: z.strictObject({ op: z.literal("literal"), value: literal.refine((s) => !!s.trim() && !/\p{Cc}/u.test(s)) }),
}))
export type DisplayRule = z.infer<typeof displayRuleSchema>

export function ruleCost(rule: DisplayRule) {
    let nodes = 1
    let scans = 0
    function visit(test: DisplayCondition) {
        nodes++
        if ("items" in test) return test.items.forEach(visit)
        nodes++
        if (test.op === "isEmpty") return
        scans++
        if (test.input.op === "text.afterOnce") {
            nodes++
            scans++
        }
    }
    visit(rule.when)
    return { nodes, scans }
}

export function conditionKey(condition: DisplayCondition): string {
    if ("items" in condition) return condition.op + "[" + condition.items.map(conditionKey).join(",") + "]"
    if (condition.op === "isEmpty") return condition.op
    const mode = condition.case ?? "exact"
    return JSON.stringify([condition.op, condition.input.op === "cell" ? null : condition.input.separator,
        mode, mode === "exact" ? condition.expected : foldAscii(condition.expected)])
}

export function foldAscii(value: string) {
    return value.replace(/[A-Z]/g, (char) => char.toLowerCase())
}

const encoder = new TextEncoder()
export function planSize(plan: DisplayPlan) {
    return encoder.encode(JSON.stringify(plan)).byteLength
}

export type DisplayPlan = { version: 1; bindingFingerprint?: string; rules: DisplayRule[] }
export const displayPlanSchema = z.strictObject({
    version: z.literal(1),
    bindingFingerprint: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional(),
    rules: z.unknown().refine((r) => Array.isArray(r) && r.length > 0 && r.length <= displayLimits.rules, { abort: true })
        .pipe(z.array(displayRuleSchema)),
}).refine(({ rules }) => new Set(rules.map((r) => r.id)).size === rules.length, "规则编号重复。")
    .refine(({ rules }) => new Set(rules.map((r) => conditionKey(r.when))).size === rules.length, "该条件已存在，请修改原规则。")
    .refine((plan) => planSize(plan) <= displayLimits.bytes
        && plan.rules.reduce((n, r) => n + ruleCost(r).nodes, 0) <= displayLimits.perColumn, "此列显示规则过于复杂。")
