import { useReportDirty } from "../../use-report-dirty"
import { providerListQuery } from "../../queries"
import { createClientId } from "@/lib/client-id"
import { useRef, useState } from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { activateAiProvider, saveAiProviderSettings, testAiSettings } from "@/services/api/ai-settings"
import { ApiError, apiErrorMessage } from "@/services/api/http"
import { aiProviderSettingsInputSchema, aiSettingsInputSchema } from "@shared/schemas/ai-settings"
import type {
    AiConnectionResult,
    AiModel,
    AiProvider,
    AiProvidersState,
    AiProviderSettingsInput,
    AiSettingsInput,
} from "@shared/schemas/ai-settings"
import { changeModel, initialProviderDraft, providerDraftInput } from "./ai-provider-draft"
import type { AiModelTestResult, AiProviderDraft } from "./ai-provider-draft"

type Operation =
    | { kind: "test"; input: AiSettingsInput; source: "row" | "default" }
    | { kind: "save"; input: AiProviderSettingsInput }
    | { kind: "activate"; provider: AiProvider; serviceId: string }
type Result =
    | { kind: "test"; result: AiConnectionResult; source: "row" | "default" }
    | { kind: "save" | "activate"; state: AiProvidersState }

type FieldErrors = Record<string, string>

function validateProviderOperation(
    kind: "test" | "save",
    provider: AiProvider,
    draft: AiProviderDraft,
    configured: boolean,
    modelId: string,
    source: "row" | "default",
): Operation | { errors: FieldErrors } {
    const errors: FieldErrors = {}
    let action: Operation | undefined
    if (kind === "save") {
        const input = aiProviderSettingsInputSchema.safeParse(providerDraftInput(provider, draft))
        if (input.success) action = { kind, input: input.data }
        else {
            for (const issue of input.error.issues) errors[issue.path.join(".")] ??= issue.message
        }
    } else {
        const input = aiSettingsInputSchema.safeParse({
            provider,
            serviceId: draft.serviceId,
            baseUrl: draft.baseUrl,
            apiKey: draft.apiKey.trim() || undefined,
            model: modelId,
        })
        if (input.success) action = { kind, source, input: input.data }
        else {
            const index = Math.max(
                0,
                draft.models.findIndex((item) => item.id === modelId),
            )
            for (const issue of input.error.issues) {
                const path = issue.path[0] === "model" ? `models.${index}.id` : issue.path.join(".")
                errors[path] ??= issue.message
            }
        }
    }
    if (!configured && !draft.apiKey.trim()) {
        errors.apiKey = "请填写 API 密钥。"
        return { errors }
    }
    return action ?? { errors }
}

function useProviderMutation(
    forgetDraft: () => void,
    onTest: (result: AiModelTestResult) => void,
    onKeyError: (message: string) => void,
) {
    const client = useQueryClient()
    return useMutation({
        mutationFn: async (action: Operation): Promise<Result> => {
            if (action.kind === "test") return { kind: "test", result: await testAiSettings(action.input), source: action.source }
            if (action.kind === "activate") return { kind: "activate", state: await activateAiProvider(action.provider, action.serviceId) }
            return { kind: "save", state: await saveAiProviderSettings(action.input) }
        },
        retry: false,
        onSuccess: async (result) => {
            if (result.kind === "test") {
                onTest({ ...result.result, source: result.source })
                return
            }
            // A background read started before this write can still contain the previous default.
            await client.cancelQueries({ queryKey: providerListQuery.queryKey })
            client.setQueryData(providerListQuery.queryKey, result.state)
            if (result.kind === "save") forgetDraft()
        },
        onError: (error) => {
            if (
                error instanceof ApiError &&
                ["ai_key_required", "ai_key_endpoint_changed"].includes(error.code ?? "")
            ) {
                onKeyError(error.message)
            }
        },
    })
}

function operationFeedback(operation: ReturnType<typeof useProviderMutation>, errors: FieldErrors, notice: string | null) {
    const testFailure =
        operation.isError && operation.variables.kind === "test" && !errors.apiKey
            ? {
                  model: operation.variables.input.model,
                  source: operation.variables.source,
                  message: apiErrorMessage(operation.error, "连接测试失败，请稍后重试。"),
              }
            : undefined
    const failure =
        notice ??
        (operation.isError && operation.variables.kind !== "test" && !errors.apiKey
            ? apiErrorMessage(operation.error, "操作失败，请稍后重试。")
            : null)
    const success =
        operation.isSuccess && operation.data.kind !== "test"
            ? operation.data.kind === "activate"
                ? "已切换当前使用的服务。"
                : "配置已保存。"
            : null
    return { testFailure, failure, success }
}

