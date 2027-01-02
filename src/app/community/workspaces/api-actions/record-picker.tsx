import { useLayoutEffect, useRef, useState } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import type { ApiActionDefinition, ApiRecords, ApiRecordRequest } from "@shared/schemas/api-action"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { NativeSelect } from "@/components/ui/native-select"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { apiErrorMessage } from "@/services/api/http"
import { readActionRecords } from "@/services/api/api-actions"
import { getDatasourceSchema } from "@/services/api/datasources"
import { onWorkspaceResultsReset, schemaQueryKey } from "../../queries"
import { ApiInputFields } from "../runtime/api-inputs"
import { parseInputs, type ApiRawValues } from "../runtime/api-values"
import { accepts, type RecordOption, type Selection, type Target } from "./transfer"

type Props = {
    target: Target; options: RecordOption[]; operation: ApiActionDefinition; destination: string
    apply: (value: Selection) => void; close: () => void
}
type Result = ApiRecords & { params: ApiRecordRequest["params"] }

function ChooseRow({ result, operation, option, apply }: Pick<Props, "operation" | "apply"> & {
    result: Result; option: RecordOption
}) {
    const [from, setFrom] = useState(0)
    const [active, choose] = useState<number>()
    const [mapping, connect] = useState<Record<string, string>>({})
    const row = active === undefined ? undefined : result.rows[active]
    const inputs = operation.inputs.filter(input => !input.list)
    const mappings = inputs.flatMap(({ key }) => mapping[key] ? [{ field: mapping[key], input: key }] : [])
    if (!result.fields.length) return <p role="alert">没有获准传递的字段。</p>
    if (!result.rows.length) return <p role="status">当前基础查询没有可用记录。</p>
    const count = 10
    return <>
        <div className="flex flex-wrap items-center gap-2">
            <span className="mr-auto min-w-0 text-xs wrap-anywhere">{result.sourceName} · 本批 {result.rows.length} 条，选择一条</span>
            {result.rows.length > count && <>
                <Button size="xs" variant="outline" disabled={!from} onClick={() => setFrom(from - count)}>上十条</Button>
                <Button size="xs" variant="outline" disabled={from + count >= result.rows.length} onClick={() => setFrom(from + count)}>下十条</Button>
            </>}
        </div>
        <div className="overflow-hidden rounded-md border [&>[data-slot=table-container]]:max-h-64">
            <Table aria-label="候选记录">
                <TableHeader className="sticky top-0 z-10 bg-muted">
                    <TableRow>
                        <TableHead>选择</TableHead>
                        {result.fields.map(field => <TableHead key={field}>{field}</TableHead>)}
                    </TableRow>
                </TableHeader>
                <TableBody>
                    {result.rows.slice(from, from + count).map((item, index) => <TableRow key={item.rowRef} data-state={row === item ? "selected" : undefined}>
                        <TableCell className="sticky left-0 bg-card">
                            <input type="radio" aria-label={`选择第 ${from + index + 1} 条`} name="record" checked={row === item}
                                onChange={() => { choose(from + index); connect({}) }} />
                        </TableCell>
                        {result.fields.map(field => <TableCell key={field} title={JSON.stringify(item.values[field])}
                            className="max-w-60 truncate">{String(item.values[field] ?? "—")}</TableCell>)}
                    </TableRow>)}
                </TableBody>
            </Table>
        </div>
        {row && <div className="grid min-w-0 gap-2">
            <p className="text-xs text-muted-foreground">已选第 {active! + 1} 条。只映射类型匹配的字段，留空的参数手动填写。</p>
            {inputs.map(input => <label key={input.key} className="grid min-w-0 gap-1.5 sm:grid-cols-[10rem_minmax(0,1fr)] sm:items-center">
                <span className="wrap-anywhere">{input.label || input.key}</span>
                <NativeSelect aria-label={`为 ${input.label || input.key} 选择来源字段`} className="w-full" value={mapping[input.key] ?? ""}
                    onChange={event => connect({ ...mapping, [input.key]: event.target.value })}>
                    <option value="">手动填写</option>
                    {result.fields.filter(field => result.types[field] === input.type && accepts(input, row.values[field])).map(field =>
                        <option key={field} value={field}>{field} · {JSON.stringify(row.values[field])}</option>)}
                </NativeSelect>
            </label>)}
        </div>}
        <Button type="button" className="justify-self-end" disabled={!row || !mappings.length} onClick={() => {
            if (!row || !mappings.length) return
            apply({
                source: [result.sourceName, option.title, option.query.table].join(" · "), datasourceId: option.query.datasourceId,
                transfer: { componentId: option.componentId, params: result.params, mappings, rowRef: row.rowRef },
                values: Object.fromEntries(mappings.map(({ field }) => [field, row.values[field]!])),
            })
        }}>使用所选字段</Button>
    </>
}

