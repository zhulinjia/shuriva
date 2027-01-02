import { useEffect, useEffectEvent, useRef, useState } from "react"
import { Check, ChevronDown, RefreshCw } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover"
import type { BlockResult } from "./types"

type RefreshProps = { result: BlockResult; paused?: boolean }
const intervals = [
    { seconds: 0, label: "关闭" },
    { seconds: 30, label: "每 30 秒" },
    { seconds: 60, label: "每分钟" },
    { seconds: 300, label: "每 5 分钟" },
] as const

export function WorkspaceRefresh(props: RefreshProps) {
    const key = props.result.autoRefreshKey
    return key ? <RefreshControl key={key} {...props} /> : null
}

function RefreshControl({ result, paused }: RefreshProps) {
    const trigger = useRef<HTMLButtonElement>(null)
    const [open, setOpen] = useState(false)
    const [seconds, setSeconds] = useState(0)
    const { label } = intervals.find(option => option.seconds === seconds) ?? intervals[0]
    const busy = result.pending || result.refreshing
    const unavailable = paused || result.refreshPaused || result.status !== "ready"
    const tick = useEffectEvent(() => {
        if (!seconds || unavailable || open || busy || document.hidden || !navigator.onLine) return
        if (trigger.current?.closest("section")?.querySelector("details[open]")) return
        if (document.querySelector('[role="dialog"], [role="alertdialog"], [data-slot="popover-content"], [data-slot="dropdown-menu-content"], [data-slot="context-menu-content"]')) return
        result.refresh("automatic")
    })
    useEffect(() => {
        if (!seconds) return
        const timer = window.setInterval(tick, seconds * 1000)
        return () => window.clearInterval(timer)
    }, [seconds, result.updatedAt])

    if (!seconds && result.status !== "ready") return null
    const last = result.sourceUpdatedAt ? "接口最近取数 " + new Date(result.sourceUpdatedAt).toLocaleString() : result.updatedAt ? "上次更新 " + new Date(result.updatedAt).toLocaleTimeString() : undefined
    const status = seconds && unavailable ? "已暂停" : label
    return (
        <div role="group" aria-label="刷新设置" className="inline-flex shrink-0 items-center rounded-md hover:bg-muted/60">
            <Button type="button" variant="ghost" size="icon-sm" className="rounded-r-none"
                aria-label="立即刷新" title={["立即刷新", last].filter(Boolean).join(" · ")}
                disabled={result.status !== "ready" || result.refreshPaused || busy} aria-busy={busy} onClick={() => result.refresh()}>
                <RefreshCw aria-hidden="true" className={result.refreshing ? "motion-safe:animate-spin" : undefined} />
            </Button>
            <Popover open={open} onOpenChange={setOpen}>
                <PopoverTrigger render={<Button ref={trigger} type="button" variant="ghost" size="icon-sm"
                    className="relative w-6 rounded-l-none before:absolute before:left-0 before:h-3 before:border-l" />}
                    aria-label="自动刷新" aria-busy={result.refreshing} aria-description={status}
                    title={["自动刷新", status, last].filter(Boolean).join(" · ")}>
                    <ChevronDown aria-hidden="true" className="size-3.5" />
                    {seconds > 0 && <span aria-hidden="true" className={`absolute top-0.5 right-0.5 size-1.5 rounded-full ${unavailable ? "bg-warning" : "bg-primary"}`} />}
                </PopoverTrigger>
                <PopoverContent align="end" className="w-48 gap-1 p-1.5">
                    <PopoverTitle className="px-2 py-1 text-xs text-muted-foreground">
                        自动刷新{seconds > 0 && unavailable && " · 已暂停"}
                    </PopoverTitle>
                    <div role="group" aria-label="刷新间隔" className="grid gap-0.5 border-b pb-1">
                        {intervals.map(option => (
                            <Button key={option.seconds} type="button" variant="ghost" size="sm"
                                className="justify-between px-2 font-normal" aria-pressed={option.seconds === seconds}
                                onClick={() => { setSeconds(option.seconds); setOpen(false) }}>
                                {option.label}
                                {option.seconds === seconds && <Check aria-hidden="true" />}
                            </Button>
                        ))}
                    </div>
                    <div className="px-1.5 py-1 text-xs leading-5 text-muted-foreground">
                        {last && <p>{last}</p>}
                        <p>仅本次打开有效，后台时暂停。</p>
                    </div>
                </PopoverContent>
            </Popover>
        </div>
    )
}
