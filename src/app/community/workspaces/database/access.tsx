import { useState } from "react"
import { useQuery } from "@tanstack/react-query"
import type { WriteGrant } from "@shared/schemas/database"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import { databaseApi } from "@/services/api/database"
import { grantQueryKey, notifyGrantChange } from "../../queries"
import { ApiError, apiErrorMessage } from "@/services/api/http"

type Props = { datasourceId: string; table: string; onClose: () => void }

export function GrantPanel(props: Props) {
    const { datasourceId, table } = props
    const permission = useQuery({
        queryKey: grantQueryKey(datasourceId, table), queryFn: () => databaseApi.grant({ datasourceId, table }),
        refetchOnMount: "always", staleTime: 0, gcTime: 0, retry: false,
    })
    if (permission.isFetching) return <p role="status">正在核对当前授权…</p>
    if (permission.isError || !permission.data) return <>
        <p role="alert">无法读取最新授权和表结构。</p>
        <Button variant="outline" onClick={props.onClose}>返回编辑</Button>
    </>
    return <GrantEditor {...props} key={permission.data.snapshot ?? permission.data.revision}
        initial={permission.data} onReload={() => { void permission.refetch() }} />
}

type Permission = Awaited<ReturnType<typeof databaseApi.grant>>

function toggle<T extends string>(items: T[], item: T) {
    return items.includes(item) ? items.filter(i => i !== item) : [...items, item]
}

function GrantChoices({ grant, columns, setGrant }: {
    grant: WriteGrant
    columns: NonNullable<Permission["editor"]>["columns"]
    setGrant: (value: WriteGrant) => void
}) {
    return <>
        <div className="flex flex-wrap gap-4">
            {(["insert", "update", "delete"] as const).map(op => <label key={op} className="inline-flex items-center gap-1.5">
                <input type="checkbox" checked={grant.operations.includes(op)}
                    onChange={() => setGrant({ ...grant, operations: toggle(grant.operations, op) })} />
                {{ insert: "新增", update: "更新", delete: "删除" }[op]}
            </label>)}
        </div>
        <p className="text-label">允许写入及筛选的字段（主键始终可用于定位）</p>
        <div className="grid max-h-32 grid-cols-2 gap-2 overflow-auto sm:grid-cols-3">
            {columns.map(c => <label key={c.name} className="flex min-w-0 items-center gap-1.5 text-label">
                <input type="checkbox" checked={grant.columns.includes(c.name)}
                    onChange={() => setGrant({ ...grant, columns: toggle(grant.columns, c.name) })} />
                <span className="truncate" title={c.name}>{c.name}</span>
            </label>)}
        </div>
    </>
}

function GrantEditor({ datasourceId, table, initial, onClose, onReload }: Props & {
    initial: Permission; onReload: () => void
}) {
    const stale = initial.status === "stale"
    const { columns = [], metadataRevision } = initial.editor ?? {}
    const available = !!initial.snapshot && columns.length > 0 && initial.status !== "unavailable"
    const [grant, setGrant] = useState<WriteGrant>(available && initial.grant ? initial.grant : { operations: [], columns: [], maxRows: 1 })
    const [revision] = useState(initial.revision)
    const [scope, setScope] = useState(grant.scope?.field ?? "")
    const [value, setValue] = useState(String(grant.scope?.value ?? ""))
    const [error, setError] = useState("")
    const [busy, setBusy] = useState(false)
    const [conflict, setConflict] = useState(false)
    async function save(revoke = false) {
        if (busy || (!revoke && !available)) return
        const type = columns.find(c => c.name === scope)?.type ?? ""
        const number = /^(?:int|integer|bigint|smallint|int[248]|tinyint|mediumint)$/i.test(type)
        if (!revoke && scope && (!value || (number && (!/^-?\d+$/.test(value) || !Number.isSafeInteger(Number(value)))))) {
            setError("请填写有效的范围值，整数列需要准确的整数。")
            return
        }
        setBusy(true)
        try {
            await databaseApi.authorize({
                datasourceId, table, revision, confirmed: true, metadataRevision, snapshot: revoke ? undefined : initial.snapshot,
                grant: revoke ? null : { ...grant, scope: scope ? { field: scope, value: number ? Number(value) : value } : undefined },
            })
            notifyGrantChange(datasourceId, table)
            onClose()
        } catch (e) {
            if (e instanceof ApiError && e.status === 409) setConflict(true)
            else setError(apiErrorMessage(e, "权限未更新，请重试。"))
        } finally { setBusy(false) }
    }
    if (conflict) return <fieldset className="space-y-3 rounded-lg border p-3">
        <legend className="px-1 font-medium">表权限 · {table}</legend>
        <p role="alert" className="text-label text-destructive">数据源或表权限已变化。本次修改未生效，请重新核对。</p>
        <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={onClose}>取消</Button>
            <Button onClick={onReload}>重新核对</Button>
        </div>
    </fieldset>
    return <fieldset disabled={busy} className="min-w-0 space-y-3 rounded-lg border bg-muted/30 p-3">
        <legend className="px-1 font-medium">表权限 · {table}</legend>
        <p className="text-caption text-muted-foreground wrap-anywhere">数据源 ID {datasourceId}</p>
        {stale && <p role="alert" className="text-label text-destructive">
            授权已失效。数据源配置或表结构已变化，请重新选择操作、字段和行范围后授权。
        </p>}
        {!available && <p role="alert" className="text-label text-destructive">
            暂时无法核对最新表结构和权限。请检查连接后重新打开。
        </p>}
        {available && <>
            {!stale && <p role="status" className="text-label">{initial.status === "active" ? "授权有效" : "未授权"}</p>}
            <p className="text-label text-muted-foreground">每次写入仍需本人确认。删除会移除整行。</p>
            <GrantChoices grant={grant} columns={columns} setGrant={setGrant} />
            <div className="flex flex-wrap items-end gap-2">
                <label className="grid min-w-0 gap-1 text-label">行范围
                    <NativeSelect value={scope} onChange={e => { setScope(e.target.value); setValue("") }}>
                        <option value="">全部记录</option>
                        {columns.map(c => <option key={c.name} value={c.name}>{c.name} 等于</option>)}
                    </NativeSelect>
                </label>
                {scope && <Input className="w-36" aria-label="范围值" placeholder="精确匹配的值" value={value} onChange={e => setValue(e.target.value)} />}
                <label className="grid w-28 gap-1 text-label">单次最多影响行数
                    <Input type="number" min={1} max={100} value={grant.maxRows || ""} placeholder="1 至 100"
                        onChange={e => setGrant({ ...grant, maxRows: Number(e.target.value) })} />
                </label>
            </div>
        </>}
        {error && <p role="alert" className="text-destructive">{error}</p>}
        <div className="flex flex-wrap justify-end gap-2">
            {initial.status !== "none" && <Button variant="outline" className="mr-auto text-destructive" onClick={() => save(true)}>撤销表权限</Button>}
            <Button variant="ghost" onClick={onClose}>取消</Button>
            {available && <Button disabled={!grant.operations.length || !grant.maxRows || grant.maxRows > 100} onClick={() => save()}>
                {stale ? "重新授权" : "确认表权限"}
            </Button>}
        </div>
    </fieldset>
}
