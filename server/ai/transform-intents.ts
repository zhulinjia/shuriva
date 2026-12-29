import { randomBytes } from "node:crypto"
import type { TransformCandidate } from "../../shared/schemas/transform-edit.js"
import type { TransformLookup } from "../../shared/schemas/transform-lookup.js"
import { transformDigest } from "../workspaces/transform-store.js"

type Intent = {
    ref: string
    binding: string
    requirement: string
    digest: string
    expires: number
    bytes: number
}

// A sealed dialogue carries only random references. Keep the projected
// requirements local to its issuing assistant and expire them independently
// from the longer chat history. No candidate, observation or runtime output
// is retained here. A matching saved binding is required to use any hint.
export class TransformIntents {
    readonly #entries = new Map<string, Intent>()
    #bytes = 0

    constructor(private readonly capacity: number) {}

    private trim(bytes = 0) {
        for (const [ref, entry] of this.#entries) {
            if (entry.expires > performance.now() && bytes + this.#bytes <= this.capacity) break
            this.#entries.delete(ref)
            this.#bytes -= entry.bytes
        }
    }

    read(refs: string[]) {
        this.trim()
        const current = new Map<string, Intent>()
        for (const ref of refs) {
            const entry = this.#entries.get(ref)
            if (entry) current.set(entry.binding, entry)
        }
        return current
    }

    private commit(entry: Intent) {
        // Candidate approval and preview prove neither a save nor its intent.
        // A rolled back transaction must never displace an earlier receipt.
        if (this.#entries.has(entry.ref) || entry.bytes > this.capacity) return
        this.trim(entry.bytes)
        this.#entries.set(entry.ref, entry)
        this.#bytes += entry.bytes
    }

    remember(binding: string, requirement: string, candidate: TransformCandidate, dictionary?: TransformLookup) {
        const ref = randomBytes(24).toString("base64url")
        const digest = transformDigest(candidate.spec, candidate.source, dictionary)
        const bytes = Buffer.byteLength(JSON.stringify({ ref, binding, requirement, digest }))
        let current = digest
        return {
            ref,
            repaired(next: TransformCandidate) {
                current = transformDigest(next.spec, next.source, dictionary)
            },
            committed: () => this.commit({ ref, binding, requirement, digest: current, bytes,
                expires: performance.now() + 15 * 60_000 }),
        }
    }
}
