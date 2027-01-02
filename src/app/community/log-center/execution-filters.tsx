import { useState, type FormEvent } from "react"
import { Search } from "lucide-react"
import { agentLogFilterSchema, type AgentLogFilter } from "@shared/schemas/agent-log"
import type { WorkspaceSummary } from "@shared/schemas/workspace-summary"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import { localDate, providers, resultLabel } from "./log-labels"

export function ExecutionFilters({ filter, workspaces, apply }: {
    filter: AgentLogFilter
    workspaces: readonly WorkspaceSummary[]
    apply: (filter: AgentLogFilter) => void
}) {
    const [error, setError] = useState("")
    function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault()
        const fields = new FormData(event.currentTarget)
        const value = (name: string) => String(fields.get(name) ?? "").trim().toLowerCase() || undefined
        const time = (name: string) => fields.get(name) ? new Date(String(fields.get(name))).getTime() : undefined
        const workspace = value("workspace")
        const result = agentLogFilterSchema.safeParse({
            id: value("id"), conversationId: value("conversationId"), provider: value("provider"), outcome: value("outcome"),
            ...(workspace === "unassigned" ? { scope: workspace } : { workspaceId: workspace }),
            from: time("from"), until: time("until"),
        })
        if (!result.success) {
            const field = result.error.issues[0]?.path[0]
            setError(field === "id" ? "请填写完整的请求或链路编号。" : field === "conversationId" ? "请填写完整的对话编号。"
                : "请检查筛选范围，截止时间应晚于开始时间。")
            return
        }
        apply(result.data)
    }
    return <form aria-label="筛选 AI 执行日志" onSubmit={submit} onChange={() => setError("")}
        className="grid grid-cols-1 gap-3 text-nav @min-[510px]:grid-cols-2 @min-[950px]:grid-cols-4 [&_label]:grid [&_label]:min-w-0 [&_label]:gap-1.5">
        <label>请求或链路编号
            <Input name="id" autoComplete="off" placeholder="输入完整编号" defaultValue={filter.id} />
        </label>
        <label>对话编号
            <Input name="conversationId" autoComplete="off" placeholder="输入完整对话编号" defaultValue={filter.conversationId} />
        </label>
        <label>工作台范围
            <NativeSelect name="workspace" className="w-full min-w-0" defaultValue={filter.workspaceId ?? filter.scope ?? ""}>
                <option value="">全部工作台及未归属记录</option>
                <option value="unassigned">未归属工作台</option>
                {workspaces.map(({ id, title }) => <option key={id} value={id}>{title} · {id.slice(0, 8)}</option>)}
            </NativeSelect>
        </label>
        <label>执行结果
            <NativeSelect name="outcome" className="w-full" defaultValue={filter.outcome ?? ""}>
                <option value="">全部结果</option>
                {Object.entries(resultLabel).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </NativeSelect>
        </label>
        <label>开始时间
            <Input type="datetime-local" name="from" defaultValue={localDate(filter.from)} />
        </label>
        <label>截止时间
            <Input type="datetime-local" name="until" defaultValue={localDate(filter.until)} />
        </label>
        <label>模型服务
            <NativeSelect name="provider" className="w-full" defaultValue={filter.provider ?? ""}>
                <option value="">全部服务</option>
                {Object.entries(providers).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </NativeSelect>
        </label>
        <div className="flex items-end justify-end gap-2">
            <Button type="reset" variant="ghost" onClick={() => { setError(""); apply({}) }}>重置</Button>
            <Button type="submit"><Search />筛选</Button>
        </div>
        {error && <p role="alert" className="col-span-full text-destructive">{error}</p>}
    </form>
}
