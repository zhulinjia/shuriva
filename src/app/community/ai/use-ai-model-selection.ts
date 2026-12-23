import { providerListQuery } from "../queries"
import { useState } from "react"
import { useQuery } from "@tanstack/react-query"
import type { AssistantTurn } from "@shared/schemas/assistant-turn"

type Model = AssistantTurn["aiModel"]
export type ModelChoice = { model: Model; fromDefault: boolean } | "reselect"

function matches(model: Model, pinned: Model) {
    return model.serviceId === pinned.serviceId
        && model.provider === pinned.provider
        && model.modelId === pinned.modelId
        && model.serviceRevision === pinned.serviceRevision
}

export function useAiModelSelection(initial?: Model, enabled = true, remembered?: ModelChoice) {
    const providers = useQuery({ ...providerListQuery, enabled })
    const [choice, setChoice] = useState<ModelChoice | undefined>(() => initial ? { model: initial, fromDefault: false } : remembered)
    const profiles = providers.data?.providers ?? []
    const options = profiles.flatMap((profile) =>
        profile.models
            .filter((model) => model.enabled)
            .map((model) => ({
                value: { provider: profile.provider, serviceId: profile.serviceId, modelId: model.id, serviceRevision: profile.revision },
                label: `${profile.serviceName} · ${model.label}`,
                shortLabel: profiles.length > 1 ? `${model.label} · ${profile.serviceName}` : model.label,
                idSuffix: model.label === model.id ? "" : ` (${model.id})`,
                isDefault: profile.serviceId === providers.data?.activeServiceId && profile.defaultModel === model.id,
            })),
    )
    const defaultOption = options.find((option) => option.isDefault)
    const pinned = choice === "reselect" ? undefined : choice
    const current = pinned && options.find((option) =>
        matches(option.value, pinned.model) && (!pinned.fromDefault || option.isDefault),
    )
    // The default is a snapshot of what was displayed. Refreshing the directory cannot select a new endpoint.
    if (providers.isSuccess) {
        if (!choice && enabled && defaultOption) setChoice({ model: defaultOption.value, fromDefault: true })
        else if (pinned && !current) setChoice("reselect")
    }

    function setSelection(model?: Model) {
        if (model) setChoice({ model, fromDefault: false })
        else if (defaultOption) setChoice({ model: defaultOption.value, fromDefault: true })
    }
    const selection = pinned?.fromDefault ? undefined : pinned?.model
    // A failed directory refresh blocks sending, but is not a change of model.
    const modelScope = JSON.stringify(pinned?.model ?? null)
    const issue = providers.fetchStatus === "paused" ? "当前离线，请在网络恢复后重试。"
        : providers.isError ? "模型列表读取失败，请重试读取模型。"
        : providers.isPending ? "正在读取模型，请稍后重试。"
        : options.length && !current ? "请选择一个已启用的生成模型。" : undefined
    return { providers, choice, selection, setSelection, options, defaultOption, current, reselect: choice === "reselect", modelScope, issue }
}
