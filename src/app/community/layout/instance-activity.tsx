import { useState } from "react"
import { useMutation, useQuery } from "@tanstack/react-query"
import { eventNames } from "@shared/schemas/instance-activity"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { ConfirmDialog } from "@/components/common/confirm-dialog"
import { getInstanceActivity, revokeOtherSessions } from "@/services/api/instance"

type Report = Awaited<ReturnType<typeof getInstanceActivity>>

function Usage({ usage, restrictedOrigins, production, databaseUnknown, apiUnresolved }: Report) {
    const quota = (n: number, max?: number) => n.toLocaleString() + (max === undefined ? "（未限额）" : " / " + max.toLocaleString())
    return <>
        <p className="text-muted-foreground">{production ? "生产模式" : "常规模式"} · {restrictedOrigins ? "已限制模型服务地址" : "未配置模型地址白名单"}</p>
        <section aria-label="模型用量" className="space-y-1 rounded-lg border p-3">
            <h3 className="font-medium">今日模型用量 · {usage.day} UTC</h3>
            <p>请求 {quota(usage.requests, usage.dailyRequests)} · 令牌 {quota(usage.tokens, usage.dailyTokens)}</p>
            <p className="text-caption text-muted-foreground">另有 {usage.reserved.toLocaleString()} 个预留令牌，策略拒绝 {usage.denied} 次。缺少用量时按预估计入。</p>
        </section>
        {!!(databaseUnknown || apiUnresolved) && <p role="status" className="text-warning">
            待核对的数据库操作 {databaseUnknown} 笔，接口操作 {apiUnresolved} 笔。请核对原工作台的操作记录或直接提交的 SQL 回执，确认结果前请勿重复提交。
        </p>}
    </>
}

function Sessions({ count, refresh }: { count: number; refresh: () => void }) {
    const [confirm, setConfirm] = useState(false)
    const revoke = useMutation({
        mutationFn: revokeOtherSessions,
        onSettled() { setConfirm(false); refresh() },
    })
    return <section>
        <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-medium">有效会话 {count} 个</h3>
            <Button size="sm" variant="outline" disabled={count < 2 || revoke.isPending}
                onClick={() => setConfirm(true)}>退出其他会话</Button>
        </div>
        {revoke.data && <p role="status">已退出 {revoke.data.revoked} 个其他会话。</p>}
        {revoke.isError && <p role="alert">未能确认退出结果，请刷新查看。</p>}
        <ConfirmDialog open={confirm} onOpenChange={setConfirm} pending={revoke.isPending}
            title="退出其他会话？" description="保留当前会话。其他设备或浏览器需要重新登录。"
            confirmLabel="确认退出" onConfirm={() => revoke.mutate()} />
    </section>
}

export function InstanceActivity({ close }: { close: () => void }) {
    const [pages, setPages] = useState<number[]>([])
    const before = pages.at(-1)
    const report = useQuery({
        queryKey: ["instance-activity", before], gcTime: 0, retry: false,
        queryFn: ({ signal }) => getInstanceActivity(before, signal),
    })
    const { data } = report
    const next = data?.next
    return <Dialog open onOpenChange={open => { if (!open) close() }}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto text-label">
            <DialogHeader>
                <DialogTitle>实例与会话</DialogTitle>
                <DialogDescription>查看当前实例的使用情况和最近 30 天的关键请求。HTTP 状态仅代表请求处理结果。</DialogDescription>
            </DialogHeader>
            {report.isError ? <p role="alert">读取实例活动失败。</p>
                : report.isPaused ? <p role="status">当前离线。</p>
                : !data ? <p role="status">正在读取…</p>
                : <>
                    <Sessions count={data.sessions} refresh={() => { setPages([]); if (!before) void report.refetch() }} />
                    <Usage {...data} />
                    <p className="text-caption text-muted-foreground">Community {data.releaseVersion} · 存储版本 {data.storageVersion}</p>
                    <section aria-label="请求记录">
                        {data.auditIncomplete && <p role="alert">本次运行有请求记录未能保存。</p>}
                        {!data.events.length && <p>暂无记录。</p>}
                        <ul className="max-h-60 divide-y overflow-auto">
                            {data.events.map(event => <li key={event.id} className="flex items-center gap-2 py-2">
                                <span className="flex-1">{eventNames[event.kind]}</span>
                                <span className={event.status >= 400 ? "text-destructive" : ""}>{event.status}</span>
                                <time className="text-caption text-muted-foreground" dateTime={event.time}>{new Date(event.time).toLocaleString()}</time>
                            </li>)}
                        </ul>
                    </section>
                </>}
            <div className="flex flex-wrap justify-end gap-2">
                <Button variant="ghost" size="sm" disabled={report.isFetching} onClick={() => {
                    if (before) setPages([])
                    else void report.refetch()
                }}>刷新记录</Button>
                {before && <Button variant="outline" size="sm" onClick={() => setPages(pages.slice(0, -1))}>上一页</Button>}
                {next && <Button variant="outline" size="sm" onClick={() => setPages([...pages, next])}>更早记录</Button>}
            </div>
        </DialogContent>
    </Dialog>
}
