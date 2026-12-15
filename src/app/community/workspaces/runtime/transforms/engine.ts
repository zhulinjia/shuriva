import RELEASE_SYNC from "@jitl/quickjs-wasmfile-release-sync"
import {
    newQuickJSWASMModuleFromVariant, newVariant, Scope, type QuickJSContext, type QuickJSRuntime, type QuickJSWASMModule,
} from "quickjs-emscripten-core"
import { transformLimits, transformSourceSchema } from "@shared/schemas/browser-transform"
import { prepareEntry } from "./entry"
import { pageBridge, scalarBridge } from "./engine-bridge"
import { failure, inputSize, measure, type SandboxJob, type SandboxReply, validJob, validReply } from "./protocol"

const executionMs = 500
const guestMemory = 16 * 1024 * 1024
const guestStack = 512 * 1024
const script = { type: "global", strict: true } as const
// Eval is the guest compiler used by evalCode. The bridge removes its global
// entry points. Promise supplies the prototypes needed to reject async functions.
const intrinsics = { BaseObjects: true, Eval: true, JSON: true, RegExp: true, Promise: true }

function compile(ctx: QuickJSContext, source: string): SandboxReply {
    const parsed = ctx.evalCode(source, "transform.js", { ...script, compileOnly: true })
    if (parsed.error) {
        parsed.error.dispose()
        return failure("syntax_invalid")
    }
    parsed.value.dispose()
    return { ok: true, values: [] }
}

// The bridge runs as a separate guest script. It captures trusted intrinsics
// before the candidate can mutate globals and never receives a host callback.
function invoke(runtime: QuickJSRuntime, job: SandboxJob, program: string, index: number): SandboxReply {
    return Scope.withScope((scope) => {
        const ctx = scope.manage(runtime.newContext({ intrinsics }))
        if (job.checkOnly) return compile(ctx, program)
        const page = job.scope === "page"
        const bridge = ctx.evalCode(page ? pageBridge : scalarBridge, "bridge.js", script)
        if (bridge.error) {
            bridge.error.dispose()
            return failure("unavailable")
        }
        scope.manage(bridge.value)
        const loaded = ctx.evalCode(program, "transform.js", script)
        if (loaded.error) {
            loaded.error.dispose()
            return failure("runtime_error")
        }
        scope.manage(loaded.value)
        if (runtime.hasPendingJob()) return failure("contract_invalid")
        const input = page ? job.inputs : job.scope === "value" ? Object.values(job.inputs[index]!)[0] : job.inputs[index]
        const called = ctx.callFunction(bridge.value, ctx.undefined, loaded.value, scope.manage(ctx.newString(JSON.stringify(input))))
        if (called.error) {
            called.error.dispose()
            return failure("runtime_error")
        }
        const result = scope.manage(called.value)
        if (ctx.typeof(result) !== "string") return failure(ctx.eq(result, ctx.true) ? "limit" : "contract_invalid")
        // Only the guest bridge's bounded scalar encoding crosses the Wasm boundary.
        const decoded: unknown = JSON.parse(ctx.getString(result))
        const values = page ? decoded : [decoded]
        if (!Array.isArray(values) || values.length !== (page ? job.inputs.length : 1)
            || !values.every((value) => value === null || typeof value === (job.output === "number" ? "number" : "string"))) {
            return failure("contract_invalid")
        }
        return { ok: true as const, values }
    })
}

function execute(module: QuickJSWASMModule, job: SandboxJob, batchDeadline: number): SandboxReply {
    if (!transformSourceSchema.safeParse(job.source).success || inputSize(job.inputs) > transformLimits.inputBytes) return failure("limit")
    if (!validJob(job)) return failure("contract_invalid")
    const deadline = Math.min(performance.now() + executionMs, batchDeadline)
    const entry = prepareEntry(job.source)
    if ("error" in entry) {
        return failure(job.checkOnly || entry.error === "syntax_invalid" ? entry.error : "contract_invalid")
    }
    const expired = () => performance.now() >= deadline
    const values: (string | number | null)[] = []
    let remaining: number = transformLimits.outputBytes
    const count = job.scope === "page" || job.checkOnly ? 1 : job.inputs.length
    // The batch owns just the allocator and watchdog. Each invocation destroys
    // its context, handles and globals. Never drain a guest's asynchronous queue.
    // Value and row jobs may be split across two independent Workers. A page is never partitioned.
    const memoryLimitBytes = job.scope === "page" ? guestMemory : guestMemory / 2
    const runtime = module.newRuntime({ memoryLimitBytes, maxStackSizeBytes: guestStack, interruptHandler: expired })
    try {
        runtime.removeModuleLoader()
        for (let index = 0; index < count; index++) {
            if (expired()) return failure("limit")
            const result = invoke(runtime, job, entry.program, index)
            if (expired()) return failure("limit")
            if (!result.ok) return result
            if (runtime.hasPendingJob()) return failure("contract_invalid")
            for (const value of result.values) {
                remaining -= 4 + measure(value, transformLimits.textBytes)
                if (remaining < 0) return failure("limit")
                values.push(value)
            }
        }
    } finally {
        runtime.dispose()
    }
    return validReply({ ok: true, values }, job)
}

export async function loadEngine(bytes: ArrayBuffer | WebAssembly.Module): Promise<(job: SandboxJob, deadline: number) => SandboxReply> {
    if (typeof self === "undefined" || typeof document !== "undefined" || !("importScripts" in self)) {
        throw new Error("Dedicated Worker required")
    }
    const asset = bytes instanceof ArrayBuffer ? { wasmBinary: bytes } : { wasmModule: bytes }
    const module = await newQuickJSWASMModuleFromVariant(newVariant(RELEASE_SYNC, asset))
    return (job, deadline) => {
        try {
            return execute(module, job, deadline)
        } catch {
            return failure("runtime_error")
        }
    }
}
