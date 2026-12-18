import { useQuery } from "@tanstack/react-query"
import { DATABASE_HISTORY_LIMIT, type DatabaseHistory } from "@shared/schemas/database-history"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { databaseApi } from "@/services/api/database"
import { ApiRecords } from "./api-actions/records"

const operations = { insert: "新增", update: "更新", delete: "删除" }
const states = {
    pending: "待确认", executing: "执行中", succeeded: "已成功", failed: "已失败", cancelled: "已取消", expired: "已过期",
    unknown: "结果未知", reviewed_present: "人工核对已写入", reviewed_absent: "人工核对未写入",
}

function DatabaseRecord({ item }: { item: DatabaseHistory[number] }) {
    const { kind, state, executionId, operation, count, createdAt } = item
    return <li className="grid gap-1 py-3 wrap-anywhere">
        <div className="flex flex-wrap items-center justify-between gap-1.5">
            <span className="font-medium">{kind === "form" ? "表单" : "SQL"} · {operations[operation]}
                {state === "succeeded" ? ` ${count} 条` : ` · 预检 ${count} 条`}</span>
            <span className={state === "unknown" || state === "failed" ? "text-destructive" : undefined}>{states[state]}</span>
        </div>
        <span className="text-xs text-muted-foreground">{new Date(createdAt).toLocaleString()} · 执行编号 {executionId}</span>
        {state === "unknown" && <p className="text-xs text-warning">请先核对原数据库，避免重复提交。
            {operation === "insert" && "再次预览相同新增内容可登记核对结果。"}</p>}
    </li>
}

function DatabaseRecords({ workspaceId }: { workspaceId: string }) {
    const history = useQuery({
        queryKey: ["database-history", workspaceId],
        queryFn: ({ signal }) => databaseApi.history(workspaceId, signal),
        retry: false, gcTime: 0, refetchOnMount: "always",
    })
    return <div className="grid min-w-0 gap-1 text-sm">
        <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">最近 {DATABASE_HISTORY_LIMIT} 次数据库操作</span>
            <Button size="xs" variant="outline" disabled={history.isFetching} onClick={() => void history.refetch()}>刷新记录</Button>
        </div>
        {history.isError ? <p role="alert" className="text-destructive">读取失败，请刷新记录。</p> :
            history.isPending ? <p role="status">正在读取…</p> :
            history.data.length ? <ul className="divide-y">{history.data.map(item => <DatabaseRecord key={item.executionId} item={item} />)}</ul> :
            <p className="py-4 text-center text-muted-foreground">暂无数据库操作记录</p>}
    </div>
}

export default function OperationHistory({ workspaceId, close }: { workspaceId: string; close: () => void }) {
    return <Dialog open onOpenChange={open => { if (!open) close() }}>
        <DialogContent className="max-h-[90dvh] grid-cols-1 grid-rows-[auto_minmax(0,1fr)] sm:max-w-xl">
            <DialogHeader className="pr-6">
                <DialogTitle>操作记录</DialogTitle>
                <DialogDescription>查看当前工作台的执行结果。恢复工作台版本不会撤销这些操作。</DialogDescription>
            </DialogHeader>
            <Tabs defaultValue="database" className="min-h-0">
                <TabsList variant="line" aria-label="操作类型">
                    <TabsTrigger value="database">数据库</TabsTrigger>
                    <TabsTrigger value="api">API 接口</TabsTrigger>
                </TabsList>
                <TabsContent value="database" className="overflow-auto overscroll-contain">
                    <DatabaseRecords workspaceId={workspaceId} />
                </TabsContent>
                <TabsContent value="api" className="overflow-auto overscroll-contain">
                    <ApiRecords workspaceId={workspaceId} expanded />
                </TabsContent>
            </Tabs>
        </DialogContent>
    </Dialog>
}
