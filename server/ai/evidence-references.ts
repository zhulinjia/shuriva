import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import { aiFailure } from "./failure.js"
import type { GenerationTarget } from "./generation-sources.js"
import type { PendingDisplay } from "./display-edit.js"
import { MAX_DIALOGUE_REF } from "../../shared/assistant-limits.js"
import type { Dialogue } from "./dialogue.js"

export type EvidenceSelection = {
    type: "object" | "page"
    sourceIds: string[]
    fingerprint: string
    target?: GenerationTarget
    page?: { tool: "list_datasets" | "describe_dataset"; args: unknown }
    ref?: string
}

export type FilterChoice = { anchor: string; digest: string; previous?: readonly string[] }

type Reference = EvidenceSelection | Dialogue | {
    type: "choices"; digest: string; scope: string; question?: string; editing?: boolean; display?: PendingDisplay
    filter?: FilterChoice
}

const LIFETIME_MS = 15 * 60_000
const NONCE_BYTES = 12
const TAG_BYTES = 16

/** A reference is local to one application and one session. Resolving it never grants access. */
export class EvidenceReferences {
    readonly #key = randomBytes(32)

    issue(session: string, selection: Reference): string {
        if (!session) throw aiFailure("ai_source_scope_changed")
        const nonce = randomBytes(NONCE_BYTES)
        const cipher = createCipheriv("aes-256-gcm", this.#key, nonce)
        cipher.setAAD(Buffer.from(session))
        // Conversation text has no capabilities. Only evidence and interactive
        // controls expire on a timer. All references remain session-bound.
        const data = cipher.update(JSON.stringify({ selection, expires: selection.type === "dialogue" ? undefined : Date.now() + LIFETIME_MS }))
        return Buffer.concat([nonce, data, cipher.final(), cipher.getAuthTag()]).toString("base64url")
    }

    read(session: string, ref: string, type: "choices"): Extract<Reference, { type: "choices" }>
    read(session: string, ref: string, type: "dialogue"): Dialogue
    read(session: string, ref: string, type: EvidenceSelection["type"]): EvidenceSelection
    read(session: string, ref: string, type: Reference["type"]): Reference {
        try {
            if (!session || ref.length > (type === "dialogue" ? MAX_DIALOGUE_REF : 16_384)) throw aiFailure("ai_source_scope_changed")
            const buffer = Buffer.from(ref, "base64url")
            if (buffer.toString("base64url") !== ref || buffer.length <= NONCE_BYTES + TAG_BYTES) throw aiFailure("ai_source_scope_changed")
            const decipher = createDecipheriv("aes-256-gcm", this.#key, buffer.subarray(0, NONCE_BYTES))
            decipher.setAAD(Buffer.from(session))
            decipher.setAuthTag(buffer.subarray(-TAG_BYTES))
            const data = decipher.update(buffer.subarray(NONCE_BYTES, -TAG_BYTES))
            // Only this instance can produce authenticated content, and parsing follows the authentication check.
            const { selection, expires } = JSON.parse(Buffer.concat([data, decipher.final()]).toString("utf8")) as {
                selection: Reference
                expires: number
            }
            if (selection.type === type && (type === "dialogue" || Date.now() < expires)) return selection
        } catch {
            // Treat invalid, expired and revoked references identically.
        }
        throw aiFailure("ai_source_scope_changed")
    }
}