function ReadCandidates({ target, operation, option, apply, close }: Pick<Props, "operation" | "target" | "apply" | "close"> & {
    option: RecordOption
}) {
    const { query, componentId } = option
    const client = useQueryClient()
    const sourceId = query.datasourceId
    const schema = useQuery({ queryKey: schemaQueryKey(sourceId), queryFn: ({ signal }) => getDatasourceSchema(sourceId, signal),
        enabled: !!query.api, retry: false })
    const capability = schema.data?.tables.find(t => t.name === query.table)?.api
    const check = useQuery({
        queryKey: ["api-transfer-check", target, componentId, capability?.revision],
        queryFn: ({ signal }) => readActionRecords({ ...target, componentId, checkOnly: true }, signal),
        enabled: !!query.api && query.api.revision === capability?.revision && !!capability.identity && query.fields.includes(capability.identity),
        retry: false, gcTime: 0,
    })
    const [values, change] = useState<ApiRawValues>({})
    const [result, display] = useState<Result>()
    const [error, fail] = useState("")
    const [busy, loading] = useState(false)
    const request = useRef<AbortController | null>(null)
    useLayoutEffect(() => () => { request.current?.abort() }, [])
    useLayoutEffect(() => onWorkspaceResultsReset((owner, id) => {
        if (owner === client && id === sourceId) close()
    }), [sourceId, client, close])
    if (query.api && schema.isPending) return <p role="status">正在读取参数配置…</p>
    if (query.api && (schema.isError || query.api.revision !== capability?.revision)) return <p role="alert">接口已变更或不可用，请重新绑定。</p>
    if (query.api && (!capability?.identity || !query.fields.includes(capability.identity))) {
        return <p role="alert">接口需要设置记录标识，并在此组件中包含该字段。</p>
    }
    if (query.api && check.isPending) return <p role="status">正在检查组件能否提供记录…</p>
    if (query.api && check.isError) return <p role="alert">{apiErrorMessage(check.error, "请检查查询和字段传递权限。")}</p>
    async function read() {
        if (request.current) return
        fail("")
        display(undefined)
        let params
        try {
            if (query.api && capability) params = { inputs: parseInputs(capability.inputs, values) }
        } catch { return fail("请检查查询参数。") }
        const controller = new AbortController()
        request.current = controller
        loading(true)
        try {
            const records = await readActionRecords({ ...target, componentId, params }, controller.signal)
            if (!controller.signal.aborted) display({ ...records, params })
        } catch (error) {
            if (!controller.signal.aborted) fail(apiErrorMessage(error, "记录读取失败。"))
        } finally {
            loading(false)
            request.current = null
        }
    }
    return <>
        <form autoComplete="off" onSubmit={event => { event.preventDefault(); void read() }}>
            <fieldset disabled={busy} className="flex min-w-0 flex-wrap items-end gap-2">
                {capability && <ApiInputFields inputs={capability.inputs} values={values}
                    change={next => { change(next); display(undefined); fail("") }} />}
                <Button type="submit" variant="outline" size="sm">{busy ? "正在读取…" : "读取候选记录"}</Button>
            </fieldset>
        </form>
        {error && <p role="alert" className="text-destructive">{error}</p>}
        {result && <ChooseRow result={result} option={option} operation={operation} apply={apply} />}
    </>
}

export default function RecordPicker(props: Props) {
    const { options, operation, destination, close } = props
    const [id, select] = useState(options[0]?.componentId)
    const option = options.find(item => item.componentId === id)
    return <Dialog open onOpenChange={open => { if (!open) close() }}>
        <DialogContent className="max-h-[92svh] grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-2xl">
            <DialogHeader>
                <DialogTitle>从工作台记录填入</DialogTitle>
                <DialogDescription>按所选组件的基础查询读取首批可传递记录，忽略页面上的临时筛选、排序、分页和显示脚本。原组件保持不变。</DialogDescription>
            </DialogHeader>
            <div className="grid min-w-0 gap-3 overflow-y-auto overscroll-contain px-1 text-sm">
                <p className="wrap-anywhere">目标 · {destination} · {operation.name}</p>
                <label className="grid min-w-0 gap-1.5">来源组件
                    <NativeSelect className="w-full" value={id} onChange={event => select(event.target.value)}>
                        {options.map(choice => <option key={choice.componentId} value={choice.componentId}>{choice.label}</option>)}
                    </NativeSelect>
                </label>
                {option && <ReadCandidates key={option.componentId} {...props} option={option} />}
            </div>
            <DialogFooter><Button type="button" variant="ghost" onClick={close}>取消</Button></DialogFooter>
        </DialogContent>
    </Dialog>
}
