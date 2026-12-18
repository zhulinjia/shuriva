import { Check } from "lucide-react"
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import { cn } from "@/lib/utils"
import { AI_PROVIDER_PRESETS } from "@shared/ai-settings"
import { aiProviderSchema } from "@shared/schemas/ai-settings"
import type { useAiProviderSettings } from "./use-ai-provider-settings"

type Settings = ReturnType<typeof useAiProviderSettings>
type FieldsProps = Pick<Settings, "provider" | "draft" | "errors" | "updateField" | "selectProvider" | "canReuseKey"> & {
    id: string
    compact: boolean
    configured: boolean
    pending: boolean
}

export function AiProviderFields({ provider, selectProvider, ...fields }: FieldsProps) {
    return (
        <>
            <div className="grid min-w-0 grid-cols-2 gap-3 sm:gap-4">
                <ServiceFields {...fields} provider={provider} selectProvider={selectProvider} />
            </div>
            <div className="grid min-w-0 gap-3 sm:grid-cols-2 sm:gap-4">
                <ServiceAddress {...fields} protocol={AI_PROVIDER_PRESETS[provider].protocol} />
                <ServiceKeyField {...fields} />
            </div>
        </>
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
}: Omit<FieldsProps, "compact" | "canReuseKey">) {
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

function ServiceAddress({
    id, compact, draft, errors, updateField, pending, protocol,
}: Pick<FieldsProps, "id" | "compact" | "draft" | "errors" | "updateField" | "pending"> & { protocol: string }) {
    return (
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
    )
}

function ServiceKeyField({
    compact, id, configured, pending, draft, errors, canReuseKey, updateField,
}: Omit<FieldsProps, "provider" | "selectProvider">) {
    const replacingKey = Boolean(draft.apiKey.trim())
    const keySaved = configured && canReuseKey && !replacingKey
    const keyStatus = replacingKey ? "新密钥待保存" : keySaved ? "密钥已保存" : configured ? "新地址需要密钥" : "尚未保存密钥"
    return (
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
    )
}
