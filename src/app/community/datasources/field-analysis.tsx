import { useMutation } from "@tanstack/react-query"
import { sensitiveName } from "@shared/source-sensitivity"
import type { TableAccess } from "@shared/schemas/source-access"
import { canRead, fieldPolicy } from "@shared/schemas/source-access"
import { Button } from "@/components/ui/button"
import { analyzeField } from "@/services/api/source-insights"
import { selectStyle, type TableSettings } from "./source-settings-types"

export function FieldAnalysis({ id, table, rule, hasDraft }: Pick<TableSettings, "id" | "table" | "hasDraft"> & { rule: TableAccess }) {
    const analysis = useMutation({ mutationFn: (field: string) => analyzeField(id, table.name, field), gcTime: 0 })
    const fields = table.columns.filter(c => {
        const col = fieldPolicy(rule, c.name)
        return !sensitiveName(c.name) && canRead(rule, col) && !col?.mask && col?.filter !== false &&
            col?.aggregate !== false && (!c.generated || col?.read === true)
    })
    const result = analysis.data
    return <section className="space-y-2">
        {hasDraft ? <p>请先保存修改，再分析字段。</p> : !fields.length ? <p>没有适合分析的已授权字段。</p> :
            <form className="flex flex-wrap items-center gap-2" onSubmit={e => {
                e.preventDefault()
                const field = new FormData(e.currentTarget).get("field")
                if (typeof field === "string") analysis.mutate(field)
            }}>
                <select name="field" aria-label="分析字段" className={selectStyle} onChange={() => analysis.reset()}>
                    {fields.map(c => <option key={c.name}>{c.name}</option>)}
                </select>
                <Button type="submit" size="sm" variant="outline" disabled={analysis.isPending}>{analysis.isPending ? "分析中…" : "分析字段"}</Button>
            </form>}
        {!hasDraft && analysis.isError && <p role="alert">无法分析，请检查字段权限与连接。</p>}
        {!hasDraft && result && <div role="status" className="space-y-1 rounded-md bg-muted p-3 text-sm wrap-anywhere">
            <p>{analysis.variables} · 抽样 {result.sampled} 条 · 空值 {result.nulls} · 不同值 {result.distinct}</p>
            {result.sensitive && <p>可能含敏感信息，已省略取值。</p>}
            {result.min !== undefined && <p>数值范围 {result.min} 至 {result.max}</p>}
            {!!result.candidates.length && <p>候选值 {result.candidates.join("、")} · 请核实含义后再配置业务字典</p>}
        </div>}
    </section>
}
