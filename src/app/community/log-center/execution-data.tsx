import { useState } from "react"
import { Copy } from "lucide-react"
import type { AgentLogStep } from "@shared/schemas/agent-log"
import { Button } from "@/components/ui/button"

export function CopyData({ value, label }: { value: unknown; label: string }) {
    const [status, setStatus] = useState("")
    async function copy() {
        try {
            await navigator.clipboard.writeText(typeof value === "string" ? value : JSON.stringify(value, null, 2))
            setStatus("已复制")
        } catch {
            setStatus("无法复制，请手动选择内容")
        }
    }
    return <div className="flex flex-wrap items-center gap-2">
        <Button variant="outline" size="xs" onClick={copy}><Copy />{label}</Button>
        <span role="status" className="text-label text-muted-foreground">{status}</span>
    </div>
}

export function LogValue({ value }: { value: unknown }) {
    return <pre tabIndex={0} className="max-h-[55dvh] min-w-0 overflow-y-auto rounded-lg bg-muted/70 p-3 font-mono text-label leading-5 whitespace-pre-wrap wrap-anywhere select-text">
        {typeof value === "string" ? value : JSON.stringify(value, null, 2)}
    </pre>
}

function Changes({ items }: { items: unknown[] }) {
    return <ol aria-label="变更对比" className="grid min-w-0 gap-3">
        {items.map((item, index) => {
            if (!item || typeof item !== "object" || !("path" in item) || !("before" in item || "after" in item))
                return <li key={index}><LogValue value={item} /></li>
            const path = Array.isArray(item.path) ? item.path.join(".") : JSON.stringify(item.path)
            return <li key={index} className="grid min-w-0 gap-2">
                <code className="text-nav wrap-anywhere">{path || "根节点"}</code>
                <div className="grid min-w-0 grid-cols-1 gap-2 @min-[680px]:grid-cols-2">
                    <div className="min-w-0"><p className="mb-1 text-label text-muted-foreground">变更前</p>
                        {"before" in item ? <LogValue value={item.before} /> : <span>无此项</span>}
                    </div>
                    <div className="min-w-0"><p className="mb-1 text-label text-muted-foreground">变更后</p>
                        {"after" in item ? <LogValue value={item.after} /> : <span>无此项</span>}
                    </div>
                </div>
            </li>
        })}
    </ol>
}

const fields = new Map(Object.entries({
    context: "请求上下文", system: "系统提示词", tools: "可用工具", issues: "诊断问题",
    changes: "变更对比", args: "调用参数", input: "输入", output: "输出", result: "返回结果", feedback: "反馈",
    submission: "模型提交", validation: "校验反馈", usage: "调用用量", tool: "工具",
    taskProgress: "任务进度", isolated: "私有隔离", purpose: "请求用途", protocol: "调用协议", toolCatalog: "工具目录",
    finish: "结束条件", previousCall: "对照调用序号", origin: "差异来源", rejected: "提交被拒绝", source: "诊断来源",
    repair: "局部修正", code: "结果代码", ok: "工具返回成功", callIndex: "批内下标", revision: "修订版本",
    count: "条目数",
}))

function Field({ name, value }: { name: string; value: AgentLogStep["data"][string] }) {
    const [open, setOpen] = useState(false)
    const label = name === "system" && typeof value === "boolean" ? "系统调度" : fields.get(name)
    if (value === null || typeof value === "boolean" || typeof value === "number" ||
        typeof value === "string" && value.length <= 64 && !value.includes("\n")) {
        return <p className="flex flex-wrap items-baseline gap-x-3">
            <span className="text-muted-foreground">{label ?? name}</span>
            <code className="min-w-0 whitespace-pre-wrap select-text">{JSON.stringify(value)}</code>
        </p>
    }
    return <details className="min-w-0 rounded-lg border bg-card" onToggle={event => setOpen(event.currentTarget.open)}>
        <summary className="cursor-pointer p-2 text-nav font-medium hover:text-primary">
            {label ?? name}
            <span className="ml-2 font-mono text-label font-normal text-muted-foreground">
                {label && name}{Array.isArray(value) && ` [${value.length}]`}
            </span>
        </summary>
        {open && <div className="grid min-w-0 grid-cols-1 gap-2 px-2 pb-2">
            <CopyData label="复制内容" value={value} />
            {name === "changes" && Array.isArray(value) && value.length > 0
                ? <Changes items={value} /> : <LogValue value={value} />}
        </div>}
    </details>
}

export function ExecutionData({ data }: { data: AgentLogStep["data"] }) {
    const items = Object.entries(data)
    if (!items.length) return <p className="text-nav text-muted-foreground">此步骤没有额外数据。</p>
    return <div className="grid min-w-0 grid-cols-1 gap-2">
        {items.map(([name, value]) => <Field key={name} name={name} value={value} />)}
    </div>
}
