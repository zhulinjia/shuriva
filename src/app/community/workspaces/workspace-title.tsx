import { useId, useLayoutEffect, useRef } from "react"
import { Check, Pencil, X } from "lucide-react"
import { workspaceDocumentSchema } from "@shared/schemas/workspace"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"

export type TitleEdit = { value: string | null; setValue: (value: string | null) => void }

function useTitleFocus(edit: TitleEdit) {
    const button = useRef<HTMLButtonElement>(null)
    const input = useRef<HTMLInputElement>(null)
    const editing = edit.value !== null
    useLayoutEffect(() => {
        if (editing) {
            input.current?.focus()
            input.current?.select()
        }
    }, [editing])

    function close() {
        edit.setValue(null)
        requestAnimationFrame(() => button.current?.focus())
    }

    return { button, input, close }
}

export function WorkspaceTitle({
    title,
    disabled,
    edit,
    onApply,
}: {
    title: string
    disabled: boolean
    edit: TitleEdit
    onApply: (title: string) => void
}) {
    const { button, input, close } = useTitleFocus(edit)
    const errorId = useId()

    if (edit.value === null) {
        return (
            <div className="flex min-w-0 items-center gap-1">
                <h1 className="truncate text-card-title font-medium" title={title}>{title}</h1>
                <Button
                    ref={button}
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label="修改工作台标题"
                    title="修改工作台标题"
                    disabled={disabled}
                    onClick={() => edit.setValue(title)}
                >
                    <Pencil aria-hidden="true" />
                </Button>
            </div>
        )
    }

    const name = workspaceDocumentSchema.shape.title.safeParse(edit.value)
    const error = name.success ? undefined : edit.value.trim() ? "工作台标题不能超过 120 个字符。" : "请输入工作台标题。"
    return (
        <form
            className="min-w-0 flex-1"
            onSubmit={(event) => {
                event.preventDefault()
                if (!name.success) return input.current?.focus()
                onApply(name.data)
                close()
            }}
            onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return
                if (event.key === "Escape") {
                    event.preventDefault()
                    close()
                }
            }}
        >
            <div className="flex items-center gap-1">
                <Input
                    ref={input}
                    aria-label="工作台标题"
                    placeholder="输入工作台标题"
                    value={edit.value}
                    onChange={(event) => edit.setValue(event.target.value)}
                    aria-invalid={!!error}
                    aria-describedby={error ? errorId : undefined}
                />
                <Button type="submit" size="icon-sm" aria-label="应用标题" title="修改并保存标题" disabled={!!error}>
                    <Check aria-hidden="true" />
                </Button>
                <Button type="button" variant="ghost" size="icon-sm" aria-label="取消改名" title="取消改名" onClick={close}>
                    <X aria-hidden="true" />
                </Button>
            </div>
            {error && <p id={errorId} role="alert" className="mt-1 text-caption text-destructive">{error}</p>}
        </form>
    )
}
