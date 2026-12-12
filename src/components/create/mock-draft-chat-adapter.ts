import type { ChatModelAdapter, ChatModelRunOptions, ChatModelRunResult } from "@assistant-ui/react"
import { applyMockDraftEdit } from "@/services/mock/assistant"
import type { Datasource, Workspace } from "@/services/mock"

type DraftChatContext = {
    draft: Workspace
    datasources: readonly Datasource[]
    onDraftChange: (draft: Workspace) => void
}

export class MockDraftChatAdapter implements ChatModelAdapter {
    #context: DraftChatContext

    constructor(context: DraftChatContext) {
        this.#context = context
    }

    updateContext(context: DraftChatContext) {
        this.#context = context
    }

    async run({ messages, abortSignal }: ChatModelRunOptions): Promise<ChatModelRunResult> {
        const last = messages.at(-1)
        const text = last?.content.filter((part) => part.type === "text").map((part) => part.text).join("\n") ?? ""

        await waitForMockReply(abortSignal)
        if (abortSignal.aborted) throw new DOMException("Aborted", "AbortError")
        const { draft, datasources, onDraftChange } = this.#context
        const result = applyMockDraftEdit(text, draft, datasources)
        if (result.draft) onDraftChange(result.draft)
        return { content: [{ type: "text", text: result.reply }] }
    }
}

function waitForMockReply(signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw new DOMException("Aborted", "AbortError")
    return new Promise((resolve, reject) => {
        const timer = window.setTimeout(() => {
            signal.removeEventListener("abort", cancel)
            resolve()
        }, 520)

        function cancel() {
            window.clearTimeout(timer)
            reject(new DOMException("Aborted", "AbortError"))
        }
        signal.addEventListener("abort", cancel, { once: true })
    })
}
