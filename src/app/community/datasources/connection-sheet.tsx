import { skipToken, useQuery } from "@tanstack/react-query"
import type { ConnectionCheck, ConnectionDetails } from "@shared/schemas/datasource-maintenance"
import { readConnection } from "@/services/api/datasource-maintenance"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from "@/components/ui/sheet"
import { connectionCheckKey } from "../queries"
import { NetworkConnectionFields, SqlitePath } from "./database-connection-form"
import { schemaChanges, useConnectionChange, type LastCheck, type MaintenanceActions } from "./use-connection-change"
import { engineName } from "./source-display"

type Props = MaintenanceActions & {
    close: () => void
    pending: boolean
}

const stateNames = { ok: "连接正常", changed: "结构待核对", failed: "检查失败" }

export function ConnectionStatus({ id, hint }: { id: string; hint?: string }) {
    const { data: last } = useQuery<LastCheck>({ queryKey: connectionCheckKey(id), queryFn: skipToken, gcTime: 0 })
    if (!last) return hint ?? null
    const detail = stateNames[last.state] + " · 上次检查 " + new Date(last.checkedAt).toLocaleString("zh-CN", { hour12: false })
    return <span className={"block truncate text-xs " + (last.state === "ok" ? "text-success" : "text-warning")} title={detail}>{detail}</span>
}

function TestResult({ result }: { result: ConnectionCheck }) {
    return <div role="status" className={schemaChanges(result) ? "text-warning" : "text-success"}>
        测试连接成功。{!result.complete && "结构读取不完整。"}
        {schemaChanges(result) && <span>新增 {result.added.length} 张、变更 {result.changed.length} 张、缺少 {result.removed.length} 张表。</span>}
        {!result.canSave && result.impact !== null && "请先核对数据库结构，当前不能切换连接。"}
    </div>
}

function ConnectionForm({ details, ...props }: Props & { details: ConnectionDetails }) {
    const { engine } = details.connection
    const { pending } = props
    const state = useConnectionChange(details, props)
    const { moving, edited, result, error, confirmed, setConfirmed, action, run, empty, toggleEmpty } = state
    const impact = result ? result.impact : moving ? undefined : details.impact
    const workspaces = impact?.workspaces
    const submit = edited ? "保存并重连" : "重新连接"
    return <form className="grid min-h-0 grid-rows-[minmax(0,1fr)_auto]" onSubmit={event => {
        event.preventDefault()
        const button = (event.nativeEvent as SubmitEvent).submitter
        void run(button instanceof HTMLButtonElement && button.value === "save")
    }}>
        <div className="@container space-y-4 overflow-y-auto overscroll-contain p-4 sm:p-5">
            <fieldset disabled={pending} onChange={state.resetCheck}
                className="grid min-w-0 gap-3 @min-[290px]:grid-cols-2">
                <label className="col-span-full grid gap-1.5">
                    数据源名称
                    <Input value={state.name} placeholder="如 订单库" required maxLength={120}
                        onChange={event => state.setName(event.target.value)} />
                </label>
                {engine === "sqlite" ? <SqlitePath path={state.path} setPath={state.setPath} /> :
                    state.fields && <>
                        <NetworkConnectionFields engine={engine} fields={state.fields} onChange={state.changeNetwork}
                            passwordMode={empty ? "empty" : moving ? "required" : "keep"} />
                        <label className="col-span-full flex items-center gap-2">
                            <input type="checkbox" checked={empty} onChange={event => toggleEmpty(event.target.checked)} />
                            使用空密码
                        </label>
                        {moving && <p className="col-span-full text-xs text-warning">连接目标已变更，请重新填写密码或明确选择空密码。</p>}
                    </>}
            </fieldset>
            <div className="grid gap-1.5 border-t pt-3 text-xs leading-5 text-muted-foreground">
                {impact === null && <p className="text-warning">存在无法读取的工作台，请先修复后再切换连接目标。</p>}
                {workspaces && <p>{!workspaces.length ? "暂无关联工作台。" :
                    `以下 ${workspaces.length} 个工作台会继续使用此连接`}</p>}
                {!!workspaces?.length && <ul className="max-h-28 overflow-y-auto overscroll-contain">
                    {workspaces.map(workspace => <li className="wrap-anywhere" key={workspace.id}>
                        {workspace.title}{workspace.trashedAt && "（回收站）"}
                    </li>)}
                </ul>}
                {edited && <p>连接配置更新后，写入需重新授权。</p>}
            </div>
        </div>
        <div className="grid max-h-[45dvh] gap-2 overflow-y-auto border-t p-4 text-xs leading-5 sm:px-5">
            {error && <p role="alert" className="wrap-anywhere text-destructive">{error}</p>}
            {result && <TestResult result={result} />}
            {moving && !result && !pending && <p>更换目标前请先测试新连接。测试不会保存配置。</p>}
            {moving && result?.canSave && impact && <label className="flex items-start gap-2 text-sm">
                <input type="checkbox" className="mt-1" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />
                确认切换到上述目标{impact.workspaces.length > 0 && `，以上 ${impact.workspaces.length} 个工作台将读取新数据库`}
            </label>}
            <div className="flex flex-wrap justify-end gap-2">
                <Button type="submit" value="test" variant="outline" disabled={pending} className="mr-auto">
                    {action === "test" ? "测试中…" : "测试连接"}
                </Button>
                <Button type="button" variant="ghost" disabled={pending} onClick={props.close}>取消</Button>
                <Button type="submit" value="save" disabled={pending || !state.allowSave}>
                    {action === "save" ? "连接中…" : submit}
                </Button>
            </div>
        </div>
    </form>
}

export function ConnectionSheet(props: Props) {
    const details = useQuery({
        queryKey: ["source-connection", props.id], queryFn: ({ signal }) => readConnection(props.id, signal),
        gcTime: 0, staleTime: Infinity, retry: false,
    })
    return <Sheet open onOpenChange={open => { if (!open && !props.pending) props.close() }}>
        <SheetContent showCloseButton={!props.pending} className="gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-xl">
            <SheetHeader className="border-b pr-12">
                <SheetTitle>连接设置{details.data && " · " + engineName[details.data.connection.engine]}</SheetTitle>
                <SheetDescription className="text-xs">
                    <ConnectionStatus id={props.id} hint="测试只检查连接与结构，不会保存配置。" />
                </SheetDescription>
            </SheetHeader>
            {details.data ? <ConnectionForm details={details.data} {...props} /> :
                details.isError ? <div role="alert" className="p-4">
                    读取连接配置失败。<Button variant="outline" size="sm" onClick={() => void details.refetch()}>重试</Button>
                </div> : <p role="status" className="p-4">正在读取配置…</p>}
        </SheetContent>
    </Sheet>
}
