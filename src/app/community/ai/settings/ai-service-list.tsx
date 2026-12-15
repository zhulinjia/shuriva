import { Check, Plus } from "lucide-react"
import { Button } from "@/components/ui/button"
import { AI_PROVIDER_PRESETS } from "@shared/ai-settings"
import type { AiProvidersState } from "@shared/schemas/ai-settings"
import type { AiProviderDraft } from "./ai-provider-draft"

type Props = {
    state: AiProvidersState
    drafts: Record<string, AiProviderDraft>
    onAdd: () => void
    onEdit: (id: string) => void
    onReturn?: () => void
}

export function AiServiceList({ state, drafts, onAdd, onEdit, onReturn }: Props) {
    const saved = state.providers.filter((profile) => profile.configured)
    const unsaved = Object.values(drafts).filter((draft) => !saved.some((item) => item.serviceId === draft.serviceId))
    const services = [...saved, ...unsaved]
    return (
        <section
            aria-label="模型服务"
            className={
                onReturn ? "grid min-h-0 min-w-0 grid-rows-[auto_minmax(0,1fr)_auto]" : "mt-6 overflow-hidden rounded-lg border bg-card"
            }
        >
            <div className="flex items-center justify-between gap-2 border-b px-4 py-3 sm:px-5">
                <h2 className="font-semibold">模型服务</h2>
                <Button size="sm" type="button" onClick={onAdd}>
                    <Plus aria-hidden="true" /> 添加服务
                </Button>
            </div>
            {services.length ? (
                <ul className="min-w-0 divide-y overflow-y-auto overscroll-contain">
                    {services.map((service) => (
                        <li key={service.serviceId} className="flex min-w-0 items-center gap-3 px-4 py-4 sm:px-5">
                            <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                                    <h3 className="text-sm font-medium wrap-anywhere">{service.serviceName.trim() || "未命名服务"}</h3>
                                    {Object.hasOwn(drafts, service.serviceId) && (
                                        <span className="text-xs text-muted-foreground">
                                            {unsaved.some((draft) => draft.serviceId === service.serviceId) ? "新增中" : "有未保存的修改"}
                                        </span>
                                    )}
                                    {service.serviceId === state.activeServiceId && (
                                        <span className="inline-flex items-center gap-1 rounded-md bg-success-soft px-1.5 py-0.5 text-xs text-success">
                                            <Check className="size-3" aria-hidden="true" /> 当前使用
                                        </span>
                                    )}
                                </div>
                                <p className="mt-1 text-xs leading-5 wrap-anywhere text-muted-foreground">
                                    {service.serviceName !== AI_PROVIDER_PRESETS[service.provider].label &&
                                        AI_PROVIDER_PRESETS[service.provider].label + " · "}
                                    {service.models.length} 个模型{service.defaultModel && ` · 默认 ${service.defaultModel}`}
                                </p>
                            </div>
                            <Button
                                size="sm"
                                variant="outline"
                                type="button"
                                aria-label={`编辑 ${service.serviceName.trim() || "未命名服务"} 配置`}
                                onClick={() => onEdit(service.serviceId)}
                            >
                                编辑
                            </Button>
                        </li>
                    ))}
                </ul>
            ) : (
                <p className="p-6 text-center text-sm text-muted-foreground">尚未添加服务。添加后即可在工作台选择模型。</p>
            )}
            {onReturn && (
                <div className="flex justify-end border-t px-4 py-3 sm:px-5">
                    <Button type="button" variant="outline" onClick={onReturn}>
                        返回工作台
                    </Button>
                </div>
            )}
        </section>
    )
}
