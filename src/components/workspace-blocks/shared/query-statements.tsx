import { useEffect, useEffectEvent, useState } from "react"
import { Check, Copy } from "lucide-react"
import type { QueryDetails } from "@shared/schemas/workspace-results"
import { isApiEngine } from "@shared/schemas/datasource"
import { Button } from "@/components/ui/button"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { queryEvidence } from "./query-evidence"
import type { BlockResult, QueryInspection } from "./types"

const engines = { file: "文件 · SQLite", sqlite: "SQLite", mysql: "MySQL", postgresql: "PostgreSQL", rest: "REST API", graphql: "GraphQL" }
const modes = { count: "统计查询结果行数", tableTotal: "统计分页前的总条数", rows: "读取当前结果" }
const features = {
    custom: "自定义查询", group: "分组或聚合", distinct: "去重", filters: "条件筛选", sort: "排序",
    link: "图表明细", related: "关联记录", selection: "选中行",
}
const types = { string: "文本", number: "数值", boolean: "布尔值", null: "空值" }

function CopySql({ sql }: { sql: string }) {
    const [state, setState] = useState<"idle" | "done" | "error">("idle")
    useEffect(() => {
        if (state === "idle") return
        const timer = setTimeout(() => setState("idle"), 2400)
        return () => clearTimeout(timer)
    }, [state])
    async function copy() {
        try { await navigator.clipboard.writeText(sql); setState("done") }
        catch { setState("error") }
    }
    return <Button type="button" size="sm" variant="outline" onClick={copy}>
        {state === "done" ? <Check /> : <Copy />}
        <span aria-live="polite">{state === "done" ? "已复制" : state === "error" ? "请手动复制" : "复制 SQL"}</span>
    </Button>
}

function Statement({ detail, source }: { detail: QueryDetails; source?: string }) {
    const { mode, table, engine, parameters, sql, page } = detail
    return <div className="min-w-0 space-y-4">
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 wrap-anywhere">
            <dt className="text-muted-foreground">数据源</dt><dd>{[source, engines[engine]].filter(Boolean).join(" · ")}</dd>
            <dt className="text-muted-foreground">{isApiEngine(engine) ? "接口" : "主表"}</dt><dd>{table}</dd>
            <dt className="text-muted-foreground">查询说明</dt><dd>{[modes[mode], ...detail.features.map(key => features[key])].join(" · ")}</dd>
            {page && <><dt className="text-muted-foreground">读取范围</dt>
                <dd>从第 {page.offset + 1} 条开始，最多显示 {page.limit} 条
                    {page.extraRow && <p className="mt-1 text-xs text-muted-foreground">多读取 1 条，用于判断是否还有数据。</p>}
                </dd></>}
        </dl>
        {!sql ? <p role="status" className="rounded-lg bg-muted p-3 text-muted-foreground">
            当前无法展示查询语句和参数。
        </p> : <>
            <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                    <h3 className="font-medium">{isApiEngine(engine) ? "快照查询 · SQLite" : "SQL 模板"}</h3>
                    <CopySql sql={sql} />
                </div>
                <pre tabIndex={0} className="max-h-[46dvh] overflow-auto rounded-lg border bg-muted/40 p-3 font-mono text-xs leading-6 break-words whitespace-pre-wrap select-text"><code>{sql}</code></pre>
                {isApiEngine(engine) && <p className="text-xs text-muted-foreground">按接口字段展示逻辑查询，已省略内部存储和上游请求参数。</p>}
                {engine === "postgresql" && <p className="text-xs text-muted-foreground">已省略连接配置中的 Schema 限定名。</p>}
            </div>
            {!!parameters.length && <details className="rounded-lg border px-3 py-2">
                <summary className="cursor-pointer font-medium">查询参数（{parameters.length}）</summary>
                <p className="my-2 text-xs text-muted-foreground">按绑定顺序列出类型，参数值不会返回或复制。</p>
                <ol className="grid grid-cols-2 gap-2 text-xs">
                    {parameters.map(({ type }, i) => <li key={i}>
                        <code className="mr-2 text-muted-foreground">{engine === "postgresql" ? "$" : "#"}{i + 1}</code>{types[type]}
                    </li>)}
                </ol>
            </details>}
        </>}
    </div>
}

function Request({ read, source, result }: { result?: BlockResult; read: QueryInspection["read"]; source?: string }) {
    const [detail, setDetail] = useState<QueryDetails>()
    const [failed, setFailed] = useState(false)
    const [attempt, retry] = useState(0)
    const request = useEffectEvent(read)
    useEffect(() => {
        const controller = new AbortController()
        const { signal } = controller
        request(signal).then(result => { if (!signal.aborted) setDetail(result) },
            () => { if (!signal.aborted) setFailed(true) })
        return () => controller.abort()
    }, [attempt])
    if (failed) return <div className="space-y-3">
        <p role="alert">无法读取当前查询详情，请检查工作台版本和数据源权限。</p>
        <Button type="button" variant="outline" onClick={() => { setFailed(false); retry(n => n + 1) }}>重试</Button>
    </div>
    if (!detail) return <p role="status">正在读取查询详情…</p>
    const notes = result && queryEvidence(detail, result.inspection?.query, result.rows, result.hasMore, result.transforms)
    return <>
        {notes && notes.length > 0 && <section aria-label="结果核对" className="mb-4 space-y-1 rounded-lg bg-muted/60 p-3 text-xs leading-5 wrap-anywhere">
            <h3 className="font-medium">结果核对</h3>
            {notes.map(note => <p key={note}>{note}</p>)}
        </section>}
        <Statement detail={detail} source={source} />
    </>
}

export default function Statements({ inspection, result }: { inspection: QueryInspection; result: BlockResult }) {
    const { read, secondary, sourceName } = inspection
    const main = <Request result={result} read={read} source={sourceName} />
    if (!secondary) return main
    return <Tabs defaultValue="main" className="min-w-0 gap-4">
        <TabsList className="w-full">
            <TabsTrigger value="main">数据查询</TabsTrigger>
            <TabsTrigger value="secondary">{secondary.label}</TabsTrigger>
        </TabsList>
        <TabsContent value="main">{main}</TabsContent>
        <TabsContent value="secondary">{secondary.read
            ? <Request read={secondary.read} source={sourceName} />
            : <p className="text-muted-foreground">{secondary.note}</p>}</TabsContent>
    </Tabs>
}
