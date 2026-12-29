import RELEASE_SYNC from "@jitl/quickjs-wasmfile-release-sync"
import {
    newQuickJSWASMModuleFromVariant, newVariant, Scope, type QuickJSContext, type QuickJSRuntime, type QuickJSWASMModule,
} from "quickjs-emscripten-core"
import { transformLimits, transformSourceSchema } from "@shared/schemas/browser-transform"
import { validTransformValue, type TransformValue } from "@shared/transform-result"
import { prepareEntry } from "./entry"
import { guestEnvironment } from "./engine-bridge"
import { internationalize } from "./intl"
import { failure, inputSize, outputSize, type SandboxJob, type SandboxReply, validJob, validReply } from "./protocol"

const executionMs = 500
const guestMemory = 16 * 1024 * 1024
const guestStack = 512 * 1024
const script = { type: "global", strict: true } as const
// Eval is the guest compiler used by evalCode. The bridge removes its global
// entry points. Promise supplies the prototypes needed to reject async functions.
const intrinsics = { BaseObjects: true, Eval: true, JSON: true, RegExp: true, Promise: true,
    BigInt: true, MapSet: true, StringNormalize: true }

function compile(ctx: QuickJSContext, source: string): SandboxReply {
    const parsed = ctx.evalCode(source, "transform.js", { ...script, compileOnly: true })
    if (parsed.error) {
        parsed.error.dispose()
        return failure("syntax_invalid")
    }
    parsed.value.dispose()
    return { ok: true, values: [] }
}

// Bootstrap captures the private, scalar-only Intl adapter before loading
// candidate code. The candidate receives neither the adapter nor its handles.
function invoke(runtime: QuickJSRuntime, job: SandboxJob, program: string, index: number,
    environment: ReturnType<typeof guestEnvironment>): SandboxReply {
    return Scope.withScope((scope) => {
        const ctx = scope.manage(runtime.newContext({ intrinsics: { ...intrinsics, Date: environment.standard } }))
        if (job.checkOnly) return compile(ctx, program)
        const page = job.scope === "page"
        if (environment.standard) {
            const intl = scope.manage(ctx.newFunction("", request => {
                if (!request || ctx.typeof(request) !== "string") return ctx.undefined
                const reply = internationalize(ctx.getString(request))
                return reply === undefined ? ctx.undefined : ctx.newString(reply)
            }))
            ctx.setProp(ctx.global, "__intl", intl)
        }
        const bridge = ctx.evalCode(environment.bridge, "bridge.js", script)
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
        const lookup = job.lookup
        const entries = lookup && (page ? lookup.entries :
            lookup.entries.filter(entry => entry.value === job.inputs[index]![lookup.field]))
        const called = ctx.callFunction(bridge.value, ctx.undefined, loaded.value, scope.manage(ctx.newString(JSON.stringify(input))),
            entries ? scope.manage(ctx.newString(JSON.stringify(entries))) : ctx.undefined)
        if (called.error) {
            called.error.dispose()
            return failure("runtime_error")
        }
        const result = scope.manage(called.value)
        if (ctx.typeof(result) !== "string") return failure(ctx.eq(result, ctx.true) ? "limit" : "contract_invalid")
        // Only the bridge's bounded encoding of inert display values crosses Wasm.
        const decoded: unknown = JSON.parse(ctx.getString(result))
        const values = page ? decoded : [decoded]
        if (!Array.isArray(values) || values.length !== (page ? job.inputs.length : 1)
            || !values.every(value => validTransformValue(value, job.output))) {
            return failure("contract_invalid")
        }
        return { ok: true as const, values }
    })
}

function execute(module: QuickJSWASMModule, job: SandboxJob, batchDeadline: number, partitions: number): SandboxReply {
    if (!transformSourceSchema.safeParse(job.source).success || inputSize(job.inputs) > transformLimits.inputBytes) return failure("limit")
    if (!validJob(job)) return failure("contract_invalid")
    const deadline = Math.min(performance.now() + executionMs, batchDeadline)
    const entry = prepareEntry(job.source)
    if ("error" in entry) {
        return failure(job.checkOnly || entry.error === "syntax_invalid" ? entry.error : "contract_invalid")
    }
    const expired = () => performance.now() >= deadline
    const environment = guestEnvironment(entry.program, job.scope === "page")
    const values: TransformValue[] = []
    let remaining = transformLimits.outputBytes - 1
    const count = job.scope === "page" || job.checkOnly ? 1 : job.inputs.length
    // The batch owns just the allocator and watchdog. Each invocation destroys
    // its context, handles and globals. Never drain a guest's asynchronous queue.
    // Partitioning cannot grant more aggregate guest memory. Pages stay intact.
    const memoryLimitBytes = Math.floor(guestMemory / partitions)
    const runtime = module.newRuntime({ memoryLimitBytes, maxStackSizeBytes: guestStack, interruptHandler: expired })
    try {
        runtime.removeModuleLoader()
        for (let index = 0; index < count; index++) {
            if (expired()) return failure("limit")
            const result = invoke(runtime, job, entry.program, index, environment)
            if (expired()) return failure("limit")
            if (!result.ok) return result
            if (runtime.hasPendingJob()) return failure("contract_invalid")
            for (const value of result.values) {
                remaining -= outputSize(value)
                if (remaining < 0) return failure("limit")
                values.push(value)
            }
        }
    } finally {
        runtime.dispose()
    }
    return validReply({ ok: true, values }, job)
}

export async function loadEngine(bytes: ArrayBuffer | WebAssembly.Module): Promise<(job: SandboxJob, deadline: number, partitions: number) => SandboxReply> {
    if (typeof self === "undefined" || typeof document !== "undefined" || !("importScripts" in self)) {
        throw new Error("Dedicated Worker required")
    }
    const asset = bytes instanceof ArrayBuffer ? { wasmBinary: bytes } : { wasmModule: bytes }
    const module = await newQuickJSWASMModuleFromVariant(newVariant(RELEASE_SYNC, asset))
    return (job, deadline, partitions) => {
        try {
            return execute(module, job, deadline, partitions)
        } catch {
            return failure("runtime_error")
        }
    }
}
