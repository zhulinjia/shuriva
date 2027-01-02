import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { assertDraft, scriptedReads, toolCall, proposalDocument } from "../fixtures/assistant-input.js"
import type { WorkspaceCheck } from "../../server/ai/workspace-check.js"
import { ServiceError } from "../../server/errors.js"

const sourceId = randomUUID()
const read = toolCall("describe_dataset", { sourceId, tableName: "events" })
const sql = "SELECT state AS category, amount FROM events ORDER BY amount DESC"
const list = { type: "table", id: "list", title: "列表", queryId: "q" }
const chart = { type: "chart", chartType: "bar", id: "plot", title: "图", queryId: "q", xField: "category", yField: "amount" }
const layout = { type: "container", id: "root", direction: "vertical", children: [list, chart].map(c =>
    ({ type: "component", componentId: c.id })) }
const candidate = { version: 3, title: "统计", queries: [{ id: "q", datasourceId: sourceId, sql }], components: [list, chart], layout }
const check = (changes: object = {}) => toolCall("check_workspace", { create: proposalDocument({ ...candidate, ...changes }) })
const submit = toolCall("propose_workspace", { create: proposalDocument(candidate) })
const report = (view: unknown) => (view as { workspaceCheck?: WorkspaceCheck }).workspaceCheck

test("the optional check and direct submission accept both group counts and reject a scalar row count", async () => {
    const card = { type: "count", id: "groups", title: "分组数", queryId: "q" }
    const build = (sql: string) => ({ ...candidate, components: [card], layout: undefined,
        queries: [{ id: "q", datasourceId: sourceId, sql }] })
    const scalar = build("SELECT COUNT(*) AS n FROM events")
    for (const columns of ["", "state, "]) {
        const grouped = build(`SELECT ${columns}COUNT(*) AS n FROM events GROUP BY state`)
        const trial = scriptedReads(sourceId, [read, check(scalar), check(grouped),
            toolCall("propose_workspace", { create: proposalDocument(grouped) })])
        const doc = assertDraft(await trial.run())
        assert.equal(report(trial.requests[2])?.consistent, false)
        assert.equal(report(trial.requests[3])?.consistent, true)
        assert.equal(doc.components[0]?.type, "count")
        assert.equal(trial.prepared.length, 1)
    }
})

test("direct, inspected, and revised proposals have identical delivery and exactly one real prepare", async () => {
    for (const extra of [[], [check()], [check({ components: [list, { ...chart, xField: "state" }] }),
        toolCall("list_workspace_capabilities", { contract: "component.chart" }), check()]]) {
        const trial = scriptedReads(sourceId, [read, ...extra, submit])
        const draft = assertDraft(await trial.run())
        assert.equal(draft.components.length, 2)
        assert.equal(trial.prepared.length, 1)
        assert.equal(trial.prepared[0]?.sql, sql)
        assert.equal(trial.requests.length, extra.length + 2)
        if (extra.length) assert.deepEqual(report(trial.requests.at(-1)), { consistent: true })
        if (extra.length > 1) {
            assert.equal(report(trial.requests[2])?.consistent, false)
            assert.equal(report(trial.requests[3]), undefined)
        }
    }
})

test("static checks isolate invalid ordering, query, binding and layout without committing a failed proposal", async () => {
    const marker = "not_in_context_" + randomUUID()
    const problems = [
        [check({ queries: [{ id: "q", datasourceId: sourceId, sql: sql + ", id" }] }), "queries"],
        [check({ components: [list, { ...chart, queryId: "absent" }] }), "components"],
        [check({ components: [list, { ...chart, yField: "missing" }] }), "components"],
        [check({ layout: { ...layout, children: [layout.children[0], layout.children[0]] } }), "layout"],
        [check({ layout: { ...layout, children: [{ ...layout.children[0], [marker]: marker }, layout.children[1]] } }), "layout"],
    ] as const
    for (const [problem, part] of problems) {
        const trial = scriptedReads(sourceId, [read, problem, submit])
        assertDraft(await trial.run())
        const view = trial.requests[2] as Record<string, unknown>
        const result = report(view)
        assert.equal(result?.consistent, false, JSON.stringify(view))
        assert.ok(result?.issues?.some(issue => issue.path[0] === "candidate" && issue.path[1] === part), JSON.stringify(result))
        assert.ok(!JSON.stringify(view).includes(marker))
        assert.equal(view.validation, undefined)
        assert.equal(trial.prepared.length, 1)
    }
})

test("an inspection cannot authorize unread metadata, another source, a write or subsequent prepare", async () => {
    const trial = scriptedReads(sourceId, [check(), read, check({ queries: [{ id: "q", datasourceId: randomUUID(), sql }] }),
        check({ queries: [{ id: "q", datasourceId: sourceId, sql: "DELETE FROM events" }] }), check(), submit])
    assertDraft(await trial.run())
    assert.deepEqual(trial.requests.map(report).map(page => page?.consistent), [undefined, false, undefined, false, false, true])
    assert.equal(trial.prepared.length, 1)
    const rejected = scriptedReads(sourceId, [read, check(), submit], {
        reject() { throw new ServiceError("invalid_input", "预检未通过。", "sql_invalid") },
    })
    assert.ok(!(await rejected.run()).some(block => block.kind === "draft"))
    assert.equal(report(rejected.requests[2])?.consistent, true)
    assert.equal(rejected.prepared.length, 1)
})

test("exploratory checks allow discussion without a draft", async () => {
    const trial = scriptedReads(sourceId, [toolCall("describe_dataset", { sourceId, tableName: "events" }),
        check(), { kind: "finish", blocks: [{ kind: "text", refs: [], text: "可以按类别分析。" }] }])
    const [answer] = await trial.run("讨论方案")
    assert.ok(answer?.kind === "text" && !answer.blocked)
    assert.equal(report(trial.requests[2])?.consistent, true)
    assert.equal(trial.prepared.length, 0)
})

test("repeating the same static check consumes the existing stall budget without ever issuing a draft", async () => {
    const repeats = Array.from({ length: 16 }, () => check())
    const trial = scriptedReads(sourceId, [read, ...repeats])
    assert.ok(!(await trial.run()).some(block => block.kind === "draft"))
    assert.equal(trial.prepared.length, 0)
    assert.ok(trial.requests.length < repeats.length)
    assert.ok(trial.requests.some(view => report(view)?.consistent))
})

test("renaming an unrelated title cannot keep an invalid sort alive", async () => {
    const repeats = Array.from({ length: 16 }, (_, index) => check({ title: "变化" + index,
        queries: [{ id: "q", datasourceId: sourceId, sql: sql + ", id" }] }))
    const trial = scriptedReads(sourceId, [read, ...repeats])
    assert.ok(!(await trial.run()).some(block => block.kind === "draft"))
    assert.equal(trial.prepared.length, 0)
    assert.ok(trial.requests.length < repeats.length)
    assert.ok(trial.requests.some(view => report(view)?.issues?.[0]?.code === "sql_invalid"))
})

test("a query error and a duplicate component are reported together without speculating on downstream fields", async () => {
    const problem = { queries: [{ id: "q", datasourceId: sourceId, sql: sql + ", id" }],
        components: [list, { ...chart, id: list.id, yField: "absent" }] }
    const trial = scriptedReads(sourceId, [read, check(problem), submit])
    assertDraft(await trial.run())
    const result = report(trial.requests[2])
    assert.deepEqual(result?.issues?.map(i => i.path), [
        ["candidate", "queries", 0, "sql"], ["candidate", "components", 1, "id"],
    ])
    assert.equal(trial.prepared.length, 1)
})
