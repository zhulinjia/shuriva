import { useRef, useState } from "react"
import type { ApiReceipt, ApiResolve } from "@shared/schemas/api-action"
import { Button } from "@/components/ui/button"
import { NativeSelect } from "@/components/ui/native-select"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { apiErrorMessage } from "@/services/api/http"
import { resolveAction } from "@/services/api/api-actions"
import { useApiRecords } from "./use-api-records"

const status = {
    dispatching: "正在发送", succeeded: "已成功", failed: "已失败", accepted: "已受理，等待核对", unknown: "结果未知，等待核对",
}

function Verification({ item, close, reload }: { item: ApiReceipt; close: () => void; reload: () => void }) {
    const [outcome, choose] = useState<ApiResolve["outcome"]>()
    const [verified, check] = useState(false)
    const [busy, setBusy] = useState(false)
    const lock = useRef(false)
    const [error, fail] = useState("")
    async function submit() {
        if (lock.current || !outcome || !verified) return
        lock.current = true
        setBusy(true)
        try {
            await resolveAction({ workspaceId: item.workspaceId, id: item.id, verified: true, outcome })
            close()
        } catch (err) { fail(apiErrorMessage(err, "无法确认登记结果，请刷新记录。")) }
        finally {
            reload()
            setBusy(false)
            lock.current = false
        }
    }
    return <Dialog open onOpenChange={open => { if (!busy && !open) close() }}>
        <DialogContent showCloseButton={!busy}>
            <DialogHeader>
                <DialogTitle>核对执行结果</DialogTitle>
                <DialogDescription>请先到目标系统核实。这里仅登记结果，不会再次发送操作。</DialogDescription>
            </DialogHeader>
            <p className="text-sm wrap-anywhere">{item.operationName} · {new Date(item.createdAt).toLocaleString()}<br />回执 {item.id}</p>
            <fieldset className="grid min-w-0 gap-3 text-sm" disabled={busy}>
                <label className="grid gap-1">实际结果
                    <NativeSelect className="w-full" value={outcome ?? ""} onChange={event => {
                        const next = event.target.value
                        choose(next === "succeeded" || next === "failed" ? next : undefined)
                        check(false)
                    }}>
                        <option value="">请选择</option>
                        <option value="succeeded">执行成功</option>
                        <option value="failed">执行失败</option>
                    </NativeSelect>
                </label>
                <label className="flex items-center gap-2">
                    <input type="checkbox" checked={verified} onChange={event => check(event.target.checked)} />我已在目标系统核对本次结果
                </label>
            </fieldset>
            {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
            <DialogFooter>
                <Button variant="ghost" disabled={busy} onClick={close}>取消</Button>
                <Button disabled={!verified || !outcome || busy} onClick={submit}>确认登记</Button>
            </DialogFooter>
        </DialogContent>
    </Dialog>
}

export function ApiRecords({ workspaceId, expanded }: { workspaceId: string; expanded?: boolean }) {
    const history = useApiRecords(workspaceId)
    return <ReceiptList history={history} alwaysOpen={expanded} />
}

export function ReceiptList({ history, disabled, alwaysOpen }: {
    history: ReturnType<typeof useApiRecords>; disabled?: boolean; alwaysOpen?: boolean
}) {
    const [selected, select] = useState<string>()
    const [expanded, expand] = useState(false)
    const current = history.data?.find(item => item.id === selected)
    const pending = history.data?.some(item => ["unknown", "accepted", "dispatching"].includes(item.state))
    const open = alwaysOpen || pending || expanded
    const reload = () => { void history.refetch() }
    return <div className="grid gap-1.5 border-t pt-2 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
            {alwaysOpen ? <span>{history.isPending ? "正在读取…" : !history.data?.length && !history.isError ?
                "暂无接口操作记录" : "接口操作记录"}</span> :
            <Button variant="ghost" size="xs" aria-expanded={!!open} onClick={() => expand(!expanded)} disabled={pending}>
                操作记录（{history.data?.length ?? 0}）
            </Button>}
            {history.isError && <p role="alert" className="text-destructive">记录读取失败，已暂停操作。</p>}
            <Button size="xs" variant="outline" disabled={history.isFetching} onClick={reload}>刷新记录</Button>
        </div>
        {open && <div className={alwaysOpen ? "grid divide-y" : "grid max-h-64 divide-y overflow-y-auto"}>
            {history.data?.map(item => <div key={item.id} className="flex flex-wrap items-center gap-2 py-2">
                <p className="min-w-0 flex-1 wrap-anywhere">{item.operationName} · {new Date(item.createdAt).toLocaleString()}
                    <span className="block text-muted-foreground">回执 {item.id}</span>
                </p>
                <span>{status[item.state]}{item.verified ? "（人工核对）" : ""}</span>
                {["accepted", "unknown"].includes(item.state) && <Button size="xs" variant="outline"
                    disabled={disabled || history.isError || history.isFetching} onClick={() => select(item.id)}>核对结果</Button>}
            </div>)}
        </div>}
        {current && !disabled && ["accepted", "unknown"].includes(current.state) &&
            <Verification item={current} close={() => select(undefined)} reload={reload} />}
    </div>
}
