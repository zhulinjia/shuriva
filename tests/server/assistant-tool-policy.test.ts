import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { asSchema, type ToolSet } from "ai"
import { z } from "zod"
import { checkDestination, replanDelivery } from "../../server/ai/delivery-goal.js"
import { modelDecision } from "../../server/ai/model-decision.js"
import type { Delivery } from "../../server/ai/schemas/delivery.js"
import { filterByGoal } from "../../server/ai/tool-policy.js"
import { recallTools } from "../../server/ai/tools/planning.js"
import { isReadTool, metadataRead, TurnReads } from "../../server/ai/turn-reads.js"
import { TurnResults } from "../../server/ai/turn-results.js"
import type { Turn } from "../../server/ai/turn-state.js"
import { rejectionFeedback } from "../../server/ai/validation-feedback.js"
import { WorkspaceTools } from "../../server/ai/workspace-tools.js"

const tool = { inputSchema: z.strictObject({}) }

test("B05 B07 B08 all adapters expose serial recall without relaxing declaration or tool scope", async () => {
    const tools = { ...recallTools, describe_workspace: tool, plan_workspace: tool }
    const delivery = { goal: "edit", requirements: [{ requirement: "调整" }] }
    const refs = { refs: ["r2"] }
    for (const protocol of ["native", "catalog", "structured"] as const) {
        const decision = await modelDecision({}, {
            tools, declareDelivery: true, finishMode: "normal", allowBatch: true,
        }, protocol)
        const submit = (name: string, args: object) => {
            if (protocol === "native") return decision.calls([{ toolName: name, input: args }])
            if (protocol === "structured") return decision.structured({ kind: "call", tool: name, argsJson: JSON.stringify(args) })
            return decision.calls([{ toolName: "assistant_step", input: { kind: "call", tool: name, args } }])
        }
        const catalog = protocol === "native" ? undefined : JSON.parse(decision.prompt).toolCatalog as
            { name: string; parameters: { required?: string[] } }[]
        for (const name of Object.keys(tools)) {
            const schema = catalog ? catalog.find(t => t.name === name)?.parameters
                : await asSchema(decision.tools[name]!.inputSchema).jsonSchema
            assert.ok(schema)
            assert.equal(!!schema.required?.includes("delivery"), name === "plan_workspace")
        }
        assert.deepEqual(submit("recall_results", refs), { kind: "call", tool: "recall_results", args: refs })
        assert.deepEqual(submit("recall_results", { ...refs, delivery }), { kind: "call", tool: "recall_results", args: { ...refs, delivery } })
        assert.throws(() => submit("plan_workspace", {}))
        assert.equal(submit("plan_workspace", { delivery }).kind, "call")
        for (const name of ["unknown_tool", "apply_field_dictionary", "plan_transform"]) {
            assert.throws(() => submit(name, { delivery }), error => rejectionFeedback(error)?.[0]?.code === "unavailable_tool")
        }
        if (protocol === "native") {
            assert.match(String(decision.tools.recall_results!.description), /单独调用/)
            assert.throws(() => decision.calls([{ toolName: "describe_workspace", input: {} },
                { toolName: "recall_results", input: refs }]), error => rejectionFeedback(error)?.[0]?.batch?.executed === false)
        }
    }
})

test("a serial step preserves task paging, deferred recall and cache reuse", async () => {
    const name = "read_task_progress"
    const tools = { [name]: tool, describe_workspace: tool }
    const options = { tools, declareDelivery: true, finishMode: "normal" as const }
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
        ["create", 2, "create", true, false],
        ["edit", 1, undefined, true, false],
        ["query", 1, "query", false, false],
        ["mutation", 1, "mutation", false, false],
        ["dictionary", 1, undefined, false, true],
        ["answer", 1, undefined, false, false],
    ] as const) {
        const delivery: Delivery = { goal, requirements: Array.from({ length: count }, (_, i) =>
            ({ requirement: String(i) })) }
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

test("C13–14 exploration exposes authorized alternatives, execution still needs a revised goal", async () => {
    for (const goal of ["answer", "query"] as const) {
        for (const target of ["new", "edit"] as const) {
            const offered = { ...registry("sqlite", target).forStep(), plan_workspace: tool, inspect_field: tool }
            const delivery = { goal, requirements: [{ requirement: "one" }] }
            const excluded = filterByGoal(offered, delivery, true)
            assert.ok(offered.plan_workspace && offered.inspect_field)
            assert.deepEqual((await destination(offered)).enum, target === "new" ? ["query", "create"] : ["query"])
            assert.ok(!excluded.has("propose_sql"))
            for (const [tool, args] of [["propose_workspace", { mode: "operations" }], ["propose_sql", { destination: "mutation" }]] as const)
                assert.throws(() => checkDestination({ delivery } as Turn, { kind: "call", tool, args }),
                    error => rejectionFeedback(error)?.[0]?.code === "destination")
        }
    }
})

test("replanning discards unverified targets without turning an earlier read into write authority", () => {
    for (const [goal, checkpoint, privateContext] of [
        ["edit", false, false], ["create", false, false], ["query", false, true],
        ["query", true, false], ["query", false, false], ["answer", false, false],
    ] as const) {
        const delivery = { goal, requirements: [{ requirement: "one" }] }
        const turn = { delivery, checkpoint: checkpoint ? { targets: [] } : undefined, privateContext,
            targets: [], deliveryRequired: true } as unknown as Turn
        replanDelivery(turn)
        assert.equal(turn.delivery, delivery)
        assert.equal(turn.deliveryRequired, true)
        assert.deepEqual(turn.targets, checkpoint ? [] : undefined)
    }
})
