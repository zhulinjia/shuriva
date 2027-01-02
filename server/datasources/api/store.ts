import { randomBytes, randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { apiEditSchema, apiSettingsSchema, type ApiEdit, type ApiOperation, type ApiSource } from "../../../shared/schemas/api-source.js"
import { isApiEngine } from "../../../shared/schemas/datasource.js"
import { ServiceError } from "../../errors.js"
import type { CreateOperation } from "../../create-operation.js"
import type { Storage } from "../../storage.js"
import type { MetadataStore } from "../metadata-store.js"
import { savedApiSchema } from "./schemas/store.js"
import { validateEndpoint } from "./transport.js"

function binding(op?: ApiOperation) {
    if (!op) return
    const { name: _name, description: _description, ...rest } = op
    return rest
}

export class ApiStore {
    constructor(private readonly storage: Storage, private readonly metadata: MetadataStore) {}

    get dataDir() { return this.storage.dataDir }

    load(id: string) {
        const row = this.storage.db.prepare<[string], { engine: string; encrypted_config: string }>(
            "SELECT engine, encrypted_config FROM datasources WHERE id = ?",
        ).get(id)
        if (!row || !isApiEngine(row.engine)) throw new ServiceError("not_found", "接口来源不存在。")
        const saved = savedApiSchema.parse(this.storage.open(row.encrypted_config))
        if (saved.source.engine !== row.engine) throw new ServiceError("unavailable", "接口配置不一致。")
        return { ...saved, revision: this.metadata.read(id).revision }
    }

    settings(id: string) {
        const { source, revision, revisions } = this.load(id)
        const { secret, ...auth } = source.auth
        return apiSettingsSchema.parse({ source: { ...source, auth }, configured: !!secret, revision, revisions })
    }

    resolve(edit: ApiEdit, id?: string) {
        const { source, revision } = apiEditSchema.parse(edit)
        const prior = id ? this.load(id) : undefined
        if ((prior?.revision ?? 0) !== revision || prior && prior.source.engine !== source.engine) {
            throw new ServiceError("conflict", "接口已更改，请重新载入。")
        }
        const auth = source.auth
        if (auth.kind === "none") delete auth.secret
        else if (!auth.secret) {
            const old = prior?.source.auth
            if (!old?.secret || prior?.source.endpoint !== source.endpoint || old.kind !== auth.kind ||
                old.header !== auth.header || old.user !== auth.user) {
                throw new ServiceError("invalid_input", "地址或认证方式变更后请重新填写凭证。")
            }
            auth.secret = old.secret
        }
        validateEndpoint(source.endpoint, auth)
        return { source, prior }
    }

    save(edit: ApiEdit, validate: (source: ApiSource) => void, id?: string, receipt?: CreateOperation) {
        return this.storage.db.transaction(() => {
            const replay = receipt?.replay<{ id: string }>()
            if (replay) return replay
            const { source, prior } = this.resolve(edit, id)
            validate(source)
            const unchanged = prior && source.endpoint === prior.source.endpoint && source.schema === prior.source.schema &&
                isDeepStrictEqual(source.auth, prior.source.auth)
            const revisions = Object.fromEntries(source.operations.map(op => {
                const old = unchanged && prior.source.operations.find(item => item.id === op.id)
                const same = old && isDeepStrictEqual(binding(op), binding(old))
                return [op.id, same && prior.revisions[op.id] || randomBytes(32).toString("hex")]
            }))
            const encrypted = this.storage.seal({ source, revisions })
            const key = id ?? randomUUID()
            if (id) this.storage.db.prepare("UPDATE datasources SET name=?, encrypted_config=? WHERE id=?").run(source.name, encrypted, id)
            else this.storage.db.prepare("INSERT INTO datasources(id,name,engine,encrypted_config,created_at) VALUES (?,?,?,?,?)")
                .run(key, source.name, source.engine, encrypted, new Date().toISOString())
            this.metadata.save(key, this.metadata.read(key))
            return receipt?.complete({ id: key }) ?? { id: key }
        }).immediate()
    }
}
