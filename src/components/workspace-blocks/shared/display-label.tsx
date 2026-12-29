import { ArrowDown, ArrowUp, Check, TriangleAlert } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import type { DisplayResult } from "@shared/transform-result"
import { toneClasses } from "../table/cells/conditions"

const icons = { check: Check, up: ArrowUp, down: ArrowDown, alert: TriangleAlert }

export function DisplayLabel({ text, appearance }: { text: string; appearance?: DisplayResult }) {
    const Icon = appearance?.icon && icons[appearance.icon]
    const palette = appearance?.tone ? toneClasses[appearance.tone] : ""
    const content = <>{Icon && <Icon aria-hidden className="inline size-3.5 shrink-0" />}{text}</>
    if (appearance?.presentation === "badge") {
        return <Badge variant="outline" className={`h-auto max-w-full whitespace-normal wrap-anywhere ${palette}`}>{content}</Badge>
    }
    return palette ? <span className={`rounded px-1.5 py-0.5 ${palette}`}>{content}</span> : content
}
