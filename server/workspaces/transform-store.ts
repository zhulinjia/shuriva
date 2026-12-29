import { createHash, randomUUID } from "node:crypto"
import type Database from "better-sqlite3"
import { TRANSFORM_PROTOCOL, transformSpec, type TransformBinding, type TransformSpec } from "../../shared/schemas/browser-transform.js"
import type { Storage } from "../storage.js"
import { ServiceError } from "../errors.js"
import { sealedTransformSchema } from "./schemas/transform-source.js"
import type { TransformLookup } from "../../shared/schemas/transform-lookup.js"

export function installTransformStorage(db: Database.Database) {
    db.exec(`
        CREATE TABLE workspace_transform_sources (
            workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
            binding_id TEXT NOT NULL, digest TEXT NOT NULL, payload TEXT NOT NULL,
            PRIMARY KEY (workspace_id, binding_id, digest)
        ) WITHOUT ROWID;
        CREATE TABLE workspace_transform_state (
            workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
            binding_id TEXT NOT NULL, digest TEXT NOT NULL, epoch TEXT NOT NULL, paused INTEGER NOT NULL CHECK (paused IN (0,1)),
            PRIMARY KEY (workspace_id, binding_id)
        ) WITHOUT ROWID;
    `)
}

export function transformDigest(spec: TransformSpec, source: string, dictionary?: TransformLookup) {
    if (!!spec.lookup !== !!dictionary) unavailable()
    const payload = ["quickjs-sync", TRANSFORM_PROTOCOL, transformSpec(spec), source, ...(dictionary ? [dictionary] : [])]
    return createHash("sha256").update(JSON.stringify(payload)).digest("base64url")
}

type Activation = { epoch: string; digest: string; paused: number }
function unavailable(): never {
    throw new ServiceError("conflict", "此组件的脚本配置不可用。", "workspace_transform_unavailable")
}

// Only WorkspaceStore write transactions may change configuration and activation.
// An old snapshot can retrieve its own sealed source but never a historical grant.
export class TransformStore {
    constructor(private readonly storage: Pick<Storage, "db" | "open" | "seal" | "fingerprint">) {}

    get instanceId() { return this.storage.fingerprint("browser-transform-instance/v1") }

    state(workspaceId: string, bindingId: string) {
        return this.storage.db.prepare<[string, string], Activation>(`
            SELECT epoch, digest, paused FROM workspace_transform_state WHERE workspace_id = ? AND binding_id = ?
        `).get(workspaceId, bindingId)
    }

    rotate(workspaceId: string, binding: TransformBinding, paused: boolean) {
        const epoch = randomUUID()
        this.storage.db.prepare(`
            INSERT INTO workspace_transform_state(workspace_id, binding_id, digest, epoch, paused) VALUES (?,?,?,?,?)
            ON CONFLICT(workspace_id, binding_id) DO UPDATE SET digest = excluded.digest, epoch = excluded.epoch, paused = excluded.paused
        `).run(workspaceId, binding.id, binding.digest, epoch, Number(paused))
        return epoch
    }

    revoke(workspaceId: string, bindingId: string) {
        this.storage.db.prepare("DELETE FROM workspace_transform_state WHERE workspace_id = ? AND binding_id = ?")
            .run(workspaceId, bindingId)
    }

    collect(workspaceId: string, current: TransformBinding[], retained: (keep: (binding: TransformBinding) => void) => boolean) {
        const keys = this.storage.db.prepare<[string], { binding_id: string; digest: string }>(
            "SELECT binding_id, digest FROM workspace_transform_sources WHERE workspace_id = ?",
        ).all(workspaceId)
        if (!keys.length) return
        const stale = new Set(keys.map((row) => row.binding_id + row.digest))
        const keep = (binding: TransformBinding) => stale.delete(binding.id + binding.digest)
        current.forEach(keep)
        if (!stale.size || !retained(keep)) return
        const remove = this.storage.db.prepare(
            "DELETE FROM workspace_transform_sources WHERE workspace_id = ? AND binding_id = ? AND digest = ?",
        )
        for (const row of keys) if (stale.has(row.binding_id + row.digest)) remove.run(workspaceId, row.binding_id, row.digest)
    }

    put(workspaceId: string, binding: TransformBinding, source: string, dictionary?: TransformLookup) {
        if (transformDigest(binding, source, dictionary) !== binding.digest) unavailable()
        const payload = sealedTransformSchema.parse({ version: 1, workspaceId, bindingId: binding.id,
            digest: binding.digest, fingerprint: binding.bindingFingerprint, source, dictionary })
        this.storage.db.prepare(`
            INSERT OR IGNORE INTO workspace_transform_sources(workspace_id, binding_id, digest, payload) VALUES (?,?,?,?)
        `).run(workspaceId, binding.id, binding.digest, this.storage.seal(payload))
        this.source(workspaceId, binding)
    }

    source(workspaceId: string, binding: TransformBinding) {
        return this.payload(workspaceId, binding).source
    }

    payload(workspaceId: string, binding: TransformBinding) {
        const row = this.storage.db.prepare<[string, string, string], { payload: string }>(`
            SELECT payload FROM workspace_transform_sources WHERE workspace_id = ? AND binding_id = ? AND digest = ?
        `).get(workspaceId, binding.id, binding.digest)
        if (!row) unavailable()
        try {
            const item = sealedTransformSchema.parse(this.storage.open(row.payload))
            if (item.workspaceId !== workspaceId || item.bindingId !== binding.id || item.digest !== binding.digest ||
                item.fingerprint !== binding.bindingFingerprint || transformDigest(binding, item.source, item.dictionary) !== binding.digest) unavailable()
            return item
        } catch {
            unavailable()
        }
    }
}
