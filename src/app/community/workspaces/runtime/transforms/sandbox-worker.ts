import { transformWorkerPolicy } from "@shared/transform-csp"
import { transformLimits } from "@shared/schemas/browser-transform"
import { loadEngine } from "./engine"
import { failure, validJob, validReply, type SandboxJob } from "./protocol"

const port = self as unknown as {
    onmessage: ((event: MessageEvent<ArrayBuffer | WebAssembly.Module | { job: SandboxJob; count: number; deadline: number }>) => void) | null
    postMessage(value: unknown): void
}

// A HEAD response alone cannot attest to the policy enforced on this Worker.
// A data URL probes connect-src without contacting a server or using any business input.
function isolated() {
    return new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 500)
        self.addEventListener("securitypolicyviolation", (event) => {
            clearTimeout(timer)
            resolve(event.disposition === "enforce" && event.effectiveDirective === "connect-src"
                && event.originalPolicy.trim() === transformWorkerPolicy)
        }, { once: true })
        void fetch("data:,csp").then(() => resolve(false), () => undefined)
    })
}

// Reuse only compiled Wasm, never the instance, memory, JS globals or input.
port.onmessage = async ({ data }) => {
    port.onmessage = null
    try {
        if (!(data instanceof ArrayBuffer || data instanceof WebAssembly.Module) || !await isolated()) throw new Error()
        const module = data instanceof ArrayBuffer ? await WebAssembly.compile(data) : data
        port.onmessage = async ({ data: message }) => {
            try {
                if (message instanceof ArrayBuffer || message instanceof WebAssembly.Module) throw new Error()
                const { job, count, deadline } = message
                if (!validJob(job) || (count !== 1 && count !== 2) || !Number.isFinite(deadline)) {
                    port.postMessage(failure("contract_invalid"))
                    return
                }
                const execute = await loadEngine(module)
                const result = execute(job, deadline - performance.timeOrigin)
                port.postMessage(validReply(result, job, transformLimits.outputBytes / count))
            } catch {
                port.postMessage(failure("runtime_error"))
            }
        }
        port.postMessage(data instanceof ArrayBuffer ? module : "ready")
    } catch {
        port.postMessage(failure("unavailable"))
    }
}
