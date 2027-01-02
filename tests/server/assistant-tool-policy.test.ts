import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { asSchema, type ToolSet } from "ai"
import { z } from "zod"
import { checkDestination, prepareOperation } from "../../server/ai/delivery-goal.js"
import { materializeRequest } from "../../server/ai/schemas/workspace-request.js"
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

test("B05 B07 B08 all adapters expose serial recall without widening tool scope", async () => {
    const tools = { ...recallTools, describe_workspace: tool, inspect_field: tool }
    const refs = { refs: ["r2"] }
    for (const protocol of ["native", "catalog", "structured"] as const) {
        const decision = await modelDecision({}, {
            tools, finishMode: "normal", allowBatch: true,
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
            assert.ok(!schema.required?.includes("delivery"))
        }
        assert.deepEqual(submit("recall_results", refs), { kind: "call", tool: "recall_results", args: refs })
        assert.equal(submit("inspect_field", {}).kind, "call")
        for (const name of ["unknown_tool", "apply_field_dictionary", "plan_transform", "plan_workspace", "replan"]) {
            assert.throws(() => submit(name, {}), error => rejectionFeedback(error)?.[0]?.code === "unavailable_tool")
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
    const options = { tools, finishMode: "normal" as const }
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
    const available: ToolSet = { ...registry("sqlite").forStep(), plan_transform: tool, inspect_field: tool, check_workspace: tool }
    const before = await destination(available)
    assert.deepEqual(before.enum, ["query", "mutation"])
    for (const [goal, allowedSql, workspace, source] of [
        ["create", undefined, true, false], ["edit", undefined, true, false],
        ["query", "query", false, false], ["mutation", "mutation", false, false],
        ["dictionary", undefined, false, true],
    ] as const) {
        const delivery: Delivery = { goal }
        const offered = { ...available }
        const excluded = filterByGoal(offered, delivery)
        assert.equal(!!offered.propose_sql, !!allowedSql)
        if (allowedSql) assert.deepEqual((await destination(offered)).enum, [allowedSql])
        assert.equal(!!offered.plan_transform, workspace)
        assert.equal(!!offered.check_workspace, workspace)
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
        check("plan_transform", {}, workspace)
        check("inspect_field", {}, workspace)
        check("inspect_field", { correction: { scope: "source" } }, source)
    }
    assert.deepEqual((await destination(available)).enum, ["query", "mutation"])
})

test("SQL goal filtering preserves the file and editing restrictions even with a known goal", async () => {
    for (const [engine, target, goal, visible] of [
        ["file", "new", "mutation", false], ["file", "new", "query", true], ["file", "new", "create", false],
        ["sqlite", "edit", "create", false], ["file", "edit", "query", true],
    ] as const) {
        const tools = registry(engine, target)
        const offered = tools.forStep()
        const excludedByGoal = filterByGoal(offered, { goal })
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

test("read-only discovery sets no goal and stale declarations cannot change authorization", () => {
    const turn = { context: {}, options: {} } as Turn
    for (const tool of ["list_datasets", "describe_dataset", "check_workspace", "validate_query"]) {
        prepareOperation(turn, { kind: "call", tool, args: {} })
        assert.equal(turn.delivery, undefined)
        for (const key of ["delivery", "targets", "allOrNothing"]) {
            assert.throws(() => prepareOperation(turn, { kind: "call", tool, args: { [key]: "private-value" } }), error => {
                const feedback = rejectionFeedback(error)
                assert.deepEqual(feedback?.[0]?.path, [key])
                assert.doesNotMatch(JSON.stringify(feedback), /private-value/)
                return true
            })
            assert.equal(turn.delivery, undefined)
        }
    }
})

test("atomic submission follows the actual operation and cannot be relaxed by omission", () => {
    const turn = { context: {}, options: {} } as Turn
    const request = materializeRequest({ create: {} })
    assert.ok(request.args)
    const submit = (args: object) => prepareOperation(turn, { kind: "call", tool: "propose_workspace", args: { ...request.args, ...args } })
    assert.throws(() => submit({ allOrNothing: false }))
    assert.equal(turn.delivery, undefined)
    assert.deepEqual(submit({ allOrNothing: true }).args, request.args)
    submit({})
    assert.deepEqual(turn.delivery, { goal: "create", allOrNothing: true })
})