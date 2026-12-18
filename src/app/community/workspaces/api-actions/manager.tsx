import { useState } from "react"
import { useQueries } from "@tanstack/react-query"
import type { ApiActionBinding } from "@shared/schemas/api-action"
import { workspaceDocumentSchema } from "@shared/schemas/workspace"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { NativeSelect } from "@/components/ui/native-select"
import { getDatasourceSchema } from "@/services/api/datasources"
import { createClientId } from "@/lib/client-id"
import { schemaQueryKey } from "../../queries"
import type { ActionEditor } from "./launcher"
import { ApiRecords } from "./records"
import { reviewBindings } from "./review-bindings"

function useBindingReview(document: ActionEditor["document"], source: string, bindings: ApiActionBinding[]) {
    const ids = [...new Set([source, ...document?.queries.filter(q => q.api).map(q => q.datasourceId) ?? [],
        ...bindings.map(b => b.datasourceId)].filter(Boolean))]
    const schemas = useQueries({ queries: ids.map(id => ({ queryKey: schemaQueryKey(id),
        queryFn: ({ signal }: { signal: AbortSignal }) => getDatasourceSchema(id, signal),
        retry: false, refetchOnMount: "always" as const })) })
    const schema = schemas[ids.indexOf(source)]
    const review = reviewBindings(document, bindings, id => {
        const result = schemas[ids.indexOf(id)]
        return result?.isSuccess && !result.isFetching ? result.data : undefined
    })
    return { schema, review }
}

function OperationOptions({ source, schema, bindings, select, remove }: {
    source: string
    schema: ReturnType<typeof useBindingReview>["schema"]
    bindings: ApiActionBinding[]
    select: (next: ApiActionBinding[]) => void
    remove: (item: ApiActionBinding) => void
}) {
    const definitions = schema?.data?.apiActions ?? []
    return !source || !schema ? <p>没有可用的 API 数据源。</p> : schema.isFetching ? <p role="status">正在读取操作…</p>
        : schema.isError ? <p role="alert">读取操作失败，请检查数据源。</p>
        : !definitions.length ? <p className="text-muted-foreground">该来源暂未启用操作，请先在数据源中配置。</p>
        : <div className="grid max-h-60 gap-1 overflow-y-auto">
            {definitions.map(item => {
                const prior = bindings.find(b => b.datasourceId === source && b.operationId === item.operationId)
                const current = !!prior
                return <label key={item.operationId} className="flex items-start gap-2 rounded-md p-2 hover:bg-muted">
                    <input type="checkbox" className="mt-1" checked={current} disabled={!prior && bindings.length >= 12}
                        onChange={() => {
                            if (current) remove(prior)
                            else select([...bindings, {
                                id: "action_" + createClientId().replaceAll("-", ""),
                                operationId: item.operationId, revision: item.revision, datasourceId: source,
                            }])
                        }} />
                    <span className="min-w-0 wrap-anywhere">{item.name}
                        <span className="ml-2 text-xs text-muted-foreground">{item.operationId}</span>
                        {item.description && <span className="mt-1 block text-xs text-muted-foreground">{item.description}</span>}
                    </span>
                </label>
            })}
        </div>
}

export default function Manager({ sources, document, workspaceId, disabled, close, apply }: ActionEditor & { close: () => void }) {
    const initial = document?.apiActions ?? []
    const [bindings, select] = useState(initial)
    const [source, pick] = useState(document?.queries.find(q => q.api)?.datasourceId ?? initial[0]?.datasourceId ?? sources[0]?.id ?? "")
    const [title, rename] = useState("")
    const [error, fail] = useState("")
    const [approved, approve] = useState<string[]>([])
    const { schema, review } = useBindingReview(document, source, bindings)
    const changed = !!review.length || JSON.stringify(initial) !== JSON.stringify(bindings)
    const awaiting = review.some(item => !item.revision || !approved.includes(item.key))
    const empty = !bindings.length && !document?.components.length
    const remove = (item: ApiActionBinding) => select(bindings.filter(other => other !== item))
    function save() {
        if (awaiting) return
        const queries = document?.queries.map(q => {
            const entry = review.find(item => item.query === q)
            return entry ? { ...q, api: { revision: entry.revision } } : q
        }) ?? []
        const actions = bindings.map(b => {
            const entry = review.find(item => item.action === b)
            return entry ? { ...b, revision: entry.revision } : b
        })
        const parsed = workspaceDocumentSchema.safeParse({
            ...document ?? { version: 2, title: title.trim(), components: [] }, queries,
            apiActions: actions.length ? actions : undefined,
        })
        if (!parsed.success) return fail("请检查工作台名称和操作选择。")
        apply(parsed.data)
        close()
    }
    return <Dialog open onOpenChange={open => { if (!open) close() }}>
        <DialogContent className="max-h-[92svh] grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-xl">
            <DialogHeader>
                <DialogTitle>{document ? "管理接口操作" : "创建操作工作台"}</DialogTitle>
                <DialogDescription>在这里重新绑定查询或管理操作。执行写入仍需单独授权。</DialogDescription>
            </DialogHeader>
            <div className="grid min-w-0 gap-4 overflow-y-auto overscroll-contain px-1 text-sm">
                {!document && <label className="grid gap-1.5">工作台名称
                    <Input maxLength={120} value={title} onChange={event => rename(event.target.value)} placeholder="如 售后处理" />
                </label>}
                {!!review.length && <section className="grid gap-2 rounded-md border p-3">
                    <h3 className="font-medium">确认接口变更</h3>
                    {review.map(item => <label key={item.key} className="flex items-start gap-2 wrap-anywhere">
                        <input type="checkbox" className="mt-1" disabled={!item.revision} checked={approved.includes(item.key)}
                            onChange={event => approve(event.target.checked ? [...approved, item.key] : approved.filter(k => k !== item.key))} />
                        <span>{sources.find(s => s.id === item.id)?.name} · {item.title}
                            <span className="block text-xs text-muted-foreground">{item.note}</span>
                        </span>
                    </label>)}
                </section>}
                <label className="grid min-w-0 gap-1.5">接口数据源
                    <NativeSelect className="w-full" value={source} onChange={event => pick(event.target.value)}>
                        {sources.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
                    </NativeSelect>
                </label>
                <OperationOptions source={source} schema={schema} bindings={bindings} select={select} remove={remove} />
                <div className="grid gap-1.5 border-t pt-3">
                    <h3>已选操作（{bindings.length}/12）</h3>
                    {bindings.map(item => <div key={item.id} className="flex min-w-0 items-center justify-between gap-2">
                        <span className="truncate">{sources.find(entry => entry.id === item.datasourceId)?.name ?? "已移除来源"} · {item.operationId}</span>
                        <Button size="xs" variant="ghost" onClick={() => remove(item)}>移除</Button>
                    </div>)}
                    {document && empty && <p className="text-xs text-muted-foreground">工作台需至少保留一个操作或组件。</p>}
                </div>
                {workspaceId && !initial.length && <ApiRecords workspaceId={workspaceId} />}
                {error && <p role="alert" className="text-destructive">{error}</p>}
            </div>
            <DialogFooter>
                <Button variant="ghost" onClick={close}>取消</Button>
                <Button disabled={disabled || awaiting || empty || !changed || !document && !title.trim()} onClick={save}>
                    {!document ? "创建草稿" : review.length ? "确认并重新绑定" : "保存操作配置"}
                </Button>
            </DialogFooter>
        </DialogContent>
    </Dialog>
}
