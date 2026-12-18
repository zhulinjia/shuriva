import { useState } from "react"
import type { ApiOperation } from "@shared/schemas/api-source"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { importApi } from "@/services/api/api-sources"
import { apiErrorMessage } from "@/services/api/http"
import { createClientId } from "@/lib/client-id"

type Import = Awaited<ReturnType<typeof importApi>>

export function ApiImport({ onImport }: { onImport: (operations: ApiOperation[], endpoint?: string) => void }) {
    const [format, setFormat] = useState<"curl" | "openapi">()
    const [text, setText] = useState("")
    const [loading, setLoading] = useState(false)
    const [error, setError] = useState("")
    const [preview, setPreview] = useState<Import>()
    const [chosen, setChosen] = useState<ApiOperation[]>([])
    function reset() {
        setError("")
        setText("")
        setPreview(undefined)
        setChosen([])
        setFormat(undefined)
    }
    async function parse(file?: File) {
        if (!format || loading) return
        setError("")
        setLoading(true)
        try {
            if (file && file.size > 1_000_000) return setError("文档过大，请选择 1 MB 以内的文件。")
            const result = await importApi(format, file ? await file.text() : text)
            setPreview(result)
            setChosen(result.operations.length === 1 ? result.operations : [])
        } catch (err) {
            setError(apiErrorMessage(err, "解析失败，请检查请求或文档。"))
        } finally {
            setText("")
            setLoading(false)
        }
    }
    if (!format) return <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" size="sm" onClick={() => setFormat("curl")}>粘贴 cURL</Button>
        <Button type="button" variant="outline" size="sm" onClick={() => setFormat("openapi")}>导入 OpenAPI</Button>
    </div>
    return <fieldset disabled={loading} className="grid min-w-0 gap-2 rounded-lg border p-3 text-sm">
        {!preview ? <>
            {format === "openapi" && <Input aria-label="选择 OpenAPI 文件" type="file" accept=".json,.yaml,.yml"
                onChange={event => {
                    const file = event.target.files?.[0]
                    event.target.value = ""
                    if (file) void parse(file)
                }} />}
            <Textarea aria-label="导入内容" autoComplete="off" className="max-h-40 min-w-0 font-mono text-xs"
                placeholder={format === "curl" ? "curl https://example.com/users" : "也可粘贴 OpenAPI 文档"}
                value={text} maxLength={1_000_000} onChange={event => setText(event.target.value)} />
            <p className="text-xs text-muted-foreground">请先移除凭证和敏感值。解析不会调用外部接口。</p>
        </> : <>
            {preview.endpoint && <p className="break-all text-xs">建议的服务地址 {preview.endpoint}，请核对后使用。</p>}
            {preview.warnings.map((warning, i) => <p key={i} className="text-xs text-warning">{warning}</p>)}
            {preview.operations.length ? <div className="grid max-h-48 gap-1 overflow-y-auto">
                {preview.operations.map(op => <label key={op.id} className="flex items-baseline gap-2">
                    <input type="checkbox" checked={chosen.includes(op)}
                        onChange={event => setChosen(event.target.checked ? [...chosen, op] : chosen.filter(o => o !== op))} />
                    <span className="wrap-anywhere">{op.name} · {op.method} {op.path}</span>
                </label>)}
            </div> : <p>没有可导入的接口。</p>}
        </>}
        {error && <p role="alert" className="text-destructive">{error}</p>}
        <div className="flex flex-wrap gap-2">
            {preview ? <Button type="button" size="sm" disabled={!chosen.length}
                onClick={() => {
                    const added = format === "curl" ? chosen.map(item => ({
                        ...item, id: "op_" + createClientId().replaceAll("-", ""),
                    })) : chosen
                    onImport(added, preview.endpoint)
                    reset()
                }}>加入草稿（{chosen.length}）</Button>
                : <Button type="button" size="sm" disabled={!text.trim()}
                    onClick={() => void parse()}>{loading ? "正在解析…" : "解析接口"}</Button>}
            <Button type="button" size="sm" variant="ghost" onClick={reset}>取消导入</Button>
        </div>
    </fieldset>
}
