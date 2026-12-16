import { useState } from "react"
import { useQueryClient } from "@tanstack/react-query"
import type { DatabasePreview, DatabaseStatus } from "@shared/schemas/database"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import { Input } from "@/components/ui/input"
import { Button } from "@/components/ui/button"
import { databaseApi } from "@/services/api/database"
import { resetWorkspaceResults } from "../../queries"

export function Rows({ rows, names }: { rows: WorkspaceQueryRow[]; names: string[] }) {
    return <div className="max-h-60 overflow-auto rounded-md border" data-testid="sql-results">
        <table className="w-full text-left text-label">
            <thead className="sticky top-0 bg-muted"><tr>{names.map(name =>
                <th key={name} className="px-3 py-2 font-medium whitespace-nowrap">{name}</th>)}</tr></thead>
            <tbody>{rows.map((row, i) => <tr key={i} className="border-t">
                {names.map(name => <td key={name} className="max-w-80 min-w-24 px-3 py-1.5 whitespace-pre-wrap wrap-anywhere">
                    {JSON.stringify(row[name]) ?? "—"}
                </td>)}
            </tr>)}</tbody>
        </table>
        {!rows.length && <p className="p-4 text-center text-muted-foreground">没有匹配的记录</p>}
    </div>
}

const labels = { insert: "新增", update: "更新", delete: "删除" }
const outcomes = {
    pending: "尚未提交。请取消本次授权，重新核对后再操作。",
    executing: "数据库正在处理，请稍后查询状态。",
    succeeded: "已执行",
    cancelled: "已取消，未写入。", failed: "操作未生效，请重新核对数据、授权或工作台版本。",
    reviewed_present: "已人工核对并登记为已写入。", reviewed_absent: "已人工核对并登记为未写入。",
    expired: "授权已过期，未写入。", unknown: "提交结果未知。请核对原数据库，避免重复操作。",
}

export function Approval({ preview, sourceLabel, sql, onCancel, onBusy, state, setState, onConfirm, canConfirm = true }: {
    sourceLabel?: string
    preview: DatabasePreview; sql?: string; onCancel: () => void; onBusy: (busy: boolean) => void
    onConfirm?: () => void; canConfirm?: boolean
    state?: DatabaseStatus["state"]; setState: (state: DatabaseStatus["state"]) => void
}) {
    const client = useQueryClient()
    const [tableConfirmation, setConfirmation] = useState("")
    const [busy, setBusy] = useState(false)
    const { table, changes, operation, highRisk, count, executionId, token } = preview
    const label = labels[operation]
    async function run(action: "confirm" | "status") {
        if (action === "confirm") {
            if (!canConfirm) return
            onConfirm?.()
        }
        setBusy(true)
        onBusy(true)
        try {
            const result = action === "confirm" ? await databaseApi.execute({
                executionId, token, confirmed: true, ...(highRisk && { tableConfirmation }),
            }) : await databaseApi.status(executionId)
            setState(result.state)
            if (result.state === "succeeded") resetWorkspaceResults(client, preview.datasourceId)
        } catch {
            try {
                const status = await databaseApi.status(executionId)
                setState(status.state)
                if (status.state === "succeeded") resetWorkspaceResults(client, preview.datasourceId)
            } catch { setState("unknown") }
        } finally { setBusy(false); onBusy(false) }
    }
    const pending = state === "executing" || state === "unknown"
    return <section className="grid min-w-0 gap-3">
        <div className="grid gap-1 wrap-anywhere">
            <h3 className="font-medium">{sourceLabel ?? preview.source} · {table} · {label} {count} 条记录</h3>
            <span className="text-caption text-muted-foreground">数据源 ID {preview.datasourceId}</span>
        </div>
        {sql && <pre className="max-h-28 overflow-auto rounded-md bg-muted p-3 font-mono text-label whitespace-pre-wrap wrap-anywhere">{sql}</pre>}
        {state ? <div role="status" className="grid gap-2">
            <p>{state === "succeeded" ? `已${label} ${count} 条记录。` : outcomes[state]}</p>
            {state === "unknown" && operation === "insert" && (
                <p>请先查询执行状态。若仍未知，再次预览同一批新增时可登记人工核对结果。</p>
            )}
            <span className="text-caption text-muted-foreground">执行编号 {executionId}</span>
            {pending && <Button variant="outline" disabled={busy} onClick={() => run("status")}>查询执行状态</Button>}
        </div> : <>
            <Rows names={operation === "insert" ? ["新增值"] : operation === "delete" ? ["将删除的记录"] : ["修改前", "预计修改后"]}
                rows={changes.map(({ before, after }) => operation === "insert" ? { 新增值: after } as WorkspaceQueryRow
                    : operation === "delete" ? { 将删除的记录: before } as WorkspaceQueryRow : { 修改前: before, 预计修改后: after })} />
            <p className="text-label text-destructive">将写入原数据库，工作台撤销和历史恢复无法回退数据。授权有效至 {new Date(preview.expiresAt).toLocaleTimeString()}。</p>
            {preview.priorInsertAt !== undefined && <p role="alert" className="text-destructive">
                在 {new Date(preview.priorInsertAt).toLocaleString()} 已有相同内容的新增成功或人工核对记录。再次提交可能产生重复数据。
            </p>}
            {highRisk && <label className="grid gap-1 text-label">{preview.priorInsertAt !== undefined ? "如需再次新增" : "批量或无条件写入"}，请输入表名「{table}」确认
                <Input autoComplete="off" value={tableConfirmation} onChange={event => setConfirmation(event.target.value)} />
            </label>}
        </>}
        <div className="flex flex-wrap justify-end gap-2">
            <Button variant="outline" disabled={busy} onClick={onCancel}>{state && state !== "pending" ? sql ? "返回编辑" : "关闭" : "取消写入"}</Button>
            {!state && <Button variant="destructive" disabled={!canConfirm || busy || (highRisk && tableConfirmation !== table)} onClick={() => run("confirm")}>
                {busy ? "正在提交…" : `确认${label} ${count} 条`}
            </Button>}
        </div>
    </section>
}
