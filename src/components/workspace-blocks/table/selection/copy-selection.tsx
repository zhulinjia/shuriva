import { Copy } from "lucide-react"
import { Button } from "@/components/ui/button"
import { useClipboard } from "./clipboard"
import { copySelectedText, type CopyOptions } from "./copy-text"

export function CopySelection({ options, selected }: { options: CopyOptions; selected: number[] }) {
    const { write, feedback } = useClipboard()
    const failed = options.columns.some(({ field }) => selected.some((i) => options.decisions?.get(field)?.[i]?.kind === "error"))
    return (
        <>
            <Button type="button" size="xs" variant="outline" disabled={!selected.length || failed}
                title={failed ? "选中内容处理失败，无法复制" : "包含表头，仅复制本页所选行的可见列，折叠内容仅复制摘要"}
                onClick={() => write(copySelectedText(options, selected), "已复制 " + selected.length + " 行及表头")}>
                <Copy aria-hidden />复制所选
            </Button>
            {feedback}
        </>
    )
}
