import { useState, type FormEvent } from "react"
import { Search, SlidersHorizontal, X } from "lucide-react"
import { logFilterSchema, logKindSchema, type LogFilter, type LogPage } from "@shared/schemas/log-center"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover"
import { modelLabel, resultLabel } from "./log-labels"
import { eventResults, kindLabels } from "./event-labels"

type FilterProps = {
    filter: LogFilter
    models: LogPage["models"]
    apply(filter: LogFilter): void
}

function localDate(time?: number) {
    if (time === undefined) return ""
    return new Date(time - new Date(time).getTimezoneOffset() * 60000).toISOString().slice(0, 16)
}

function AdvancedFilters({ models, filter, apply }: FilterProps) {
    const [open, setOpen] = useState(false)
    const [invalid, setInvalid] = useState(false)
    const selected = filter.provider && filter.model ? { provider: filter.provider, model: filter.model } : undefined
    const choices = selected && !models.some(m => m.provider === selected.provider && m.model === selected.model)
        ? [selected, ...models] : models
    const active = selected || filter.from !== undefined || filter.until !== undefined
    function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault()
        const fields = new FormData(event.currentTarget)
        const [provider, model] = String(fields.get("model") ?? "").split("/")
        const date = (name: string) => fields.get(name) ? new Date(String(fields.get(name))).getTime() : undefined
        const result = logFilterSchema.safeParse({
            ...filter,
            provider: provider || undefined, model, from: date("from"), until: date("until"),
        })
        if (!result.success) return setInvalid(true)
        apply(result.data)
        setOpen(false)
    }
    return (
        <Popover open={open} onOpenChange={next => { setOpen(next); setInvalid(false) }}>
            <PopoverTrigger render={<Button variant="outline" aria-pressed={!!active} aria-label="更多筛选"
                className="h-9 bg-card aria-pressed:border-primary aria-pressed:text-primary aria-expanded:bg-muted @max-[500px]:size-9 @max-[500px]:p-0" />}>
                <SlidersHorizontal /><span className="@max-[500px]:hidden">更多筛选</span>
            </PopoverTrigger>
            <PopoverContent align="end" className="max-h-[min(90dvh,var(--available-height))] w-[min(20rem,calc(100vw-2rem))] overflow-y-auto rounded-xl p-4">
                <PopoverTitle>更多筛选</PopoverTitle>
                <form onSubmit={submit} onChange={() => setInvalid(false)} className="grid min-w-0 gap-3">
                    {(!filter.kind || filter.kind === "ai") && <label className="grid min-w-0 gap-1.5 text-nav">模型指纹
                        <NativeSelect className="w-full min-w-0" name="model"
                            defaultValue={selected ? selected.provider + "/" + selected.model : ""}>
                            <option value="">全部模型</option>
                            {choices.map(m => <option key={m.provider + m.model} value={m.provider + "/" + m.model}>{modelLabel(m)}</option>)}
                        </NativeSelect>
                    </label>}
                    <label className="grid min-w-0 gap-1.5 text-nav">开始时间
                        <Input type="datetime-local" name="from" defaultValue={localDate(filter.from)} />
                    </label>
                    <label className="grid min-w-0 gap-1.5 text-nav">截止时间
                        <Input type="datetime-local" name="until" defaultValue={localDate(filter.until)} />
                    </label>
                    {invalid && <p role="alert" className="text-nav text-destructive">请检查时间范围，截止时间应晚于开始时间。</p>}
                    <div className="flex justify-end gap-2">
                        <Button type="button" variant="ghost" onClick={() => setOpen(false)}>取消</Button>
                        <Button type="submit">应用筛选</Button>
                    </div>
                </form>
            </PopoverContent>
        </Popover>
    )
}

function resultsFor(kind: LogFilter["kind"]) {
    if (kind === "ai") return resultLabel
    if (kind === "operation") return eventResults
    if (kind === "runtime") return { failed: eventResults.failed }
    if (kind === "query") return { succeeded: eventResults.succeeded, failed: eventResults.failed, cancelled: eventResults.cancelled }
    return { ...resultLabel, ...eventResults }
}

