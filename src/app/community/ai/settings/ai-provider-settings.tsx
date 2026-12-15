import { useId, useState } from "react"
import { ArrowLeft, Check, Loader2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import { createClientId } from "@/lib/client-id"
import { AiServiceList } from "./ai-service-list"
import type { AiProviderDraft } from "./ai-provider-draft"
import { useReportDirty, useReportPending } from "../../use-report-dirty"
import { cn } from "@/lib/utils"
import { AI_PROVIDER_PRESETS } from "@shared/ai-settings"
import { aiProviderSchema, type AiProvider, type AiProvidersState } from "@shared/schemas/ai-settings"
import { useAiProviderSettings } from "./use-ai-provider-settings"
import { AiModelsEditor } from "./ai-models-editor"
import { AiTestFeedback } from "./ai-test-feedback"

type Settings = ReturnType<typeof useAiProviderSettings>
type PendingAction = "save" | "activate" | "test" | "reload"

type SettingsProps = {
    state: AiProvidersState
    onDirtyChange: (dirty: boolean) => void
    onPendingChange?: (pending: boolean) => void
    onReturn?: () => void
}

export function AiProviderSettings(props: SettingsProps) {
    const [serviceId, setServiceId] = useState(() =>
        props.onReturn && !props.state.providers.some((item) => item.configured) ? createClientId() : null,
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
    const { provider, saved, draft, errors, operation, run, testedModels, testFailure } = settings
    const preset = AI_PROVIDER_PRESETS[provider]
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
                <div className="grid min-w-0 grid-cols-2 gap-3 sm:gap-4">
                    <ServiceFields
                        id={id}
                        provider={provider}
                        draft={draft}
                        errors={errors}
                        configured={saved.configured}
                        pending={!!pending}
                        selectProvider={settings.selectProvider}
                        updateField={settings.updateField}
                    />
                </div>
                <div className="grid min-w-0 gap-3 sm:grid-cols-2 sm:gap-4">
                    <ConnectionFields
                        compact={compact}
                        id={id}
                        protocol={preset.protocol}
                        configured={saved.configured}
                        pending={!!pending}
                        draft={draft}
                        errors={errors}
                        canReuseKey={settings.canReuseKey}
                        updateField={settings.updateField}
                    />
                </div>
                <AiModelsEditor
                    key={provider}
                    compact={compact}
                    models={draft.models}
                    defaultModel={draft.defaultModel}
                    errors={errors}
                    pending={!!pending}
                    testingModel={pending === "test" && currentTest?.source === "row" ? currentTest.input.model : undefined}
                    activeTestModel={currentTest?.source === "row" ? currentTest.input.model : undefined}
                    testedModels={testedModels}
                    testFailure={testFailure?.source === "row" ? testFailure : undefined}
                    onChange={settings.updateModel}
                    onAdd={settings.addModel}
                    onRemove={settings.removeModel}
                    onDefault={settings.setDefaultModel}
                    onTest={(modelId) => run("test", modelId, "row")}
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
                    生成时仅发送需求、获准的结构和工作台配置，隐藏已有筛选值，不发送记录样本。
                </p>
            )}
        </form>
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

function ServiceFields({
    id,
    provider,
    draft,
    errors,
    configured,
    pending,
    selectProvider,
    updateField,
}: Pick<Settings, "draft" | "errors" | "updateField" | "selectProvider"> & {
    id: string
    provider: AiProvider
    configured: boolean
    pending: boolean
}) {
    return (
        <>
            <Field className="min-w-0 gap-1.5">
                <FieldLabel htmlFor={`${id}-type`}>服务类型</FieldLabel>
                <NativeSelect
                    id={`${id}-type`}
                    className="w-full min-w-0 [&>select]:truncate"
                    disabled={pending || configured}
                    value={provider}
                    title={configured ? "已保存服务的类型不可修改，可另行添加服务" : AI_PROVIDER_PRESETS[provider].label}
                    onChange={(event) => selectProvider(aiProviderSchema.parse(event.target.value))}
                >
                    {aiProviderSchema.options.map((item) => (
                        <option key={item} value={item}>
                            {item === "custom" ? "自定义" : AI_PROVIDER_PRESETS[item].label}
                        </option>
                    ))}
                </NativeSelect>
            </Field>
            <Field className="min-w-0 gap-1.5" data-invalid={!!errors.serviceName}>
                <FieldLabel htmlFor={`${id}-name`}>服务名称</FieldLabel>
                <Input
                    id={`${id}-name`}
                    name="serviceName"
                    value={draft.serviceName}
                    onChange={(event) => updateField("serviceName", event.target.value)}
                    disabled={pending}
                    maxLength={80}
                    placeholder="如 本地模型"
                    aria-invalid={!!errors.serviceName}
                    aria-describedby={errors.serviceName ? `${id}-name-error` : undefined}
                />
                <FieldError id={`${id}-name-error`}>{errors.serviceName}</FieldError>
            </Field>
        </>
    )
}

function ConnectionFields({
    compact,
    id,
    protocol,
    configured,
    pending,
    draft,
    errors,
    canReuseKey,
    updateField,
}: Pick<Settings, "draft" | "errors" | "canReuseKey" | "updateField"> & {
    compact: boolean
    id: string
    protocol: string
    configured: boolean
    pending: boolean
}) {
    const replacingKey = Boolean(draft.apiKey.trim())
    const keySaved = configured && canReuseKey && !replacingKey
    const keyStatus = replacingKey ? "新密钥待保存" : keySaved ? "密钥已保存" : configured ? "新地址需要密钥" : "尚未保存密钥"
    return (
        <>
            <Field className={compact ? "min-w-0 gap-1.5" : undefined} data-invalid={Boolean(errors.baseUrl)}>
                <FieldLabel htmlFor={`${id}-base-url`}>服务地址</FieldLabel>
                <Input
                    id={`${id}-base-url`}
                    name="baseUrl"
                    type="url"
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="https://example.com/v1"
                    value={draft.baseUrl}
                    onChange={(event) => updateField("baseUrl", event.target.value)}
                    disabled={pending}
                    aria-invalid={Boolean(errors.baseUrl)}
                    aria-describedby={`${id}-url-help${errors.baseUrl ? ` ${id}-url-error` : ""}`}
                />
                <FieldDescription id={`${id}-url-help`} className="text-xs leading-5">
                    {protocol}
                    {compact ? " 兼容地址" : " 协议，可填写兼容代理地址。"}
                </FieldDescription>
                <FieldError id={`${id}-url-error`}>{errors.baseUrl}</FieldError>
            </Field>
            <Field className={compact ? "min-w-0 gap-1.5" : undefined} data-invalid={Boolean(errors.apiKey)}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <FieldLabel htmlFor={`${id}-key`}>API 密钥</FieldLabel>
                    <span
                        role="status"
                        className={cn(
                            "inline-flex items-center gap-1 rounded-md text-xs font-medium",
                            compact ? "px-1.5 leading-5" : "px-2 py-1",
                            compact && !configured && !replacingKey && "sr-only",
                            keySaved
                                ? "bg-success-soft text-success"
                                : replacingKey || configured
                                  ? "bg-warning-soft text-warning"
                                  : "bg-muted text-muted-foreground",
                        )}
                    >
                        {keySaved && <Check className="size-3.5" aria-hidden="true" />}
                        {keyStatus}
                    </span>
                </div>
                <Input
                    id={`${id}-key`}
                    name="apiKey"
                    type="password"
                    autoComplete="new-password"
                    spellCheck={false}
                    placeholder={canReuseKey ? "••••••••（已保存，留空保留）" : "输入 API 密钥"}
                    value={draft.apiKey}
                    onChange={(event) => updateField("apiKey", event.target.value)}
                    disabled={pending}
                    aria-invalid={Boolean(errors.apiKey)}
                    aria-describedby={`${id}-key-help${errors.apiKey ? ` ${id}-key-error` : ""}`}
                />
                <FieldDescription id={`${id}-key-help`} className="text-xs leading-5">
                    {compact && !configured
                        ? "密钥加密保存。更换类型会重置地址、密钥和模型。"
                        : replacingKey
                          ? "新密钥尚未保存，点击「保存配置」后生效；测试连接不会保存密钥。"
                          : keySaved
                            ? "密钥已加密保存在服务端，刷新不会丢失。留空保留，输入新密钥可替换。"
                            : configured
                              ? "原地址的密钥仍保留；当前服务地址需要重新填写密钥。"
                              : "密钥加密保存在服务端，保存后不会返回原文。更换类型会重置地址、密钥和模型。"}
                </FieldDescription>
                <FieldError id={`${id}-key-error`}>{errors.apiKey}</FieldError>
            </Field>
        </>
    )
}

function ProviderActions({
    onReturn,
    id,
    hasActiveProvider,
    pending,
    defaultTestActive,
    defaultTestResult,
    testFailure,
    failure,
    success,
    reloadAfterConflict,
    onTest,
}: Pick<Settings, "testFailure" | "failure" | "success" | "reloadAfterConflict"> & {
    onReturn?: () => void
    id: string
    hasActiveProvider: boolean
    pending?: PendingAction
    defaultTestActive: boolean
    defaultTestResult?: Settings["testedModels"][string]
    onTest: () => void
}) {
    const testingDefault = pending === "test" && defaultTestActive
    const saving = pending === "save"
    const footerResult = defaultTestResult?.source === "default" ? defaultTestResult : undefined
    return (
        <div
            role="group"
            aria-label="配置操作"
            className={
                onReturn ? "grid max-h-[48dvh] min-w-0 gap-2 overflow-y-auto border-t px-4 py-3 sm:px-5" : "sticky bottom-0 z-10 grid max-h-[42dvh] gap-2 overflow-y-auto border-t bg-card py-3"
            }
        >
            <p className="text-xs leading-5 text-muted-foreground">
                测试连接仅验证默认模型，不发送业务数据，不保存配置。
                {hasActiveProvider ? "保存配置不会切换当前使用的服务。" : "首次保存后自动使用。"}
            </p>
            <div className={onReturn ? "flex flex-wrap items-center gap-2" : "flex flex-wrap gap-3"}>
                {onReturn && (
                    <Button
                        type="button"
                        variant="ghost"
                        className="mr-auto px-1 sm:px-2"
                        onClick={onReturn}
                        disabled={saving || pending === "activate"}
                        aria-label="返回工作台"
                    >
                        <span className="hidden sm:inline">返回工作台</span>
                        <span className="sm:hidden">返回</span>
                    </Button>
                )}
                <Button
                    id={`${id}-default-test-button`}
                    type="button"
                    variant="outline"
                    disabled={!!pending}
                    onClick={onTest}
                    aria-describedby={
                        testingDefault || footerResult || testFailure?.source === "default" ? `${id}-default-test-feedback` : undefined
                    }
                    className={
                        defaultTestResult
                            ? "border-success-border bg-success-soft text-success hover:bg-success-soft hover:text-success"
                            : undefined
                    }
                >
                    {testingDefault ? (
                        <Loader2 className="animate-spin" aria-hidden="true" />
                    ) : (
                        defaultTestResult && <Check aria-hidden="true" />
                    )}
                    {testingDefault ? "正在测试…" : defaultTestResult ? "重新测试连接" : "测试连接"}
                </Button>
                <Button type="submit" disabled={!!pending}>
                    {saving && <Loader2 className="animate-spin" aria-hidden="true" />}
                    {saving ? "正在保存…" : "保存配置"}
                </Button>
            </div>
            <AiTestFeedback
                id={`${id}-default-test-feedback`}
                anchorId={defaultTestActive ? `${id}-default-test-button` : undefined}
                pending={testingDefault}
                result={footerResult}
                error={testFailure?.source === "default" ? testFailure.message : undefined}
            />
            {pending && pending !== "test" && (
                <p role="status" className="text-sm text-muted-foreground">
                    {pending === "activate" ? "正在切换服务…" : pending === "reload" ? "正在读取最新配置…" : "正在保存配置…"}
                </p>
            )}
            {reloadAfterConflict && (
                <Button type="button" variant="outline" disabled={!!pending} onClick={reloadAfterConflict}>
                    放弃当前服务草稿并读取最新配置
                </Button>
            )}
            {failure && (
                <p role="alert" className="text-sm leading-relaxed text-destructive">
                    {failure}
                </p>
            )}
            {success && (
                <p role="status" className="text-sm leading-relaxed">
                    {success}
                </p>
            )}
        </div>
    )
}
