import { useState } from "react"
import { Plus, X } from "lucide-react"
import { apiOperationSchema, type ApiOperation as Operation } from "@shared/schemas/api-source"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import { Textarea } from "@/components/ui/textarea"

type Props = { op: Operation; update: (patch: Partial<Operation>) => void }
type ReplacementProps = { op: Operation; replace: (value: Operation) => void }
const valueTypes = { string: "文本", integer: "整数", number: "数值", boolean: "布尔值" }
const fieldTypes = { ...valueTypes, date: "日期", datetime: "日期时间" }
const pathOf = (path: string) => path ? path.split(".") : []
const inputClasses = "grid min-w-0 gap-1 text-sm"

function ApiFields({ op, update }: Props) {
    const { fields } = op
    return <section className="grid min-w-0 gap-2">
        <div className="flex items-center justify-between">
            <h3 className="text-sm font-medium">返回字段（{fields.length}）</h3>
            <Button type="button" variant="outline" size="sm" disabled={fields.length >= 100}
                onClick={() => update({ fields: [...fields, { key: "", type: "string", path: [] }] })}>
                <Plus />添加字段
            </Button>
        </div>
        {fields.map((field, i) => {
            function patch(value: Partial<typeof field>) {
                const next = { ...field, ...value }
                update({ fields: fields.map((f, j) => i === j ? next : f),
                    identity: op.identity === field.key ? next.key || undefined : op.identity })
            }
            return <div key={i} className="grid min-w-0 gap-1.5 rounded-lg bg-muted/50 p-2">
                <div className="grid grid-cols-[minmax(0,1fr)_5.75rem_auto] items-center gap-1">
                    <Input aria-label={`字段名 ${i+1}`} placeholder="字段名，如 name" value={field.key} required
                        onChange={event => {
                            const key = event.target.value
                            patch({ key, ...(field.path.join(".") === field.key && { path: key ? [key] : [] }) })
                        }} />
                    <NativeSelect aria-label={`字段类型 ${i+1}`} className="w-full" value={field.format ?? field.type}
                        onChange={event => {
                            const value = event.target.value as keyof typeof fieldTypes
                            patch(value === "date" || value === "datetime" ? { type: "string", format: value } : { type: value, format: undefined })
                        }}>
                        {Object.entries(fieldTypes).map(([type, title]) => <option key={type} value={type}>{title}</option>)}
                    </NativeSelect>
                    <Button type="button" variant="ghost" size="icon-sm" aria-label={"移除字段 " + (field.key || i+1)}
                        onClick={() => update({ fields: fields.filter((_, j) => j !== i),
                            identity: op.identity === field.key ? undefined : op.identity })}><X /></Button>
                </div>
                {field.format && <p className="text-xs text-muted-foreground">
                    {field.format === "date" ? "日期格式为 YYYY-MM-DD。" : "日期时间示例为 2026-01-01T09:30:00+08:00，也可使用无时区的本地时间。"}
                </p>}
                <div className="grid grid-cols-2 gap-1.5">
                    <Input aria-label={`字段路径 ${i+1}`} placeholder="相对路径，留空取原值" value={field.path.join(".")}
                        onChange={event => patch({ path: pathOf(event.target.value) })} />
                    <Input aria-label={`字段显示名 ${i+1}`} placeholder="显示名（可选）" value={field.label ?? ""}
                        onChange={event => patch({ label: event.target.value || undefined })} />
                </div>
                <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
                    <label className="flex items-center gap-1"><input type="checkbox" checked={field.ai !== false}
                        onChange={event => patch({ ai: event.target.checked })} />AI 可见结构</label>
                    <label className="flex items-center gap-1"><input type="checkbox" checked={!!field.nullable}
                        onChange={event => patch({ nullable: event.target.checked })} />允许空值</label>
                </div>
            </div>
        })}
        {!!fields.length && <label className={inputClasses}>记录标识
            <NativeSelect className="w-full" value={op.identity ?? ""} onChange={event => update({ identity: event.target.value || undefined })}>
                <option value="">未指定</option>
                {fields.filter(f => f.key).map((f, i) => <option key={i} value={f.key}>{f.label || f.key}</option>)}
            </NativeSelect>
        </label>}
    </section>
}

