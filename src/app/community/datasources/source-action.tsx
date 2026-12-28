import type { ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"

export function SourceAction({ action, source, hint, disabled, destructive, onClick, children }: {
    action: string
    source: string
    hint?: string
    disabled?: boolean
    destructive?: boolean
    onClick: () => void
    children: ReactNode
}) {
    return <Tooltip>
        <TooltipTrigger render={<span className="inline-flex" />}>
            <Button variant="ghost" size="icon-sm" aria-label={action + " " + source} aria-description={hint}
                className={destructive ? "text-muted-foreground hover:bg-destructive/10 hover:text-destructive" : "text-muted-foreground"}
                disabled={disabled} onClick={onClick}>
                {children}
            </Button>
        </TooltipTrigger>
        <TooltipContent role="tooltip">
            <span>{action}{hint && <span className="mt-1 block max-w-60 leading-relaxed">{hint}</span>}</span>
        </TooltipContent>
    </Tooltip>
}