function LogKinds({ filter, apply }: Omit<FilterProps, "models">) {
    function select(kind: LogFilter["kind"]) {
        if (kind === filter.kind) return
        apply({ ...filter, kind, outcome: undefined,
            ...(kind && kind !== "ai" && { model: undefined, provider: undefined }) })
    }
    return <div role="group" aria-label="日志类型"
        className="flex h-9 items-center rounded-lg bg-muted p-1 @max-[770px]:w-full">
        {[undefined, ...logKindSchema.options].map(kind =>
            <Button key={kind ?? "all"} variant="ghost" size="sm" aria-pressed={filter.kind === kind}
                className="flex-1 px-3 text-muted-foreground aria-pressed:bg-card aria-pressed:text-foreground aria-pressed:shadow-xs @max-[300px]:px-2"
                onClick={() => select(kind)}>
                {kind ? kindLabels[kind] : "全部"}
            </Button>)}
    </div>
}

export function LogFilters(props: FilterProps) {
    const { filter, apply } = props
    const [draft, setDraft] = useState("")
    const id = filter.id ?? draft
    const [invalid, setInvalid] = useState(false)
    function search(text: string, submitted: boolean) {
        const value = text.trim().toLowerCase() || undefined
        const result = logFilterSchema.safeParse({ ...filter, id: value })
        setInvalid(submitted && !result.success)
        setDraft(result.success ? "" : text)
        if (result.success && value !== filter.id) apply(result.data)
        else if (!result.success && filter.id) apply({ ...filter, id: undefined })
    }
    return (
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <LogKinds filter={filter} apply={apply} />
            <form className="relative ml-auto min-w-0 flex-1 @min-[770px]:max-w-sm" onSubmit={event => { event.preventDefault(); search(id, true) }}>
                <Input value={id} aria-label="请求或链路编号" placeholder="搜索编号" title="粘贴完整的请求或链路编号" aria-invalid={invalid}
                    onChange={event => search(event.target.value, false)} className="h-9 border-border bg-card pr-9 pl-9 text-nav @max-[322px]:pr-6 @max-[322px]:pl-7" />
                <Button variant="ghost" size="icon-sm" className="absolute top-1 left-1 text-muted-foreground" aria-label="搜索编号" type="submit">
                    <Search />
                </Button>
                {id && <Button variant="ghost" size="icon-sm" className="absolute top-1 right-1" aria-label="清空编号"
                    onClick={() => search("", false)}><X /></Button>}
            </form>
            <NativeSelect aria-label="执行结果" className="w-28 bg-card @max-[370px]:w-24 [&>select]:h-9 [&>select]:border-border"
                value={filter.outcome ?? ""} onChange={event => apply(logFilterSchema.parse({ ...filter, outcome: event.target.value || undefined }))}>
                <option value="">全部结果</option>
                {Object.entries(resultsFor(filter.kind)).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </NativeSelect>
            <AdvancedFilters {...props} />
            {invalid && <p role="alert" className="w-full text-nav text-destructive">请填写完整编号，点击日志中的请求编号可查看并复制。</p>}
        </div>
    )
}

export function AppliedFilters({ filter, apply, reset }: Omit<FilterProps, "models"> & { reset(): void }) {
    const model = filter.provider && filter.model ? modelLabel({ provider: filter.provider, model: filter.model }) : undefined
    const times = [filter.from, filter.until].map(value => localDate(value).replace("T", " "))
    const combined = [filter.kind, model, times.some(Boolean), filter.id, filter.outcome].filter(Boolean).length > 1
    if (!model && !times.some(Boolean) && !combined) return null
    return <div className="flex flex-wrap items-center gap-2">
        {model && <Button size="sm" variant="secondary" onClick={() => apply({ ...filter, model: undefined, provider: undefined })}>
            {model}<X /><span className="sr-only">移除模型筛选</span>
        </Button>}
        {times.some(Boolean) && <Button size="sm" variant="secondary" className="h-auto min-h-7 whitespace-normal"
            onClick={() => apply({ ...filter, from: undefined, until: undefined })}>
            {times[0] || "不限"} 至 {times[1] || "不限"}<X /><span className="sr-only">移除时间筛选</span>
        </Button>}
        {combined && <Button variant="ghost" size="sm" onClick={reset}>重置</Button>}
    </div>
}
