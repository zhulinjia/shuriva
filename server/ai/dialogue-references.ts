import { TransformIntents } from "./transform-intents.js"
import { randomBytes } from "node:crypto"
import { MAX_DIALOGUE_REF } from "../../shared/assistant-limits.js"
import type { DialogueStatus } from "../../shared/schemas/assistant-trace.js"
import { ServiceError } from "../errors.js"
import { SecretCodec } from "../secrets.js"
import type { Storage } from "../storage.js"
import type { Dialogue } from "./dialogue.js"
import { aiFailure } from "./failure.js"

const capacity = 32 * 1024 * 1024
const purpose = "assistant-dialogue-v1"
type Envelope = { purpose: string; branch: string; session: string; issuer: string; dialogue: Dialogue }
type Result = { status: DialogueStatus; dialogue?: Dialogue }

// Only unusually large histories need server space. Every tab's branch is
// immutable, including when the same earlier turn is continued in two tabs.
class SnapshotStore {
    readonly #storage: Storage
    constructor(storage: Storage) { this.#storage = storage }

    save(session: string, branch: string, sealed: string) {
        const db = this.#storage.db
        db.transaction(() => {
            const now = Date.now()
            db.prepare("DELETE FROM assistant_dialogue_snapshots WHERE session_hash IN (SELECT token_hash FROM sessions WHERE expires_at <= ?)").run(now)
            const saved = db.prepare(`INSERT INTO assistant_dialogue_snapshots(branch, session_hash, encrypted_payload, bytes)
                SELECT ?, token_hash, ?, ? FROM sessions WHERE token_hash = ? AND expires_at > ?`)
                .run(branch, sealed, sealed.length, session, now)
            if (!saved.changes) throw new ServiceError("unauthorized", "登录已失效，请重新登录。")
            db.prepare(`DELETE FROM assistant_dialogue_snapshots WHERE rowid IN (
                SELECT id FROM (SELECT rowid AS id, SUM(bytes) OVER (ORDER BY rowid DESC) AS total
                    FROM assistant_dialogue_snapshots) WHERE total > ?
            )`).run(capacity)
        }).immediate()
    }

    lookup(session: string, branch: string) {
        return this.#storage.db.prepare<[string, string, number], { encrypted_payload: string }>(
            `SELECT encrypted_payload FROM assistant_dialogue_snapshots JOIN sessions ON token_hash=session_hash
             WHERE branch=? AND session_hash=? AND expires_at>?`
        ).get(branch, session, Date.now())?.encrypted_payload
    }
}

// Isolated assistants without application storage share no keys or snapshots.
class MemorySnapshots {
    readonly #data = new Map<string, string>()
    #bytes = 0

    save(_session: string, branch: string, sealed: string) {
        for (const [key, snapshot] of this.#data) {
            if (this.#bytes + sealed.length <= capacity) break
            this.#data.delete(key)
            this.#bytes -= snapshot.length
        }
        this.#data.set(branch, sealed)
        this.#bytes += sealed.length
    }

    lookup(_session: string, branch: string) { return this.#data.get(branch) }
}

/** History proves no authority. Evidence, choices and approvals remain process-local. */
export class DialogueReferences {
    readonly transformIntents = new TransformIntents(capacity)
    readonly #codec: Pick<Storage, "seal" | "open">
    readonly #snapshots: SnapshotStore | MemorySnapshots
    readonly #issuer = randomBytes(16).toString("hex")

    constructor(storage?: Storage) {
        this.#codec = storage ?? new SecretCodec(randomBytes(32))
        this.#snapshots = storage ? new SnapshotStore(storage) : new MemorySnapshots()
    }

    issue(session: string, dialogue: Dialogue) {
        if (!session) throw aiFailure("ai_source_scope_changed")
        const branch = randomBytes(32).toString("base64url")
        const sealed = this.#codec.seal({ purpose, branch, session, issuer: this.#issuer, dialogue } satisfies Envelope)
        if (sealed.length + 2 <= MAX_DIALOGUE_REF) return "s." + sealed
        if (sealed.length > capacity) throw aiFailure("ai_context_too_large")
        this.#snapshots.save(session, branch, sealed)
        return "d." + branch
    }

    read(session: string, ref: string): Result {
        if (!session || ref.length > MAX_DIALOGUE_REF) return { status: "invalid" }
        const branch = /^d\.[a-zA-Z0-9_-]{43}$/.test(ref) ? ref.slice(2) : undefined
        if (!branch && !ref.startsWith("s.")) return { status: "invalid" }
        const sealed = branch ? this.#snapshots.lookup(session, branch) : ref.slice(2)
        if (!sealed) return { status: "snapshot_missing" }
        let saved: Envelope
        try {
            // Only the application issues authenticated envelopes with this purpose.
            saved = this.#codec.open(sealed) as Envelope
        } catch { return { status: "invalid" } }
        if (saved?.purpose !== purpose || saved.dialogue?.type !== "dialogue" ||
            (branch && saved.branch !== branch)) return { status: "invalid" }
        if (saved.session !== session) return { status: "session_changed" }
        const dialogue = saved.dialogue
        if (saved.issuer === this.#issuer) return { status: "restored", dialogue }
        // Pending private edits are transient, even when the user can resume the conversation.
        delete dialogue.pending
        delete dialogue.transformQueue
        return { status: "restarted", dialogue }
    }
}
