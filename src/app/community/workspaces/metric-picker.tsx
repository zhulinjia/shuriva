import { useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { Plus } from "lucide-react"
import { isMetricAllowed } from "@shared/business-metric"
import type { WorkspaceDocument } from "@shared/schemas/workspace"
import { aggregateLabels } from "@/components/workspace-blocks/shared/query-description"
import { Button } from "@/components/ui/button"
import { NativeSelect } from "@/components/ui/native-select"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { getDatasourceSchema } from "@/services/api/datasources"
import { schemaQueryKey } from "../queries"
import { metricSourceAvailable } from "./business-display"
import { appendBusinessMetric } from "./component-management"

type Props = {
    document: WorkspaceDocument
    sourceNames: ReadonlyMap<string, string>
    select: (next: WorkspaceDocument) => void
    disabled: boolean
}

function MetricOptions({ document, source, add, close }: {
    source: string; add: Props["select"]; close: () => void
} & Pick<Props, "document">) {
    const [selected, setSelected] = useState("")
    const [daily, setDaily] = useState(false)
    const [error, setError] = useState("")
    const schema = useQuery({
        queryKey: schemaQueryKey(source), queryFn: ({ signal }) => getDatasourceSchema(source, signal), retry: false, refetchOnMount: "always",
    })
    if (schema.isFetching || schema.isPending) return <p role="status">正在读取已确认指标…</p>
    if (schema.isError || schema.data.warnings.length) return <div className="grid gap-2">
        <p role="alert">数据源结构读取不完整，暂时无法使用指标。</p>
        <Button variant="outline" onClick={() => void schema.refetch()}>重新读取</Button>
    </div>
    const { preferences } = schema.data
    const rules = preferences.semantics?.filter(rule => isMetricAllowed(rule, preferences) &&
        metricSourceAvailable(schema.data, rule))
    if (!rules?.length) return <p className="text-sm text-muted-foreground">
        暂无可用指标。请在数据源的「业务规则」中为字段设置聚合方式，确认并保存后再添加。
    </p>
    const rule = selected ? rules.find(rule => rule.id === selected) : rules[0]
    const current = rule?.metric
    const trend = !!current?.timeField && daily
    return <>
        <label className="grid min-w-0 gap-1.5">已确认指标
            <NativeSelect className="w-full" value={rule?.id ?? ""} onChange={event => {
                setSelected(event.target.value)
                setDaily(false)
                setError("")
            }}>
                {!rule && <option value="">请选择指标</option>}
                {rules.map(item => <option key={item.id} value={item.id}>{item.label} · {item.table}.{item.field}</option>)}
            </NativeSelect>
        </label>
        {rule && current && <div className="grid gap-2.5">
            <p className="text-xs text-muted-foreground wrap-anywhere">
                {aggregateLabels[current.fn]}{rule.unit && " · 单位 " + rule.unit}
                {rule.displayScale && (rule.displayScale === "cents" ? " · 分转元" : " · 元转万元")}
                {!!current.filters.length && " · " + current.filters.length + " 项固定条件"}
                {current.timeField && " · 时间字段 " + current.timeField}
            </p>
            <label className="grid gap-1.5">展示方式
                <NativeSelect className="w-full" value={trend ? "daily" : "value"} onChange={e => setDaily(e.target.value === "daily")}>
                    <option value="value">单值指标卡</option>
                    <option value="daily" disabled={!current.timeField}>按日趋势{!current.timeField && "（需设置时间字段）"}</option>
                </NativeSelect>
            </label>
        </div>}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <DialogFooter className="flex-row justify-end">
            <Button variant="outline" onClick={close}>取消</Button>
            <Button disabled={!rule} onClick={() => {
                if (!rule) return
                try {
                    add(appendBusinessMetric(document, rule, source, trend))
                } catch (reason) {
                    setError(reason instanceof Error ? reason.message : "请核对指标与工作台配置。")
                }
            }}>添加到布局</Button>
        </DialogFooter>
    </>
}

export function MetricPicker({ document, sourceNames, select, disabled }: Props) {
    const [source, setSource] = useState("")
    const sources = [...new Set(document.queries.filter(query => !query.api).map(query => query.datasourceId))]
    if (!sources.length) return null
    const close = () => setSource("")
    return <Dialog open={!!source} onOpenChange={open => setSource(open ? sources[0]! : "")}>
        <DialogTrigger render={<Button type="button" variant="outline" disabled={disabled} className="mr-auto" />}>
            <Plus />添加指标
        </DialogTrigger>
        {source && <DialogContent className="max-h-[90dvh] grid-cols-1 overflow-auto sm:max-w-md">
            <DialogHeader className="pr-6">
                <DialogTitle>添加指标</DialogTitle>
                <DialogDescription>引用已绑定数据源的指标。后续查询会使用该指标当前的固定条件。</DialogDescription>
            </DialogHeader>
            <label className="grid min-w-0 gap-1.5">指标来源
                <NativeSelect className="w-full" value={source} onChange={event => setSource(event.target.value)}>
                    {sources.map(id => <option value={id} key={id}>{sourceNames.get(id) ?? id}</option>)}
                </NativeSelect>
            </label>
            <MetricOptions key={source} source={source} document={document} close={close} add={next => { select(next); close() }} />
        </DialogContent>}
    </Dialog>
}
