import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { QueryClient, QueryObserver } from "@tanstack/react-query"
import { versionMarks } from "../../server/workspaces/version-preview.js"
import { workspaceDocumentSchema, type WorkspaceTableColumn } from "../../shared/schemas/workspace.js"
import { displayLimits, type DisplayRule } from "../../shared/schemas/workspace-blocks/display-plan.js"
import { currentPageError } from "../../src/app/community/workspaces/display-feedback.js"
import { displayPage } from "../../src/components/workspace-blocks/table/cells/display-page.js"
import { previewDisplayRules } from "../../src/components/workspace-blocks/table/columns/display-rule-preview.js"

const datasourceId = randomUUID()
const rule = (op: "text.startsWith" | "text.endsWith"): DisplayRule => ({
    id: randomUUID(), when: { op, input: { op: "cell" }, expected: "x" }, then: { op: "literal", value: "-" },
})
const email: WorkspaceTableColumn = {
    field: "email", label: "邮箱", hidden: true, displayPlan: { version: 1, rules: [rule("text.startsWith")] },
}
const phone: WorkspaceTableColumn = {
    field: "phone", label: "号码", displayPlan: { version: 1, rules: [rule("text.startsWith")] },
}
const columns = [phone, email]
const document = workspaceDocumentSchema.parse({
    version: 2, title: "业务", queries: [{
        id: "q",
        datasourceId,
        table: "people",
        fields: ["phone", "email"],
        operation: { id: "data.query", version: 2 } as const,
        sql: "SELECT phone, email FROM people",
    }],
    components: [{ id: "people", title: "会员", type: "table", queryId: "q", columns }],
})
const query = document.queries[0]!
function result(emailBytes: number, phoneBytes: number) {
    return {
        rows: [{ email: "x".repeat(emailBytes), phone: "x".repeat(phoneBytes) }],
        status: "ready" as const, pending: false, refreshing: false, hasMore: false, refresh() {},
    }
}
const half = displayLimits.pageBytes / 2

test("manual and AI previews, the live table and history budget every projected rule in field order", () => {
    const client = new QueryClient()
    const prefix = (source: string) => ["live-workspace-query", source, 1]
    const queryKey = [...prefix(datasourceId), "people", { offset: 0 }, true]
    const observer = new QueryObserver(client, { queryKey, staleTime: Infinity })
    const check = (field: string) => currentPageError(client, prefix, document, {
        field, componentId: "people", action: "add", index: 0,
    })
    const exact = result(half, half)
    const over = result(half + 1, half)
    try {
        client.setQueryData(queryKey, exact)
        observer.subscribe(() => {})
        assert.equal(check("email"), undefined)
        assert.equal(previewDisplayRules(columns, phone, query, exact).counts?.get(phone.displayPlan!.rules[0]!.id), 1)
        const hidden = previewDisplayRules(columns, email, query, exact)
        assert.equal(hidden.counts, undefined)
        assert.match(hidden.hint ?? "", /隐藏/)
        client.setQueryData(queryKey, over)
        for (const column of columns) {
            const before = columns.map((c) => c.field === column.field ? { field: c.field } : c)
            const preview = previewDisplayRules(before, column, query, over)
            assert.match(preview.error ?? "", /号码.*超限/)
            assert.equal(preview.counts, undefined)
            assert.match(check(column.field) ?? "", /号码.*超限.*未应用/)
        }
        const page = displayPage(columns, over.rows)
        assert.equal(page.get("email")?.[0]?.kind, "text")
        assert.deepEqual(page.get("phone")?.[0], { kind: "error", code: "budget_exceeded" })
        assert.deepEqual(displayPage([{ ...email, hidden: false }, phone], over.rows), page)
        const marks = versionMarks(document, "people", over.rows)
        assert.deepEqual(marks, [{ field: "email", marks: ["dash"] }, { field: "phone", marks: ["unavailable"] }])
        const history = displayPage([{ field: "phone" }, { field: "email", hidden: false }], over.rows, marks)
        assert.equal(history.get("phone")?.[0]?.kind, "error")
        assert.deepEqual(history.get("email")?.[0], { kind: "text", value: "-", ruleId: "" })
    } finally {
        observer.destroy()
        client.clear()
    }
})

test("overlap diagnostics only spend the remaining table budget and skip stale pages", () => {
    const target = rule("text.endsWith")
    const candidate = { ...phone, displayPlan: { version: 1 as const, rules: [...phone.displayPlan!.rules, target] } }
    const full = result(half, half / 2)
    const preview = previewDisplayRules(columns, candidate, query, full, target)
    assert.equal(preview.error, undefined)
    assert.equal(preview.counts?.get(phone.displayPlan!.rules[0]!.id), 1)
    assert.match(preview.hint ?? "", /未检查前序规则重叠/)
    const available = previewDisplayRules(columns, candidate, query, result(half / 2, half / 2), target)
    assert.match(available.hint ?? "", /1 条由前序规则优先显示/)
    const retained = previewDisplayRules(columns, candidate, query, { ...full, retained: true }, target)
    assert.equal(retained.counts, undefined)
    assert.match(retained.hint ?? "", /暂不统计/)
})
