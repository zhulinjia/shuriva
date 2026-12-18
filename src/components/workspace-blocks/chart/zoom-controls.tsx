import { NativeSelect } from "@/components/ui/native-select"
import { Button } from "@/components/ui/button"
import type { Slot } from "./series"

export type Zoom = { start: number; end: number }

export function ZoomControls({ slots, zoom, set, select, pending }: {
    slots: Slot[]; zoom: Zoom; set: (z?: Zoom) => void; select?: (index: number) => void; pending: boolean
}) {
    return <>
        {slots.length > 1 && <div className="grid min-w-0 gap-1 text-caption">
            <div className="flex items-center justify-between">显示区间
                <Button size="xs" variant="ghost" onClick={() => set()}>重置区间</Button>
            </div>
            {(["start","end"] as const).map((side) => <NativeSelect className="w-full" key={side}
                aria-label={side === "start" ? "起点" : "终点"} value={zoom[side]} onChange={(e) => set({ ...zoom, [side]: Number(e.target.value) })}>
                {slots.map((s, i) => <option key={i} value={i} disabled={side === "start" ? i > zoom.end : i < zoom.start}>
                    {side === "start" ? "从 " : "到 "}{s.label}
                </option>)}
            </NativeSelect>)}
        </div>}
        {select && <NativeSelect aria-label="选择数据点" className="w-full" value="" disabled={pending}
            onChange={(e) => { if (e.target.value !== "") select(Number(e.target.value)) }}>
            <option value="">选择数据点</option>
            {slots.map((s, i) => <option key={i} value={i}>{s.label}</option>)}
        </NativeSelect>}
    </>
}
