import { useId, useState } from "react"
import { ArrowLeft, Check } from "lucide-react"
import { Button } from "@/components/ui/button"
import { createClientId } from "@/lib/client-id"
import { AiServiceList } from "./ai-service-list"
import type { AiProviderDraft } from "./ai-provider-draft"
import { useReportDirty, useReportPending } from "../../use-report-dirty"
import type { AiProvidersState } from "@shared/schemas/ai-settings"
import { AiProviderFields } from "./ai-provider-fields"
import { ProviderActions, type PendingAction } from "./ai-provider-actions"
import { useAiProviderSettings } from "./use-ai-provider-settings"
import { AiModelsEditor } from "./ai-models-editor"

type SettingsProps = {
    state: AiProvidersState
    onDirtyChange: (dirty: boolean) => void
    onPendingChange?: (pending: boolean) => void
    onReturn?: () => void
}

export function AiProviderSettings(props: SettingsProps) {
    const [serviceId, setServiceId] = useState(() =>
        props.onReturn && !props.state.providers.length ? createClientId() : null,
    )
    const [drafts, setDrafts] = useState<Record<string, AiProviderDraft>>({})
    const [editingDirty, setEditingDirty] = useState(false)
    useReportDirty(editingDirty || Object.keys(drafts).some((id) => id !== serviceId), props.onDirtyChange)
    if (serviceId === null) {
        return (
            <AiServiceList
                state={props.state}
                drafts={drafts}
                onAdd={() => setServiceId(createClientId())}
                onEdit={setServiceId}
                onReturn={props.onReturn}
            />
        )
    }
    function backToList(draft?: AiProviderDraft) {
        if (!serviceId) return
        const next = { ...drafts }
        if (draft) next[serviceId] = { ...draft, apiKey: "" }
        else delete next[serviceId]
        setDrafts(next)
        setServiceId(null)
    }
    return (
        <ServiceEditor
            key={serviceId}
            {...props}
            serviceId={serviceId}
            initialDraft={drafts[serviceId]}
            onDirtyChange={setEditingDirty}
            onBack={backToList}
        />
    )
}

function ServiceEditor({
    state,
    serviceId,
    initialDraft,
    onBack,
    onDirtyChange,
    onPendingChange,
    onReturn,
}: SettingsProps & { serviceId: string; initialDraft?: AiProviderDraft; onBack: (draft?: AiProviderDraft) => void }) {
    const compact = !!onReturn
    const id = useId()
    const { formRef, ...settings } = useAiProviderSettings(state, serviceId, onDirtyChange, initialDraft)
    const { saved, draft, operation, run, testedModels, testFailure } = settings
    const active = state.activeServiceId === serviceId
    const pending = settings.reloading ? "reload" : operation.isPending ? operation.variables.kind : undefined
    useReportPending(pending === "save" || pending === "activate", onPendingChange)
    const currentTest = !operation.isIdle && operation.variables?.kind === "test" ? operation.variables : undefined
    const defaultModelId = draft.defaultModel.trim()
    const defaultTestResult = Object.hasOwn(testedModels, defaultModelId) ? testedModels[defaultModelId] : undefined
    return (
        <form
            ref={formRef}
            noValidate
            aria-label={saved.configured ? `编辑 ${saved.serviceName}` : "添加模型服务"}
            aria-busy={!!pending}
            className={
                compact
                    ? "grid min-h-0 min-w-0 grid-rows-[minmax(0,1fr)_auto]"
                    : "mt-4 grid min-w-0 gap-4 rounded-lg border bg-card px-4 pt-4 sm:px-5"
            }
            onSubmit={(event) => {
                event.preventDefault()
                run("save")
            }}
        >
            <div
                className={
                    compact
                        ? "grid min-w-0 content-start gap-3 overflow-y-auto overscroll-contain px-4 py-3 sm:gap-4 sm:px-5 sm:py-4"
                        : "contents"
                }
            >
                {(!compact || state.activeServiceId) && (
                    <ServiceNavigation
                        active={active}
                        configured={saved.configured}
                        onBack={() => onBack(settings.pendingDraft)}
                        pending={pending}
                        onActivate={() => run("activate")}
                    />
                )}
                <ServiceConfiguration
                    id={id}
                    compact={compact}
                    pending={pending}
                    activeTestModel={currentTest?.source === "row" ? currentTest.input.model : undefined}
                    settings={settings}
                />
            </div>
            <ProviderActions
                onReturn={onReturn}
                id={id}
                hasActiveProvider={!!state.activeServiceId}
                pending={pending}
                defaultTestActive={currentTest?.source === "default"}
                defaultTestResult={defaultTestResult}
                testFailure={testFailure}
                failure={settings.failure}
                success={settings.success}
                reloadAfterConflict={settings.reloadAfterConflict}
                onTest={() => run("test")}
            />

            {!compact && (
                <p className="text-xs leading-5 text-muted-foreground">
                    模型可收到需求、获准的数据结构和工作台配置，包括查询语句及其参数。不会发送查询结果中的记录。
                </p>
            )}
        </form>
    )
}

function ServiceConfiguration({ id, compact, pending, activeTestModel, settings }: {
    id: string
    compact: boolean
    pending?: PendingAction
    activeTestModel?: string
    settings: Omit<ReturnType<typeof useAiProviderSettings>, "formRef">
}) {
    const { provider, saved, draft, errors, testedModels, testFailure, run } = settings
    return (
        <>
            <AiProviderFields
                compact={compact}
                id={id}
                provider={provider}
                draft={draft}
                errors={errors}
                configured={saved.configured}
                pending={!!pending}
                selectProvider={settings.selectProvider}
                updateField={settings.updateField}
                canReuseKey={settings.canReuseKey}
            />
            <AiModelsEditor
                key={provider}
                compact={compact}
                models={draft.models}
                defaultModel={draft.defaultModel}
                errors={errors}
                pending={!!pending}
                testingModel={pending === "test" ? activeTestModel : undefined}
                activeTestModel={activeTestModel}
                testedModels={testedModels}
                testFailure={testFailure?.source === "row" ? testFailure : undefined}
                onChange={settings.updateModel}
                onAdd={settings.addModel}
                onRemove={settings.removeModel}
                onDefault={settings.setDefaultModel}
                onTest={(modelId) => run("test", modelId, "row")}
            />
        </>
    )
}

function ServiceNavigation({
    active,
    configured,
    pending,
    onBack,
    onActivate,
}: {
    active: boolean
    configured: boolean
    pending?: PendingAction
    onBack: () => void
    onActivate: () => void
}) {
    return (
        <div className="flex flex-wrap items-center justify-between gap-2">
            <Button type="button" size="sm" variant="ghost" disabled={!!pending} onClick={onBack} className="-ml-2">
                <ArrowLeft aria-hidden="true" /> 返回服务列表
            </Button>
            {active ? (
                <span className="inline-flex items-center gap-1 text-xs text-success">
                    <Check className="size-3.5" aria-hidden="true" /> 当前使用
                </span>
            ) : (
                configured && (
                    <Button type="button" variant="outline" size="sm" disabled={!!pending} onClick={onActivate}>
                        {pending === "activate" ? "正在切换…" : "设为当前使用"}
                    </Button>
                )
            )}
        </div>
    )
}
