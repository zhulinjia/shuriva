// Explicitly authorized paid acceptance only. The default matrix CLI remains offline.
import assert from "node:assert/strict"
import { parseArgs } from "node:util"
import { readConfiguration } from "../dist-server/server/ai/config-store.js"
import { ConfiguredWorkspaceModel } from "../dist-server/server/ai/provider.js"
import { selectConfig } from "../dist-server/server/ai/settings-policy.js"
import { readInstanceConfiguration } from "../dist-server/server/operations/read-instance.js"
import { traceEventSchema } from "../dist-server/shared/schemas/assistant-trace.js"
import { verifyTaskResults } from "./verify-task-results.mjs"

function target(directory, requested) {
    const settings = () => readInstanceConfiguration(directory, readConfiguration)
    const state = settings()
    const ids = Object.keys(state.profiles).filter(id => state.profiles[id].provider === "deepseek")
    const serviceId = requested ?? (ids.length === 1 ? ids[0] : state.activeServiceId)
    assert.ok(ids.includes(serviceId), "Specify the DeepSeek profile with --service-id")
    const aiModel = { provider: "deepseek", modelId: "deepseek-flash", serviceId, serviceRevision: state.profiles[serviceId].revision }
    const config = selectConfig(state, aiModel)
    assert.ok(new URL(config.baseUrl).origin === "https://api.deepseek.com", "Official DeepSeek endpoint required")
    const model = new ConfiguredWorkspaceModel(config)
    const check = () => {
        const live = selectConfig(settings(), aiModel)
        assert.ok(live.baseUrl === config.baseUrl && live.apiKey === config.apiKey, "The selected service changed")
    }
    const delegate = name => (context, options) => {
        check()
        return model[name](context, options)
    }
    const guarded = { modelId: model.modelId, request: delegate("request"), planEdit: delegate("planEdit") }
    return { aiModel, selectModel: () => guarded }
}

// Keep missing provider counters unknown, including failed requests. Neither
// local quota estimates nor SDK callback observers are added to trace totals.
function usage(requests) {
    const sum = key => requests.length && requests.every(r => Number.isSafeInteger(r[key]))
        ? requests.reduce((total, r) => total + r[key], 0) : null
    return {
        calls: requests.length, bytes: sum("bytes"), toolBytes: sum("toolBytes"), systemBytes: sum("systemBytes"),
        contextBytes: sum("contextBytes"), inputTokens: sum("inputTokens"), outputTokens: sum("outputTokens"),
        cacheReadTokens: sum("cacheReadTokens"), noCacheTokens: sum("noCacheTokens"),
        reportedCalls: requests.filter(r => r.inputTokens !== undefined).length,
        reportedInput: requests.reduce((total, r) => total + (r.inputTokens ?? 0), 0),
    }
}

function report(record) {
    console.log(JSON.stringify(record))
}

async function verify(values) {
    assert.ok(values["confirm-paid"] && values["config-dir"], "Requires explicit --confirm-paid and --config-dir")
    const bins = { sqlite: undefined, postgresql: values["pg-bin"], mysql: values["mysql-bin"] }
    const engines = values.engine === "all" ? Object.keys(bins) : [values.engine]
    const variants = values.variant === "both" ? ["A", "B"] : [values.variant]
    assert.ok(engines.every(key => key === "sqlite" || (Object.hasOwn(bins, key) && bins[key])), "Specify engine and temporary database bin directory")
    assert.ok(variants.every(key => key === "A" || key === "B"), "Specify --variant=A, B or both")
    const selected = target(values["config-dir"], values["service-id"])
    const total = []
    for (const engine of engines) for (const variant of variants) {
        const rounds = []
        let failed = false
        try {
            await verifyTaskResults({ engine, variant, bin: bins[engine], ...selected,
                onRound({ requests, ...result }) {
                    const events = requests.map(request => traceEventSchema.parse(request))
                    rounds.push(events)
                    if (result.sample !== "passed") failed = true
                    report({ engine, variant, ...result, ...usage(events), requests: events })
                },
            })
        } catch (error) {
            failed = true
            // No provider content, SQL text, credentials or assertion operands in logs.
            const reason = String(error.reason ?? error.code ?? "")
            report({ engine, variant, failed: true,
                reason: /^(?:ai_[a-z_]+|ERR_ASSERTION|[A-Z_]{2,40})$/.test(reason) ? reason : "verification_error" })
        }
        if (failed) process.exitCode = 1
        report({ engine, variant, passed: !failed, rounds: rounds.length, ...usage(rounds.flat()) })
        total.push(...rounds)
    }
    report({ groups: engines.length * variants.length, rounds: total.length, ...usage(total.flat()) })
}

if (import.meta.main) {
    const { values } = parseArgs({ options: {
        "confirm-paid": { type: "boolean" }, "config-dir": { type: "string" }, "service-id": { type: "string" },
        "pg-bin": { type: "string" }, "mysql-bin": { type: "string" }, engine: { type: "string" }, variant: { type: "string" },
    } })
    try {
        await verify(values)
    } catch {
        console.error("Check --confirm-paid, --config-dir, --engine, --variant, bin directories and the enabled official DeepSeek Flash profile.")
        process.exitCode = 1
    }
}
