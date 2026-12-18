import { randomUUID } from "node:crypto"
import { realpathSync } from "node:fs"
import { isAbsolute } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { datasourceInputSchema } from "../../shared/schemas/datasource.js"
import {
    connectionCheckSchema, connectionDetailsSchema, type ConnectionChange, type ConnectionDetails,
} from "../../shared/schemas/datasource-maintenance.js"
import { ServiceError } from "../errors.js"
import type { DatasourceCatalog } from "./catalog.js"
import { compareCatalog } from "./catalog-diff.js"
import type { Datasource, DatasourceAccess } from "./contracts.js"
import type { MetadataStore } from "./metadata-store.js"

type Database = Exclude<Datasource, { engine: "file" }>
type Impact = NonNullable<ConnectionDetails["impact"]>
export type ConnectionPolicy = {
    assertMutable: (id: string, passwordOnly: boolean) => void
    workspaces: (id: string) => Impact["workspaces"]
}

function publicConnection({ name, engine, config }: Database) {
    if (engine === "sqlite") return { name, engine, config }
    const { password: _password, ...settings } = config
    return { name, engine, config: settings }
}

function unavailable() {
    return new ServiceError("invalid_input", "无法连接数据库，请检查地址、账号、密码和读取权限。", "connection_failed")
}

function proposal(current: Database, { connection }: ConnectionChange) {
    if (connection.engine === "sqlite" && current.engine === "sqlite") {
        if (!isAbsolute(connection.config.path)) throw new ServiceError("invalid_input", "请填写 SQLite 文件的绝对路径。")
        try {
            const path = realpathSync(connection.config.path)
            return { source: { ...connection, config: { path }, id: current.id }, moved: path !== current.config.path }
        } catch { throw unavailable() }
    }
    if (connection.engine === "sqlite" || current.engine === "sqlite" || connection.engine !== current.engine) {
        throw new ServiceError("invalid_input", "连接的数据库类型不能更换。")
    }
    const { password, ...settings } = connection.config
    const moved = !isDeepStrictEqual(settings, publicConnection(current).config)
    if (moved && password === undefined) {
        throw new ServiceError("invalid_input", "连接目标或账号已变化，请重新填写密码。", "connection_password_required")
    }
    const secret = password ?? current.config.password
    const input = datasourceInputSchema.parse({ ...connection, config: { ...settings, password: secret } })
    return { source: { ...input, id: current.id }, moved }
}

export class ConnectionMaintenance {
    private readonly pending = new Set<string>()

    constructor(
        private readonly catalog: DatasourceCatalog,
        private readonly metadata: MetadataStore,
        private readonly access: DatasourceAccess,
        private readonly policy: ConnectionPolicy,
        private readonly fingerprint: (input: string) => string,
    ) {}

    private current(id: string, expected?: number) {
        const source = this.catalog.requireSource(id)
        if (source.engine === "file") throw new ServiceError("invalid_input", "文件来源请通过替换文件维护。")
        const revision = this.metadata.read(id).revision
        if (expected !== undefined && expected !== revision) {
            throw new ServiceError("conflict", "连接或访问范围已变化，请重新读取。", "connection_changed")
        }
        return { source, revision }
    }

    private impact(source: Database, revision: number): Impact | null {
        try {
            const workspaces = this.policy.workspaces(source.id)
            const binding = ["connection-impact/v1", source.id, revision, publicConnection(source), workspaces]
            return { workspaces, revision: this.fingerprint(JSON.stringify(binding)) }
        } catch (error) {
            // A damaged workspace blocks switching targets, but must not prevent credential repair.
            if (error instanceof ServiceError && error.reason === "workspace_document_unavailable") return null
            throw error
        }
    }

    details(id: string): ConnectionDetails {
        return this.catalog.write(() => {
            const { source, revision } = this.current(id)
            return connectionDetailsSchema.parse({ revision, connection: publicConnection(source), impact: this.impact(source, revision) })
        })
    }

    test(id: string, change: ConnectionChange, assertCurrent?: () => void, signal?: AbortSignal) {
        return this.check(id, change, false, assertCurrent, signal)
    }

    save(id: string, change: ConnectionChange, assertCurrent?: () => void, signal?: AbortSignal) {
        return this.check(id, change, true, assertCurrent, signal)
    }

    private async inspect(source: Database, signal?: AbortSignal) {
        const id = randomUUID()
        try {
            return await this.access.describe({ ...source, id }, true, signal)
        } catch {
            throw unavailable()
        } finally {
            await this.access.release(id)
        }
    }

    private async check(id: string, change: ConnectionChange, save: boolean, assertCurrent?: () => void, signal?: AbortSignal) {
        if (this.pending.has(id) || this.pending.size >= 4) throw new ServiceError("rate_limited", "连接检查正在进行，请稍后重试。")
        this.pending.add(id)
        try {
            const guard = () => {
                signal?.throwIfAborted()
                assertCurrent?.()
                return this.current(id, change.revision).source
            }
            const current = this.catalog.write(guard)
            const { source, moved } = proposal(current, change)
            const passwordOnly = !moved && source.engine !== "sqlite" && current.engine !== "sqlite" &&
                source.name === current.name && source.config.password !== current.config.password
            if (save && moved && !change.confirmTarget) throw new ServiceError("conflict", "请先确认更换连接目标。")
            const schema = await this.inspect(source, signal)
            const assess = () => {
                const { added, changed, removed, complete, baseline } = compareCatalog(schema, this.metadata.baseline(id))
                const canSave = !moved || !!baseline && complete && !added.length && !removed.length && !changed.length
                if (save && !canSave) throw new ServiceError("conflict", "新目标结构与已确认结构不一致或读取不完整，原连接已保留。")
                if (save) this.policy.assertMutable(id, passwordOnly)
                const impact = !save || moved ? this.impact(source, change.revision) : undefined
                if (save && moved && (!impact || impact.revision !== change.impactRevision)) {
                    throw new ServiceError("conflict", "关联工作台已变化或无法核对，请重新测试连接并确认。", "connection_impact_changed")
                }
                return { added, changed, removed, complete, canSave: canSave && (!moved || !!impact), ...(!save && { impact }) }
            }
            if (save) {
                this.catalog.write(() => { guard(); assess() })
                await this.access.release(id)
            }
            return this.catalog.write(() => {
                const previous = guard()
                const impact = assess()
                let revision = change.revision
                if (save && !isDeepStrictEqual(source, previous)) {
                    this.catalog.updateConnection(source)
                    revision = this.metadata.save(id, this.metadata.read(id)).revision
                }
                return connectionCheckSchema.parse({ revision, ...impact, checkedAt: new Date().toISOString() })
            })
        } finally {
            this.pending.delete(id)
        }
    }
}
