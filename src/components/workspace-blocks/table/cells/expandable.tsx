import { useState } from "react"
import { Button } from "@/components/ui/button"
import { chunkSize, textChunk, textPreview } from "./text-preview"

export function Expandable({ text, json }: { text: string; json: boolean }) {
    const [current, setCurrent] = useState(0)
    if (!json && text.length <= 80) return text
    const pages = Math.ceil(text.length / chunkSize)
    const page = Math.min(current, pages - 1)
    return (
        <details onToggle={(event) => { if (!event.currentTarget.open) setCurrent(0) }}>
            <summary className="cursor-pointer break-all">{textPreview(text)}</summary>
            {pages > 1 && (
                <div className="flex flex-wrap items-center gap-1 py-1 text-xs">
                    <Button type="button" variant="outline" size="xs" disabled={page <= 0} onClick={() => setCurrent(page - 1)}>上段</Button>
                    <span aria-live="polite">{page + 1} / {pages}</span>
                    <Button type="button" variant="outline" size="xs" disabled={page + 1 >= pages} onClick={() => setCurrent(page + 1)}>下段</Button>
                </div>
            )}
            <pre key={page} className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap break-all rounded bg-muted p-2 text-xs">{textChunk(text, page)}</pre>
        </details>
    )
}
