import { useEffect, useEffectEvent, useRef, useState } from "react"
import { ChevronDown, RefreshCw } from "lucide-react"
import { Button } from "@/components/ui/button"
import { NativeSelect } from "@/components/ui/native-select"
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover"
import type { BlockResult } from "../shared/types"

export function TableRefresh({ result, scheduled, paused, beforeRefresh }: {
    result: BlockResult
    scheduled: boolean
    paused: boolean
    beforeRefresh: () => void
}) {
    const controls = useRef<HTMLDivElement>(null)
    const [seconds, setSeconds] = useState(0)
    const [open, setOpen] = useState(false)
    const delay = scheduled ? seconds : 0
    function refresh() {
        beforeRefresh()
        result.refresh()
    }
    const check = useEffectEvent(() => {
        if (paused || open || result.status !== "ready" || result.pending || document.hidden || !navigator.onLine) return
        if (controls.current?.closest("section")?.querySelector("details[open]")) return
        if (document.querySelector('[role="dialog"], [role="alertdialog"], [data-slot="popover-content"], [data-slot="dropdown-menu-content"]')) return
        refresh()
    })
    useEffect(() => {
        if (!delay) return
        const timer = window.setInterval(check, delay * 1000)
        return () => window.clearInterval(timer)
    }, [delay])

    if (result.status !== "ready") return null
    const last = result.updatedAt ? new Date(result.updatedAt).toLocaleTimeString() : undefined
    return (
        <div ref={controls} className="inline-flex items-center">
            <Button type="button" size="icon-sm" variant="ghost" aria-label="重新查询"
                title={last ? "重新查询 · 上次更新 " + last : "重新查询"} disabled={result.pending} onClick={refresh}>
                <RefreshCw className={result.refreshing ? "animate-spin" : undefined} />
            </Button>
            {scheduled && (
                <Popover open={open} onOpenChange={setOpen}>
                    <PopoverTrigger render={<Button type="button" size="xs" variant="ghost" className="gap-0 px-1" />}
                        title="自动刷新" aria-label="自动刷新">
                        {delay > 0 && (paused ? "暂停" : delay >= 60 ? delay / 60 + " 分" : delay + " 秒")}
                        <ChevronDown />
                    </PopoverTrigger>
                    <PopoverContent align="end" className="w-60">
                        <PopoverTitle>自动刷新</PopoverTitle>
                        <NativeSelect aria-label="刷新间隔" value={delay} onChange={(event) => {
                            setSeconds(Number(event.target.value))
                            setOpen(false)
                        }}>
                            <option value={0}>关闭</option>
                            <option value={30}>每 30 秒</option>
                            <option value={60}>每分钟</option>
                            <option value={300}>每 5 分钟</option>
                        </NativeSelect>
                        <p className="text-xs text-muted-foreground">仅本次打开有效。切到后台、打开对话框、展开长内容或已选记录时暂停。</p>
                        {last && <p className="text-xs">上次更新 {last}</p>}
                    </PopoverContent>
                </Popover>
            )}
        </div>
    )
}