function ApiParameters({ op, update }: Props) {
    const { inputs } = op
    return <details className="min-w-0 text-sm">
        <summary className="cursor-pointer">请求参数（{inputs.length}）</summary>
        <div className="mt-2 grid min-w-0 gap-2">
            {inputs.map((input, i) => {
                function patch(value: Partial<typeof input>) {
                    update({ inputs: inputs.map((p, j) => i === j ? { ...input, ...value } : p) })
                }
                return <div key={i} className="grid min-w-0 gap-2 rounded-lg bg-muted/50 p-2">
                    <div className="flex items-center gap-2">
                        <Input aria-label={`参数名 ${i+1}`} placeholder="如 keyword" value={input.key} required
                            onChange={event => patch({ key: event.target.value })} />
                        <label className="flex shrink-0 items-center gap-1 text-xs"><input type="checkbox" checked={!!input.required} disabled={input.location === "path"}
                            onChange={event => patch({ required: event.target.checked })} />必填</label>
                        <Button type="button" variant="ghost" size="icon-sm" aria-label={"移除参数 " + (input.key || i+1)}
                            onClick={() => update({ inputs: inputs.filter((_, j) => j !== i) })}><X /></Button>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                        {!op.root && <NativeSelect aria-label={`参数位置 ${i+1}`} className="w-full"
                            value={input.location ?? (op.method === "GET" ? "query" : "body")}
                            onChange={event => patch({ location: event.target.value as typeof input.location,
                                ...(event.target.value === "path" && { required: true }) })}>
                            <option value="query">Query</option><option value="path">Path</option>
                            <option value="body">JSON Body</option><option value="header">Header</option>
                        </NativeSelect>}
                        <NativeSelect aria-label={`参数类型 ${i+1}`} className="w-full" value={input.type}
                            onChange={event => patch({ type: event.target.value as typeof input.type })}>
                            {Object.entries(valueTypes).map(([type, title]) => <option key={type} value={type}>{title}</option>)}
                        </NativeSelect>
                    </div>
                </div>
            })}
            <Button type="button" variant="outline" size="sm" disabled={inputs.length >= 100}
                onClick={() => update({ inputs: [...inputs, { key: "", type: "string" }] })}><Plus />添加参数</Button>
        </div>
    </details>
}

function ApiPagination({ op, update }: Props) {
    const { page } = op
    return <div className="grid grid-cols-2 gap-2">
        <label className={inputClasses + " col-span-full"}>分页方式
            <NativeSelect className="w-full" value={page.kind}
                onChange={e => update({ page: { kind: e.target.value as typeof page.kind } })}>
                <option value="none">无分页</option><option value="page">页码</option>
                <option value="offset">偏移量</option><option value="cursor">游标</option>
            </NativeSelect>
        </label>
        {page.kind !== "none" && <>
            {(["position", "size"] as const).map(key => <label key={key} className={inputClasses}>
                {key === "size" ? "每页数量参数" : "分页位置参数"}
                <NativeSelect className="w-full" required value={page[key] ?? ""}
                    onChange={event => update({ page: { ...page, [key]: event.target.value } })}>
                    <option value="">选择请求参数</option>
                    {op.inputs.map((input, i) => <option key={i} value={input.key}>{input.key}</option>)}
                </NativeSelect>
            </label>)}
            {page.kind === "cursor" && <label className={inputClasses + " col-span-full"}>下一游标路径
                <Input placeholder={op.root ? "如 pageInfo.endCursor" : "如 data.next"} required value={page.next?.join(".") ?? ""}
                    onChange={event => update({ page: { ...page, next: pathOf(event.target.value) } })} />
            </label>}
            <label className={inputClasses}>总数路径
                <Input placeholder={op.root ? "如 totalCount" : "如 data.total"} value={page.total?.join(".") ?? ""}
                    onChange={event => update({ page: { ...page, total: event.target.value ? pathOf(event.target.value) : undefined } })} />
            </label>
            <label className={inputClasses}>后续页标志路径
                <Input placeholder={op.root ? "如 pageInfo.hasNextPage" : "如 data.hasMore"} value={page.more?.join(".") ?? ""}
                    onChange={event => update({ page: { ...page, more: event.target.value ? pathOf(event.target.value) : undefined } })} />
            </label>
        </>}
    </div>
}

