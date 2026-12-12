import { useReportDirty } from "../use-report-dirty"
import { datasourceListQuery } from "../queries"
import { useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { CreateEntry } from "@/components/create/create-entry"
import type { CreateFeedback } from "@/components/create/create-entry"
import { useWorkspaceGeneration } from "./use-workspace-generation"
import { apiErrorMessage } from "@/services/api/http"
import type { WorkspaceDocument } from "@shared/schemas/workspace"
import type { AiModelSelection } from "@shared/schemas/ai-settings"
import { AiModelSelect } from "../ai/ai-model-select"
import { useAiModelSelection } from "../ai/use-ai-model-selection"
import { engineName } from "../datasources/source-display"
import { LiveSourcePicker } from "../datasources/source-picker"

export function CreateWorkspace({
    onCreated,
    onAddSource,
    onDirtyChange,
    onAiSettings,
}: {
    onCreated: (document: WorkspaceDocument, datasourceIds: string[], aiModel?: AiModelSelection) => void
    onAddSource: () => void
    onDirtyChange: (dirty: boolean) => void
    onAiSettings: () => void
}) {
    const aiModel = useAiModelSelection()
    const sources = useQuery(datasourceListQuery)
    const [dirty, setDirty] = useState(false)
    const [selectedIds, setSelectedIds] = useState<string[]>([])
    const [pickerOpen, setPickerOpen] = useState(false)
    const [feedback, setFeedback] = useState<CreateFeedback | null>(null)
    const entries = (sources.data ?? []).map((source) => ({ id: source.id, engine: engineName[source.engine] }))
    const selected = entries.filter((source) => selectedIds.includes(source.id))

    useReportDirty(dirty, onDirtyChange)
    const generate = useWorkspaceGeneration()
    const submit = (prompt: string) => {
        const instruction = prompt.trim()
        if (!instruction) {
            setFeedback({ action: "prompt", message: "先描述你想完成的业务任务，再开始构建。" })
            return
        }
        if (sources.isError) {
            setFeedback({ action: null, message: "数据源读取失败，请刷新页面或检查服务连接。" })
            return
        }
        if (!selected.length) {
            setFeedback({
                action: entries.length ? "sources" : "add",
                message: entries.length ? "请选择生成工作台要使用的数据源。" : "请先添加数据源，再开始构建。",
            })
            return
        }
        setFeedback(null)
        generate.mutate({ instruction, datasourceIds: selectedIds, aiModel: aiModel.selection }, {
            onSuccess: ({ document }, input) => onCreated(document, input.datasourceIds, input.aiModel),
            onError: (error) => setFeedback({ action: null, message: `${apiErrorMessage(error, "生成失败，请稍后重试。")} 当前输入已保留。` }),
        })
    }
    return (
        <>
            <CreateEntry
                onPromptChange={(value) => {
                    const hasPrompt = value.trim().length > 0
                    if (dirty !== hasPrompt) setDirty(hasPrompt)
                    if (feedback) setFeedback(null)
                }}
                selectedSources={selected}
                allSources={entries}
                feedback={feedback}
                generating={generate.isPending}
                modelControl={<AiModelSelect {...aiModel} disabled={generate.isPending} onOpenSettings={onAiSettings} />}
                onOpenSources={() => {
                    if (!sources.isPending) setPickerOpen(true)
                }}
                onAddSource={onAddSource}
                onSubmit={submit}
                contextNote="生成时会向 AI 服务发送你的需求及所选数据源的表、字段结构；当前不发送记录样本。"
            />
            {pickerOpen && (
                <LiveSourcePicker
                    sources={sources.data ?? []}
                    selectedIds={selectedIds}
                    onClose={() => setPickerOpen(false)}
                    onConfirm={(ids) => {
                        setSelectedIds(ids)
                        setFeedback(null)
                    }}
                    onAdd={onAddSource}
                />
            )}
        </>
    )
}
