import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { asSchema, type ToolSet } from "ai"
import { z } from "zod"
import { checkDestination, replanDelivery } from "../../server/ai/delivery-goal.js"
import { modelDecision } from "../../server/ai/model-decision.js"
import type { Delivery } from "../../server/ai/schemas/delivery.js"
import { filterByGoal } from "../../server/ai/tool-policy.js"
import { isReadTool, metadataRead, TurnReads } from "../../server/ai/turn-reads.js"
import { TurnResults } from "../../server/ai/turn-results.js"
import type { Turn } from "../../server/ai/turn-state.js"
import { rejectionFeedback } from "../../server/ai/validation-feedback.js"
import { WorkspaceTools } from "../../server/ai/workspace-tools.js"

const tool = { inputSchema: z.strictObject({}) }

test("a serial step preserves task paging, deferred recall and cache reuse", async () => {
    const name = "read_task_progress"
    const tools = { [name]: tool, describe_workspace: tool }
    const options = { tools, declareDelivery: true, deferReadDelivery: true, finishMode: "normal" as const }
    const serial = await modelDecision({}, { ...options, allowBatch: false }, "native")
    assert.match(String(serial.tools[name]?.description), /单独调用/)
    const page = { toolName: name, input: { cursor: 1 } }
    const other = { toolName: "describe_workspace", input: {} }
    assert.throws(() => serial.calls([other, page]), error => rejectionFeedback(error)?.[0]?.batch?.executed === false)
    assert.equal(serial.calls([page]).kind, "call")
    assert.ok(isReadTool(name))
    assert.equal(isReadTool("toString"), false)
    const reads = new TurnReads()
    const results = new TurnResults()
    const data = { items: [{ requirement: "a".repeat(300) }] }
    reads.record(metadataRead(name, page.input)!, "r1", undefined, data)
    assert.equal(reads.find(metadataRead(name, { cursor: 1, offset: 0 }))?.ref, "r1")
    assert.equal(reads.find(metadataRead(name, { cursor: 2 })), undefined)
    results.add({ observation: { tool: name, ref: "r1", data } })
    results.add({ observation: { tool: other.toolName, ref: "r2", data: {} } })
    assert.deepEqual(results.window(0)[0]?.data, { deferred: true })
    assert.ok(results.restore("r1"))
    assert.deepEqual(results.window(0)[0]?.data, data)
})

const sourceId = randomUUID()
function registry(engine: "sqlite" | "file", target: "new" | "edit" = "new") {
    return new WorkspaceTools({ signal: new AbortController().signal, target, sources: [{ id: sourceId, engine, tables: [] }],
        getDataset: () => undefined, describeSql: () => assert.fail("a failed check must not reach the driver") })
}

async function destination(options: ToolSet) {
    const sql = await asSchema(options.propose_sql!.inputSchema).jsonSchema
    const field = sql.properties?.destination
    assert.ok(field && typeof field === "object")
    return field
}

test("goal projection only narrows tools and matches server checks for each destination", async () => {
    const available: ToolSet = { ...registry("sqlite").forStep(), plan_workspace: tool, inspect_field: tool }
    const before = await destination(available)
    assert.deepEqual(before.enum, ["query", "create", "mutation"])
    for (const [goal, count, allowedSql, workspace, source] of [
        ["create", 1, "create", true, false],
        ["create", 2, undefined, true, false],
        ["edit", 1, undefined, true, false],
        ["query", 1, "query", false, false],
        ["mutation", 1, "mutation", false, false],
        ["dictionary", 1, undefined, false, true],
        ["answer", 1, undefined, false, false],
    ] as const) {
        const delivery: Delivery = { goal, requirements: Array.from({ length: count }, (_, i) =>
            ({ requirement: String(i), proof: "column" })) }
        const offered = { ...available }
        const excluded = filterByGoal(offered, delivery)
        assert.equal(!!offered.propose_sql, !!allowedSql)
        if (allowedSql) assert.deepEqual((await destination(offered)).enum, [allowedSql])
        assert.equal(!!offered.plan_workspace, workspace)
        assert.equal(!!offered.inspect_field, workspace || source)
        assert.ok(offered.validate_query)
        assert.deepEqual([...excluded].sort(), Object.keys(available).filter(key => !Object.hasOwn(offered, key)).sort())
        assert.ok(!Object.hasOwn(offered, "propose_workspace"))
        function check(tool: string, args: Record<string, unknown>, valid: boolean) {
            const submit = () => checkDestination({ delivery } as Turn, { kind: "call", tool, args })
            if (valid) submit()
            else assert.throws(submit, error => rejectionFeedback(error)?.[0]?.code === "destination")
        }
        for (const destination of ["create", "query", "mutation"]) check("propose_sql", { destination }, destination === allowedSql)
        check("plan_workspace", {}, workspace)
        check("inspect_field", {}, workspace)
        check("inspect_field", { correction: { scope: "source" } }, source)
    }
    assert.deepEqual((await destination(available)).enum, ["query", "create", "mutation"])
})

test("SQL goal filtering preserves the file and editing restrictions even with a known goal", async () => {
    for (const [engine, target, goal, visible] of [
        ["file", "new", "mutation", false], ["file", "new", "query", true], ["file", "new", "create", true],
        ["sqlite", "edit", "create", false], ["file", "edit", "query", true],
    ] as const) {
        const tools = registry(engine, target)
        const offered = tools.forStep()
        const excludedByGoal = filterByGoal(offered, { goal, requirements: [{ requirement: "one" }] })
        assert.equal(!!offered.propose_sql, visible)
        assert.equal(excludedByGoal.has("propose_sql"), !visible)
        if (visible) {
            const scoped = await destination(offered)
            assert.deepEqual(scoped.enum, [goal])
            assert.doesNotMatch(scoped.description!, /mutation/)
        } else {
            const decision = await modelDecision({}, { tools: offered, excludedByGoal }, "native")
            const input = { sourceId, destination: goal, sql: "SELECT id FROM sample" }
            assert.throws(() => decision.calls([{ toolName: "propose_sql", input }]),
                error => rejectionFeedback(error)?.[0]?.code === "destination")
            assert.equal(tools.run("propose_sql", input).ok, false)
        }
    }
})

test("replanning clears dictionary targets but retains protected and committed workspace goals", () => {
    for (const [goal, checkpoint, privateContext, retain] of [
        ["edit", false, false, true], ["create", false, false, true], ["query", false, true, true],
        ["query", true, false, true], ["query", false, false, false],
    ] as const) {
        const delivery = { goal, requirements: [{ requirement: "one" }] }
        const turn = { delivery, checkpoint: checkpoint ? {} : undefined, privateContext,
            targets: [], deliveryRequired: true, dictionaryTargets: [] } as unknown as Turn
        replanDelivery(turn)
        assert.equal(turn.dictionaryTargets, undefined)
        assert.equal(turn.delivery, retain ? delivery : undefined)
        assert.equal(turn.deliveryRequired, retain ? true : undefined)
        assert.deepEqual(turn.targets, retain ? [] : undefined)
    }
})