function AdvancedOptions({ op, replace }: ReplacementProps) {
    const [text, setText] = useState<string>()
    const [invalid, setInvalid] = useState(false)
    if (text === undefined) return <Button type="button" variant="link" size="sm" className="justify-self-start px-0"
        onClick={() => setText(JSON.stringify(op, null, 2))}>编辑高级配置（JSON）</Button>
    return <div className="grid gap-2">
        <p className="text-xs text-muted-foreground">可配置固定参数、排序和业务成功条件。请勿粘贴凭证。应用后替换当前接口草稿。</p>
        <Textarea className="max-h-80 min-h-44 font-mono text-xs" aria-label="接口 JSON" autoComplete="off"
            value={text} onChange={event => setText(event.target.value)} />
        {invalid && <p role="alert" className="text-xs text-destructive">接口定义无效，请检查结构并保留接口标识。</p>}
        <div className="flex gap-2">
            <Button type="button" size="sm" onClick={() => {
                try {
                    const result = apiOperationSchema.safeParse(JSON.parse(text))
                    if (result.success && result.data.id === op.id && result.data.root === op.root && (!op.root ||
                        result.data.kind === op.kind && result.data.method === op.method && result.data.path === op.path)) {
                        replace(result.data)
                        setText(undefined)
                        setInvalid(false)
                        return
                    }
                } catch { /* Invalid draft stays editable. */ }
                setInvalid(true)
            }}>应用 JSON</Button>
            <Button type="button" variant="ghost" size="sm" onClick={() => { setText(undefined); setInvalid(false) }}>取消编辑</Button>
        </div>
    </div>
}

export function ApiOperationFields({ op, update, replace }: Props & ReplacementProps) {
    return <div className="grid min-w-0 gap-3">
        <div className="grid grid-cols-[minmax(0,1fr)_6rem] gap-2">
            <label className={inputClasses}>接口名称
                <Input placeholder="如 查询会员" required maxLength={120} value={op.name} onChange={e => update({ name: e.target.value })} />
            </label>
            <label className={inputClasses}>用途
                <NativeSelect className="w-full" value={op.kind} disabled={!!op.root} onChange={e => update(e.target.value === "write" ?
                    { kind: "write", automatic: false, order: undefined, page: { kind: "none" }, method: op.method === "GET" ? "POST" : op.method }
                    : { kind: "read" })}>
                    <option value="read">查询</option><option value="write">操作</option>
                </NativeSelect>
            </label>
        </div>
        {op.root ? <p className="text-sm wrap-anywhere text-muted-foreground">
            {op.kind === "read" ? "Query" : "Mutation"} · {op.root}
        </p> : <div className="grid grid-cols-[6rem_minmax(0,1fr)] gap-2">
            <label className={inputClasses}>方法
                <NativeSelect className="w-full" value={op.method} onChange={e => update({ method: e.target.value as Operation["method"] })}>
                    {apiOperationSchema.shape.method.options.map(method =>
                        <option key={method} disabled={op.kind === "write" ? method === "GET" : !["GET", "POST"].includes(method)}>{method}</option>)}
                </NativeSelect>
            </label>
            <label className={inputClasses}>相对路径
                <Input placeholder="/users 或 /users/{id}" value={op.path} maxLength={1024} onChange={e => update({ path: e.target.value })} />
            </label>
        </div>}
        <label className={inputClasses}>业务说明
            <Input placeholder="说明用途、参数或操作影响" value={op.description ?? ""} maxLength={800}
                onChange={e => update({ description: e.target.value || undefined })} />
        </label>
        <ApiParameters op={op} update={update} />
        <label className={inputClasses}>返回数据路径
            <Input placeholder={op.root ? "如 nodes，留空取当前字段" : "如 data.items，留空取根节点"}
                value={op.result.join(".")} onChange={e => update({ result: pathOf(e.target.value) })} />
        </label>
        {op.root && <p className="wrap-anywhere text-xs text-muted-foreground">
            返回数据和分页路径从 data.{op.root} 开始填写，省略这个前缀。
        </p>}
        <ApiFields op={op} update={update} />
        {op.kind === "read" && <ApiPagination op={op} update={update} />}
        <AdvancedOptions op={op} replace={replace} />
        <div className="flex flex-wrap gap-x-4 gap-y-2 text-sm">
            <label className="flex items-center gap-1"><input type="checkbox" checked={op.enabled}
                onChange={event => update({ enabled: event.target.checked })} />启用接口</label>
            <label className="flex items-center gap-1"><input type="checkbox" checked={op.ai}
                onChange={event => update({ ai: event.target.checked })} />允许 AI 发现</label>
            {op.kind === "read" && <label className="flex items-center gap-1"><input type="checkbox" checked={op.automatic}
                onChange={event => update({ automatic: event.target.checked })} />允许自动读取</label>}
        </div>
    </div>
}
