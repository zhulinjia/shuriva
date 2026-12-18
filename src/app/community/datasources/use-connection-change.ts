import { useState } from "react"
import { useQueryClient } from "@tanstack/react-query"
import type { ConnectionChange, ConnectionCheck, ConnectionDetails } from "@shared/schemas/datasource-maintenance"
import { checkConnection } from "@/services/api/datasource-maintenance"
import { ApiError } from "@/services/api/http"
import { connectionCheckKey, refreshSourceContent } from "../queries"
import type { NetworkFields } from "./use-database-connection"

type Saved = ConnectionDetails["connection"]
export type LastCheck = { checkedAt: string; state: "ok" | "changed" | "failed" }

function networkConfig(saved: Saved): NetworkFields | undefined {
    if (saved.engine === "sqlite") return
    return { ...saved.config, port: String(saved.config.port), password: "", schema: saved.engine === "postgresql" ? saved.config.schema : "" }
}

function changeTarget(saved: Saved, fields: NetworkFields | undefined, path: string) {
    if (saved.engine === "sqlite") return path !== saved.config.path
    const { host, port, database, user, ssl } = saved.config
    return !fields || fields.host !== host || Number(fields.port) !== port || fields.database !== database ||
        fields.user !== user || fields.ssl !== ssl || (saved.engine === "postgresql" && fields.schema !== saved.config.schema)
}

function connectionInput(saved: Saved, name: string, path: string, fields: NetworkFields | undefined,
    emptyPassword: boolean): ConnectionChange["connection"] {
    if (saved.engine === "sqlite") return { engine: saved.engine, name, config: { path } }
    if (!fields) throw new Error("Missing connection")
    const { host, port, database, user, ssl, schema, password } = fields
    const config = { host, port: Number(port), database, user, ssl, ...(password || emptyPassword ? { password } : {}) }
    return saved.engine === "postgresql" ? { name, engine: saved.engine, config: { ...config, schema } } :
        { name, engine: saved.engine, config }
}

export function schemaChanges(result: ConnectionCheck) {
    return !result.complete || !!(result.added.length || result.changed.length || result.removed.length)
}

export type MaintenanceActions = {
    id: string
    onSaved: (message: string) => void
    onPending: (pending: boolean) => void
}

export function useConnectionChange({ connection: saved, revision }: ConnectionDetails, actions: MaintenanceActions) {
    const client = useQueryClient()
    const [name, setName] = useState(saved.name)
    const [path, setPath] = useState(saved.engine === "sqlite" ? saved.config.path : "")
    const [fields, setFields] = useState(() => networkConfig(saved))
    const [empty, setEmpty] = useState(false)
    const [confirmed, setConfirmed] = useState(false)
    const [result, setResult] = useState<ConnectionCheck>()
    const [error, setError] = useState("")
    const [action, setAction] = useState<"save" | "test">()
    const moving = changeTarget(saved, fields, path)
    const edited = moving || name.trim() !== saved.name || !!fields?.password || empty
    const allowSave = !moving || (!!result?.canSave && !!result.impact && confirmed)

    function resetCheck() {
        setResult(undefined)
        setConfirmed(false)
        setError("")
    }

    function changeNetwork(update: Partial<NetworkFields>) {
        // A newly entered password also belongs exclusively to the endpoint it was typed for.
        if (!fields) return
        setEmpty(false)
        setFields({ ...fields, password: "", ...update })
    }

    async function run(save: boolean) {
        if (action || (save && !allowSave)) return
        setAction(save ? "save" : "test")
        actions.onPending(true)
        resetCheck()
        try {
            const connection = connectionInput(saved, name.trim(), path, fields, empty)
            const check = await checkConnection(actions.id, {
                connection, revision,
                ...(save && moving && confirmed && { confirmTarget: true, impactRevision: result?.impact?.revision }),
            }, save)
            if (!save || !check.canSave) setResult(check)
            if (save && check.canSave) refreshSourceContent(client, actions.id, "connection")
            if (!edited || (save && check.canSave)) {
                client.setQueryData<LastCheck>(connectionCheckKey(actions.id), {
                    checkedAt: check.checkedAt, state: schemaChanges(check) ? "changed" : "ok",
                })
            }
            if (save && check.canSave) actions.onSaved(edited ? "连接已更新。" : "已重新连接。")
        } catch (reason) {
            const uncertain = save && (!(reason instanceof ApiError) || reason.status === 0 || reason.status >= 500)
            if (uncertain || (reason instanceof ApiError && reason.status === 409)) refreshSourceContent(client, actions.id, "connection")
            if (!edited) client.setQueryData<LastCheck>(connectionCheckKey(actions.id), {
                checkedAt: new Date().toISOString(), state: "failed",
            })
            setError(uncertain ? "未确认保存结果，请关闭后重新打开核对。" :
                reason instanceof ApiError && /[\u4e00-\u9fff]/.test(reason.message) ? reason.message :
                    "无法连接，请检查配置和数据库读取权限。")
        } finally {
            setAction(undefined)
            actions.onPending(false)
        }
    }

    return {
        name, setName, path, setPath, fields, changeNetwork, empty,
        toggleEmpty(value: boolean) {
            if (fields) setFields({ ...fields, password: "" })
            setEmpty(value)
        },
        moving, edited, result, error, action, run, allowSave, resetCheck, confirmed, setConfirmed,
    }
}
