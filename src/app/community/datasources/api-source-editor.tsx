import { useState, type ReactNode } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { Plus, Trash2 } from "lucide-react"
import { apiSourceSchema, apiValuesSchema, type ApiOperation, type ApiSettings, type ApiSource } from "@shared/schemas/api-source"
import type { ApiEngine, PublicDatasource } from "@shared/schemas/datasource"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import { Textarea } from "@/components/ui/textarea"
import { apiErrorMessage } from "@/services/api/http"
import { createClientId } from "@/lib/client-id"
import { saveApiSource, testApiSource } from "@/services/api/api-sources"
import { useCreateOperation } from "../use-create-operation"
import { datasourceListQuery, refreshSourceContent } from "../queries"
import { useReportPending } from "../use-report-dirty"
import { ApiConnectionFields } from "./api-connection-fields"
import { ApiImport } from "./api-import"
import { GraphqlImport } from "./graphql-import"
import { ApiOperationFields } from "./api-operation-fields"
import { discoveredFields } from "./api-discovery"

type Props = {
    engine: ApiEngine
    id?: string
    saved?: ApiSettings
    selector?: ReactNode
    onDirty: (value: boolean) => void
    onPending: (value: boolean) => void
    onSaved: (source: PublicDatasource) => void
}

function blank(): ApiOperation {
    return {
        id: "op_" + createClientId().replaceAll("-", ""), name: "", kind: "read", enabled: false, ai: false,
        automatic: false, method: "GET", path: "/", inputs: [], fields: [], result: [], page: { kind: "none" },
    }
}

function OperationTest({ source, operation, revision, id, update, pending, saved }: {
    source: ApiSource; operation: ApiOperation; revision: number; id?: string; saved?: ApiSource
    update: (change: Partial<ApiOperation>) => void; pending: (value: boolean) => void
}) {
    const [input, setInput] = useState("")
    const [message, setMessage] = useState("")
    const [suggestion, setSuggestion] = useState<{ source: ApiSource; result: Awaited<ReturnType<typeof testApiSource>> }>()
    const result = suggestion?.source === source ? suggestion.result : undefined
    const additions = result && source.engine === "rest" ? discoveredFields(operation, result) : undefined
    async function test() {
        setMessage("")
        setSuggestion(undefined)
        const parsed = apiSourceSchema.safeParse(source)
        if (!parsed.success) return setMessage("请检查数据源、接口名称和参数。未配置字段时先取消启用。")
        let values
        try { values = apiValuesSchema.parse(JSON.parse(input.trim() || "{}")) }
        catch { return setMessage("请使用 JSON 对象填写测试参数。") }
        pending(true)
        try {
            const data = await testApiSource({ source, revision }, operation.id, values, id)
            setSuggestion({ source, result: data })
        } catch (error) {
            setMessage(apiErrorMessage(error, "测试失败，请检查连接和请求参数。"))
        } finally { pending(false) }
    }
    if (operation.kind === "write") return <p className="text-xs text-muted-foreground">这里只保存操作定义，不会发送业务请求。</p>
    if (saved && (saved.endpoint !== source.endpoint || saved.schema !== source.schema ||
        saved.auth !== source.auth || !saved.operations.includes(operation))) {
        return <p className="text-xs text-muted-foreground">请先保存接口或连接的修改，再打开接口进行只读测试。</p>
    }
    return <details className="min-w-0 text-sm">
        <summary className="cursor-pointer font-medium">测试并识别字段</summary>
        <div className="mt-2 grid min-w-0 gap-2">
            <Textarea className="max-h-32 min-w-0 font-mono text-xs" aria-label="测试参数" value={input} autoComplete="off"
                placeholder={'如 {"keyword":"测试"}，无参数可留空'} onChange={e => { setInput(e.target.value); setSuggestion(undefined) }} />
            <p className="wrap-anywhere text-xs text-muted-foreground">将使用当前凭证向 {source.endpoint}{operation.path} 发送一次请求。确认接口只读后再测试。</p>
            <Button type="button" variant="outline" size="sm" onClick={test}>确认只读并测试</Button>
            {message && <p role="alert" className="text-destructive">{message}</p>}
            {result && <>
                <p role="status">返回 {result.count} 条，识别到 {result.fields.length} 个字段。</p>
                {result.partial && <p role="alert" className="text-warning">仅部分字段返回，结果不完整。</p>}
                {result.fields.length > 0 && <>
                    <p className="wrap-anywhere text-xs">{result.fields.map(f => f.key + (f.format === "date" ? "（建议日期）" : f.format === "datetime" ? "（建议日期时间）" : "")).join("、")}</p>
                    {additions && (!additions.change ? <p className="text-xs text-muted-foreground">{additions.message}</p> : <>
                        <p className="text-xs text-muted-foreground">{additions.message}</p>
                        <Button type="button" variant="outline" size="sm" onClick={() => update(additions.change!)}>
                            补充识别到的字段
                        </Button>
                    </>)}
                </>}
            </>}
        </div>
    </details>
}