function useProviderOperations(forgetDraft: () => void) {
    const client = useQueryClient()
    const [reloading, setReloading] = useState(false)
    const formRef = useRef<HTMLFormElement>(null)
    const [errors, setErrors] = useState<FieldErrors>({})
    const [notice, setNotice] = useState<string | null>(null)
    const [testedModels, setTestedModels] = useState<Record<string, AiModelTestResult>>({})
    const focusField = (name: string) => {
        const element = formRef.current?.elements.namedItem(name)
        if (element instanceof HTMLElement) element.focus()
        else formRef.current?.querySelector<HTMLElement>("[data-model-list]")?.focus()
    }
    const operation = useProviderMutation(
        forgetDraft,
        (result) => setTestedModels((current) => ({ ...current, [result.model]: result })),
        (message) => {
            setErrors({ apiKey: message })
            requestAnimationFrame(() => focusField("apiKey"))
        },
    )
    const resetFeedback = () => {
        setErrors({})
        setNotice(null)
        operation.reset()
    }
    const conflict = operation.error instanceof ApiError && operation.error.code === "ai_provider_revision_conflict"
    async function reloadAfterConflict() {
        if (reloading || operation.isPending) return
        setReloading(true)
        try {
            // Do not join a background read that predates the conflicting write.
            await client.cancelQueries({ queryKey: providerListQuery.queryKey })
            await client.fetchQuery({ ...providerListQuery, staleTime: 0 })
            forgetDraft()
            setTestedModels({})
            resetFeedback()
        } catch {
            setNotice("无法读取最新配置，当前草稿已保留，请重试。")
        } finally {
            setReloading(false)
        }
    }

    function submit(action: Operation | { errors: FieldErrors }) {
        if ("errors" in action) {
            setErrors(action.errors)
            const first = Object.keys(action.errors)[0]
            // A failed validation can expand the model editor and mount the target field.
            if (first) requestAnimationFrame(() => focusField(first))
            return
        }
        if (action.kind === "test") {
            setTestedModels((current) => {
                const next = { ...current }
                delete next[action.input.model]
                return next
            })
        }
        operation.mutate(action)
    }

    return {
        operation,
        reloading,
        formRef,
        errors,
        testedModels,
        reloadAfterConflict: conflict ? reloadAfterConflict : undefined,
        ...operationFeedback(operation, errors, notice),
        resetFeedback,
        setNotice,
        clearTests: () => setTestedModels({}),
        submit,
    }
}

function modelActions(draft: AiProviderDraft, setDraft: (draft: AiProviderDraft, invalidateTests?: boolean) => void) {
    const updateModel = (rowKey: string, patch: Partial<AiModel>) => setDraft(changeModel(draft, rowKey, patch), patch.id !== undefined)
    const addModel = () => setDraft({ ...draft, models: [...draft.models, { id: "", label: "", enabled: true, rowKey: createClientId() }] })
    const removeModel = (rowKey: string) => {
        const removed = draft.models.find((model) => model.rowKey === rowKey)
        const models = draft.models.filter((model) => model.rowKey !== rowKey)
        setDraft(
            {
                ...draft,
                models,
                defaultModel: removed?.id === draft.defaultModel ? (models.find((model) => model.enabled)?.id ?? "") : draft.defaultModel,
            },
            true,
        )
    }
    const setDefaultModel = (rowKey: string) => {
        const model = draft.models.find((item) => item.rowKey === rowKey)
        if (model) setDraft({ ...changeModel(draft, rowKey, { enabled: true }), defaultModel: model.id })
    }
    return { updateModel, addModel, removeModel, setDefaultModel }
}

export function useAiProviderSettings(
    state: AiProvidersState,
    serviceId: string,
    onDirtyChange: (dirty: boolean) => void,
    initialDraft?: AiProviderDraft,
) {
    const [template, setTemplate] = useState<AiProvider>(initialDraft?.provider ?? "deepseek")
    const [local, setLocal] = useState(initialDraft)
    const saved = state.providers.find((profile) => profile.serviceId === serviceId) ?? {
        configured: false as const,
        provider: template,
    }
    const provider = saved.provider
    const baseline = initialProviderDraft(serviceId, saved)
    const draft = local ?? baseline
    const normalizedUrl = aiSettingsInputSchema.shape.baseUrl.safeParse(draft.baseUrl)
    const canReuseKey = saved.configured && normalizedUrl.success && normalizedUrl.data === saved.baseUrl
    const fieldsChanged =
        !!local &&
        JSON.stringify(providerDraftInput(provider, { ...local, revision: baseline.revision, apiKey: "" })) !==
            JSON.stringify(providerDraftInput(provider, baseline))
    const dirty = fieldsChanged || !!draft.apiKey.trim()
    const { resetFeedback, clearTests, setNotice, submit, ...feedback } = useProviderOperations(() => setLocal(undefined))
    const { operation, reloading } = feedback
    useReportDirty(dirty, onDirtyChange)

    const setDraft = (next: AiProviderDraft, invalidateTests = false) => {
        if (operation.isPending || reloading) return
        setLocal(next)
        if (invalidateTests) clearTests()
        resetFeedback()
    }
    const selectProvider = (next: AiProvider) => {
        if (saved.configured || operation.isPending || reloading || next === provider) return
        const initial = initialProviderDraft(serviceId, { provider: next, configured: false })
        if (draft.serviceName !== baseline.serviceName) initial.serviceName = draft.serviceName
        setTemplate(next)
        setDraft(initial, true)
    }
    const updateField = (field: "serviceName" | "baseUrl" | "apiKey", value: string) =>
        setDraft({ ...draft, [field]: value }, field !== "serviceName")
    const run = (kind: Operation["kind"], modelId = draft.defaultModel, source: "row" | "default" = "default") => {
        if (operation.isPending || reloading) return
        resetFeedback()
        if (kind === "activate") {
            if (!saved.configured) setNotice("请先保存服务配置。")
            else if (dirty) setNotice("有未保存的修改，请先保存后再设为当前使用。")
            else submit({ kind, provider, serviceId })
            return
        }
        if (
            kind === "save" &&
            state.providers.some(
                (profile) =>
                    profile.serviceId !== serviceId &&
                    profile.serviceName.toLowerCase() === draft.serviceName.trim().toLowerCase(),
            )
        ) {
            submit({ errors: { serviceName: "服务名称已存在，请换一个名称。" } })
            return
        }
        submit(validateProviderOperation(kind, provider, draft, saved.configured, modelId, source))
    }
    return {
        ...feedback,
        pendingDraft: fieldsChanged ? draft : undefined,
        provider,
        saved,
        draft,
        canReuseKey,
        selectProvider,
        updateField,
        ...modelActions(draft, setDraft),
        run,
    }
}
