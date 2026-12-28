import assert from "node:assert/strict"
import type { Page } from "playwright-core"
import { assistantTraceSchema } from "../../shared/schemas/assistant-trace.js"
import { assistantResponseSchema } from "../../shared/schemas/assistant-turn.js"

export const orderScope = [
    { name: "transaction", columns: ["id", "orderNo", "orderType", "paidAt"] },
    { name: "pointslog", columns: ["orderNo", "status"] },
    { name: "adminpaymentrecovery", columns: ["orderNo", "providerStatus", "paidAt"] },
]

export async function exerciseTrace(page: Page, origin: string, status: (value: string) => void) {
    let thread: string | undefined
    let editing = false
    let round = 0
    const traces: string[] = []
    const turns = origin + "/api/assistant/turns"
    const history = origin + "/api/assistant/traces"
    async function ask(instruction: string) {
        status("输入第 " + ++round + " 轮")
        const field = page.getByRole("textbox", { name: editing ? "描述工作台需求" : "描述你想完成的业务任务", exact: true })
        await field.fill(instruction)
        const incoming = page.waitForResponse(turns, { timeout: 70000 })
        await field.press("Enter")
        const response = await incoming
        const body = await response.json()
        status("读取第 " + round + " 轮链路")
        const result = await page.request.get(history + "/" + body.traceId)
        const report = assistantTraceSchema.parse(await result.json())
        assert.equal(report.provider, "deepseek")
        assert.equal(report.incomplete, false)
        assert.ok(report.calls > 0 && report.bytes > 0)
        assert.ok(!JSON.stringify(report).includes(instruction))
        thread ??= report.conversationId
        assert.equal(report.conversationId, thread)
        traces.push(report.traceId)
        console.log("轮次", round, report.outcome, report.failure ?? "", report.calls, "次模型调用，输入/输出 Token", report.inputTokens, report.outputTokens)
        for (const { event: e } of report.events) {
            if (e.kind === "stage") continue
            if (e.kind === "model") console.log(e.kind, e.purpose, e.action, e.tool ?? "", e.observations)
            else console.log(e)
        }
        assert.ok(response.ok())
        const { blocks } = assistantResponseSchema.parse(body)
        if (round === 2 && !editing) assert.ok(report.events.some(({ event }) => event.kind === "context" &&
            (event.goal || event.previous || event.clarification)))
        const question = blocks.find(b => b.kind === "question")
        if (question) console.log("澄清选项数", question.options.length, "是否询问字段", /字段|列名/.test(question.text))
        const doc = blocks.find(b => b.kind === "draft")?.document
        if (doc) {
            assert.ok(doc.queries.every(q => !!q.sql && orderScope.some(t => t.name === q.table)))
            console.log("交易表", doc.queries.some(q => q.table === "transaction"), "订单号", doc.queries.some(q => q.fields.includes("orderNo")))
            editing = true
        }
        return doc
    }
    await ask("创建一个订单管理工作台，可以搜索订单号，按订单状态筛选。")
    const draft = await ask("只看交易流水，先不按状态筛选，保留订单号搜索，按订单类型筛选，生成交易列表。")
    status("核对交易工作台")
    assert.ok(draft?.queries.some(q => q.table === "transaction" && q.fields.includes("orderNo")))
    const hasTypeFilter = (doc: typeof draft) => doc?.components.some(item =>
        (item.type !== "placeholder" && item.pageFilters?.some(c => c.field === "orderType")) || (item.type === "table" && item.controls?.some(c => c.field === "orderType")))
    assert.ok(hasTypeFilter(draft))
    await page.getByRole("cell").first().waitFor()
    const edited = await ask("继续用这张表，把订单号这一列的标题改为交易单号，保留其他设置。")
    status("核对表头和对话链路")
    assert.ok(edited?.queries.some(q => q.table === "transaction" && q.fields.includes("orderNo")))
    assert.ok(hasTypeFilter(edited))
    await page.getByRole("columnheader", { name: /交易单号/ }).first().waitFor()
    assert.equal(new Set(traces).size, 3)
    for (const id of traces) {
        const trace = assistantTraceSchema.parse(await (await page.request.get(history + "/" + id)).json())
        assert.equal(trace.conversationId, thread)
    }
    console.log("真实数据表格及改名通过，同一会话三轮链路齐全")
}