function useApiSourceDraft({ engine, id, saved, onDirty, onPending, onSaved }: Props) {
    const client = useQueryClient()
    const graphql = engine === "graphql"
    const [source, setSource] = useState<ApiSource>(() => saved?.source ?? {
        engine, name: "", endpoint: "", auth: { kind: "none" }, operations: graphql ? [] : [blank()],
    })
    const [active, setActive] = useState(0)
    const creation = useCreateOperation()
    const [error, setError] = useState("")
    const [pending, setPending] = useState(false)
    useReportPending(pending, onPending)
    const revision = saved?.revision ?? 0
    const { operations } = source
    const operation = operations[active]
    function patch(change: Partial<ApiSource>) {
        setSource({ ...source, ...change })
        onDirty(true)
        setError("")
    }
    function replace(value: ApiOperation) {
        patch({ operations: operations.map((op, i) => i === active ? value : op) })
    }
    function update(change: Partial<ApiOperation>) {
        if (operation) replace({ ...operation, ...change })
    }
    function append(items: ApiOperation[], endpoint?: string, schema?: string) {
        const current = !saved && operations.length === 1 && !operation?.name && operation?.path === "/" && !operation.fields.length &&
            !operation.inputs.length ? [] : operations
        if (current.length + items.length > 100) return setError("一个连接最多支持 100 个接口。")
        if (items.some(item => current.some(op => op.id === item.id))) return setError("该接口标识已存在，请选择其他接口。")
        const added = items.map(item => ({ ...item, enabled: false, automatic: false, ai: false }))
        const suggestion = endpoint && !source.endpoint && !source.auth.secret ? endpoint : source.endpoint
        patch({ operations: [...current, ...added], endpoint: suggestion, schema })
        if (added.length) setActive(current.length)
    }
    async function save() {
        if (pending) return
        if (graphql && !source.schema) return setError("请导入 SDL 或自动读取结构，再选择接口。")
        const parsed = apiSourceSchema.safeParse(source)
        if (!parsed.success) {
            const issue = parsed.error.issues[0]!
            const index = issue.path[0] === "operations" && issue.path[1]
            if (typeof index === "number") setActive(index)
            return setError(issue.code === "custom" && issue.message !== "Invalid input" ? issue.message :
                "请检查接口名称、参数、字段和路径。标识须为唯一的英文、数字或下划线组合，且不能以数字开头。")
        }
        setPending(true)
        setError("")
        try {
            const edit = { source: parsed.data, revision }
            const result = await saveApiSource(edit, creation.key(edit), id)
            creation.complete()
            if (id) refreshSourceContent(client, id)
            await client.invalidateQueries({ queryKey: datasourceListQuery.queryKey })
            onDirty(false)
            onSaved({ id: result.id, name: parsed.data.name, engine })
        } catch (err) {
            creation.failed(err)
            setError(apiErrorMessage(err, "保存接口失败，请检查配置。"))
        } finally { setPending(false) }
    }
    return { source, graphql, operations, operation, active, setActive, pending, setPending, error, revision,
        patch, replace, update, append, save }
}

export function ApiSourceEditor(props: Props) {
    const { id, saved, selector } = props
    const { source, graphql, operations, operation, active, setActive, pending, setPending, error, revision,
        patch, replace, update, append, save } = useApiSourceDraft(props)
    return <form aria-label={id ? "编辑接口" : "添加数据源"} className="grid min-h-0 min-w-0 grid-rows-[minmax(0,1fr)_auto]"
        onSubmit={event => { event.preventDefault(); void save() }}>
        <div className="@container min-h-0 overflow-y-auto overscroll-contain px-4 py-3 sm:px-5">
            <fieldset disabled={pending} className="grid min-w-0 gap-4">
                <div className="grid min-w-0 gap-3 @min-[300px]:grid-cols-2">
                    {selector && <>
                        <label className="grid min-w-0 gap-1.5 text-sm">数据源名称
                            <Input placeholder="如 会员服务" required maxLength={120} value={source.name}
                                onChange={e => patch({ name: e.target.value })} />
                        </label>
                        {selector}
                    </>}
                    <ApiConnectionFields source={source} saved={saved?.configured ? saved.source : undefined}
                        includeName={!selector} onChange={patch} />
                </div>
                {graphql ? <GraphqlImport source={source} id={id} revision={revision} onPending={setPending}
                    onApply={(items, schema) => append(items, undefined, schema)} /> : <ApiImport onImport={append} />}
                {(!graphql || operation) && <div className="flex min-w-0 items-center gap-2 border-t pt-3">
                    <NativeSelect className="min-w-0 flex-1" aria-label="选择接口" value={active}
                        onChange={event => setActive(Number(event.target.value))}>
                        {operations.map((op, i) => <option key={op.id} value={i}>
                            {op.name || "新接口"} · {op.kind === "read" ? "查询" : "操作"} · {op.enabled ? "已启用" : "未启用"}
                        </option>)}
                    </NativeSelect>
                    {!graphql && <Button type="button" variant="outline" size="sm" onClick={() => append([blank()])}><Plus />添加接口</Button>}
                    {operation && <Button type="button" aria-label="从草稿移除接口" title="从草稿移除接口" variant="ghost"
                        size="icon-sm" onClick={() => {
                            patch({ operations: operations.filter((_, i) => i !== active) })
                            setActive(Math.max(0, active - 1))
                        }}><Trash2 /></Button>}
                </div>}
                {operation && <>
                    <ApiOperationFields key={operation.id} op={operation} update={update} replace={replace} />
                    <OperationTest key={"test-" + operation.id} source={source} operation={operation} revision={revision}
                        id={id} pending={setPending} update={update} saved={saved?.source} />
                </>}
            </fieldset>
        </div>
        <div className="grid gap-2 border-t px-4 py-3 sm:px-5">
            {error && <p role="alert" className="max-h-24 overflow-auto text-sm text-destructive">{error}</p>}
            <Button type="submit" disabled={pending}>{pending ? "正在处理…" : id ? "保存更改" : "保存数据源"}</Button>
        </div>
    </form>
}
