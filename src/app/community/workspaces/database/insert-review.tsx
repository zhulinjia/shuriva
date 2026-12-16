import { useState } from "react"
import type { InsertReview, DatabaseInput, ReconcileInsert } from "@shared/schemas/database"
import { Button } from "@/components/ui/button"
import { NativeSelect } from "@/components/ui/native-select"
import { Input } from "@/components/ui/input"
import { databaseApi } from "@/services/api/database"
import { apiErrorMessage } from "@/services/api/http"

export type Review = { review: InsertReview; input: DatabaseInput }

export function InsertReviewPanel({ pending, busy, onBusy, onClose, ready = true }: {
    pending: Review; busy: boolean; onBusy: (busy: boolean) => void; onClose: (message?: string) => void; ready?: boolean
}) {
    const { review, input } = pending
    const { executionId, source, table, count, createdAt, expiresAt, reviewToken, legacy } = review
    const [outcome, setOutcome] = useState("")
    const [name, setName] = useState("")
    const [priorId, setPriorId] = useState("")
    const [error, setError] = useState("")
    const valid = (outcome === "present" || outcome === "absent") && name === table && (!legacy || priorId === executionId)

    async function record() {
        if (!valid || busy || !ready) return
        onBusy(true)
        try {
            const receipt: ReconcileInsert = {
                executionId, reviewToken, expiresAt, input, confirmed: true, tableConfirmation: name,
                outcome: outcome === "present" ? "present" : "absent", ...(legacy && { legacyConfirmation: priorId }),
            }
            const result = await databaseApi.reconcile(receipt)
            if (result.executionId !== executionId || result.outcome !== outcome) throw new Error()
            onClose(outcome === "present" ? "已登记为已写入，请勿重复新增。" : "已登记为未写入。如需新增，请重新预览并确认。")
        } catch (error) {
            setError(apiErrorMessage(error, "无法确认是否登记成功，请重新核对。"))
        } finally { onBusy(false) }
    }

    return <section className="grid gap-3 text-label wrap-anywhere">
        <h3 className="font-medium">核对上次新增</h3>
        <p>{source} · {table} · {count} 条记录<br />{new Date(createdAt).toLocaleString()} · 执行编号 {executionId}</p>
        <p className="text-caption text-muted-foreground">数据源 ID {review.datasourceId}</p>
        <p>{legacy ? "旧记录没有可比对的字段信息，已暂停此表新增。请按执行编号核对整批记录。" :
            "上次新增结果未知，已暂停重复提交。请在原数据库核对整批记录，无法确定时请暂不登记。"}</p>
        {!legacy && <details>
            <summary className="cursor-pointer">查看本次提交的内容</summary>
            <pre className="max-h-36 overflow-auto whitespace-pre-wrap wrap-anywhere">{("sql" in input ? input.sql : JSON.stringify(input.values, null, 2))}</pre>
        </details>}
        <p>登记只更新工作台的核对记录，不会写入业务数据库。</p>
        <label className="grid gap-1">核对结果
            <NativeSelect value={outcome} disabled={busy} onChange={e => setOutcome(e.target.value)}>
                <option value="">请选择核对结果</option>
                <option value="present">已写入</option>
                <option value="absent">未写入</option>
            </NativeSelect>
        </label>
        <label className="grid gap-1">确认表名
            <Input autoComplete="off" placeholder={table} disabled={busy} value={name} onChange={e => setName(e.target.value)} />
        </label>
        {legacy && <label className="grid gap-1">确认上次执行编号
            <Input autoComplete="off" disabled={busy} value={priorId} onChange={e => setPriorId(e.target.value)} />
        </label>}
        {error && <p role="alert" className="text-destructive">{error}</p>}
        <div className="flex flex-wrap justify-end gap-2">
            <Button variant="outline" disabled={busy} onClick={() => onClose()}>暂不登记</Button>
            <Button disabled={busy || !valid || !ready} onClick={record}>登记核对结果</Button>
        </div>
    </section>
}
