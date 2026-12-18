import { useState } from "react"
import type { ApiOperation, ApiSource } from "@shared/schemas/api-source"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { discoverGraphql } from "@/services/api/api-sources"
import { apiErrorMessage } from "@/services/api/http"

type Props = {
    source: ApiSource
    id?: string
    revision: number
    onPending: (value: boolean) => void
    onApply: (operations: ApiOperation[], schema: string) => void
}

type Discovery = Awaited<ReturnType<typeof discoverGraphql>>

function SdlFields({ sdl, onChange, onFile }: {
    sdl: string
    onChange: (sdl: string) => void
    onFile: (file: File) => void
}) {
    return <>
        <Input type="file" aria-label="选择 SDL 文件" accept=".graphql,.gql"
            onChange={event => {
                const file = event.target.files?.[0]
                event.target.value = ""
                if (file) onFile(file)
            }} />
        <Textarea aria-label="GraphQL SDL" placeholder="或粘贴 type Query { … }" maxLength={1_000_000} autoComplete="off"
            className="max-h-44 min-w-0 font-mono text-xs" value={sdl} onChange={e => onChange(e.target.value)} />
        <p className="text-xs text-muted-foreground">解析类型定义，不访问外部服务。</p>
    </>
}

export function GraphqlImport({ source, id, revision, onPending, onApply }: Props) {
    const [mode, setMode] = useState<"sdl" | "introspection">()
    const [sdl, setSdl] = useState("")
    const [filter, setFilter] = useState("")
    const [error, setError] = useState("")
    const [preview, setPreview] = useState<Discovery>()
    const [selected, setSelected] = useState<ApiOperation[]>([])
    const { operations } = source
    function reset() {
        setMode(undefined)
        setSdl("")
        setError("")
        setFilter("")
        setPreview(undefined)
        setSelected([])
    }
    async function discover(file?: File) {
        if (!mode) return
        onPending(true)
        setError("")
        try {
            if (file && file.size > 1_000_000) return setError("文件过大，请选择 1 MB 以内的 SDL。")
            const response = await discoverGraphql(mode === "sdl" ? {
                mode, revision: 0, source: {
                    engine: "graphql", name: "", endpoint: "", auth: { kind: "none" }, operations: [],
                    schema: file ? await file.text() : sdl,
                },
            } : { mode, revision, source, id, confirmed: true })
            setPreview(response)
            setSdl("")
        } catch (err) {
            setError(apiErrorMessage(err, "无法获取结构，请检查 SDL 或认证配置。"))
        } finally { onPending(false) }
    }
    if (!mode) return <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" size="sm" onClick={() => setMode("sdl")}>导入 SDL</Button>
        <Button type="button" variant="outline" size="sm" onClick={() => setMode("introspection")}>自动读取结构</Button>
    </div>
    const filtered = preview?.operations.filter(item => [item.root, item.name].join(" ").toLowerCase().includes(filter.toLowerCase()))
    return <div className="grid min-w-0 gap-2 rounded-lg border p-3 text-sm">
        {!preview ? mode === "sdl" ? <SdlFields sdl={sdl} onChange={setSdl} onFile={discover} /> : <p className="wrap-anywhere text-xs text-muted-foreground">
            {source.endpoint ? `确认后将使用当前认证向 ${source.endpoint} 发起一次 Introspection 请求。仅获取结构，不执行业务查询和变更。`
                : "请先填写 GraphQL 地址。"}
        </p> : <>
            {preview.warnings.map((warning, i) => <p key={i} className="text-xs text-warning">{warning}</p>)}
            <Input type="search" aria-label="搜索可导入接口" placeholder="搜索字段名或接口名称" value={filter}
                onChange={event => setFilter(event.target.value)} />
            <div className="grid max-h-56 gap-2 overflow-y-auto">
                {filtered?.length ? filtered.map(item => {
                    const existing = operations.some(op => op.id === item.id)
                    return <label key={item.id} className="flex min-w-0 items-baseline gap-1.5 text-sm">
                        <input type="checkbox" disabled={existing} checked={selected.includes(item)}
                            onChange={event => setSelected(event.target.checked ? [...selected, item] : selected.filter(op => op !== item))} />
                        <span className="wrap-anywhere">{item.kind === "read" ? "Query" : "Mutation"} · {item.root}
                            {existing ? "（已添加）" : ""}</span>
                    </label>
                }) : <p className="text-xs">没有可选接口。</p>}
            </div>
            {!!operations.length && <p className="text-xs text-muted-foreground">
                应用时保留现有接口，并更新来源结构。结构变化可能需要重新绑定工作台。
            </p>}
        </>}
        {error && <p role="alert" className="text-destructive">{error}</p>}
        <div className="flex flex-wrap gap-2">
            {preview ? <Button type="button" size="sm" disabled={!selected.length && (!operations.length || source.schema === preview.schema)}
                onClick={() => { onApply(selected, preview.schema); reset() }}>
                {selected.length ? `加入草稿（${selected.length}）` : "仅更新结构"}
            </Button> : <Button type="button" size="sm" disabled={mode === "sdl" ? !sdl.trim() : !source.endpoint.trim()}
                onClick={() => void discover()}>{mode === "sdl" ? "解析 SDL" : "确认读取结构"}</Button>}
            <Button type="button" variant="ghost" size="sm" onClick={reset}>取消导入</Button>
        </div>
    </div>
}
