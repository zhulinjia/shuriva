import { useId, type Ref } from "react"
import { Cpu, RefreshCw, Settings } from "lucide-react"
import { Button } from "@/components/ui/button"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import type { AssistantError } from "@shared/schemas/assistant-error"
import type { AiModelSelection } from "@shared/schemas/ai-settings"
import type { useAiModelSelection } from "./use-ai-model-selection"

type Props = ReturnType<typeof useAiModelSelection> & {
    disabled?: boolean
    onOpenSettings: () => void
    variant?: "compact" | "toolbar"
    recovery?: AssistantError["action"]
    ref?: Ref<HTMLSelectElement>
}

export function AiModelSelect({
    providers,
    selection,
    reselect,
    setSelection,
    options,
    defaultOption,
    current,
    disabled = false,
    onOpenSettings,
    variant,
    recovery,
    ref,
}: Props) {
    const id = useId()
    const toolbar = variant === "toolbar"
    const compact = variant !== undefined
    const defaultLabel = defaultOption?.shortLabel
    const encode = ({ provider, serviceId, modelId }: AiModelSelection) =>
        JSON.stringify({ provider, serviceId, modelId })
    if (compact && (providers.isError || providers.isPending || !options.length)) {
        return <ModelSetupButton providers={providers} disabled={disabled} onOpenSettings={onOpenSettings} toolbar={toolbar} />
    }
    return (
        <div className={toolbar ? "flex min-w-0 flex-1 items-center gap-1"
            : compact ? "relative min-w-0 flex-initial text-primary @sm:max-w-64" : "grid min-w-0 gap-1.5"}>
            <label htmlFor={id} className={compact ? "sr-only" : "text-xs font-medium"}>
                生成模型
            </label>
            {variant === "compact" && <Cpu className="pointer-events-none absolute top-2.5 left-2 z-10 hidden size-4 @sm:block" aria-hidden="true" />}
            <NativeSelect
                ref={ref}
                id={id}
                size={toolbar ? "sm" : "default"}
                className={
                    toolbar
                        ? "min-w-0 max-w-full [&>select]:truncate [&>select]:border-transparent [&>select]:pr-6 [&>select]:pl-1.5 [&>select]:text-xs [&>select]:hover:bg-muted [&>svg]:right-1"
                        : compact
                        ? "min-w-0 max-w-full [&>select]:h-9 [&>select]:w-auto [&>select]:max-w-full [&>select]:truncate [&>select]:border-transparent [&>select]:pr-5 [&>select]:pl-1 [&>select]:field-sizing-content [&>select]:hover:bg-muted [&>svg]:right-1 @sm:[&>select]:pr-7 @sm:[&>select]:pl-7 @sm:[&>svg]:right-2"
                        : "w-full min-w-0"
                }
                value={reselect ? "reselect" : selection ? encode(selection) : ""}
                title={compact ? `${current?.label ?? "选择模型"}${current?.idSuffix ?? ""}，仅用于本次生成，不更改默认模型。` : undefined}
                disabled={disabled || providers.isPending}
                aria-invalid={reselect}
                aria-describedby={`${id}-help`}
                onChange={(event) => {
                    const value = event.target.value
                    if (value === "settings") return onOpenSettings()
                    if (!value) return setSelection()
                    const option = options.find((item) => encode(item.value) === value)
                    if (option) setSelection(option.value)
                }}
            >
                <NativeSelectOption value="" disabled={!defaultOption}>
                    {providers.isPending ? "正在读取模型…" : defaultOption ? `默认 · ${defaultLabel}` : "选择生成模型"}
                </NativeSelectOption>
                {reselect && <NativeSelectOption value="reselect" disabled>配置已变化，请重新选择</NativeSelectOption>}
                {options.map((option) => (
                    <NativeSelectOption key={encode(option.value)} value={encode(option.value)}>
                        {option.isDefault ? "固定 · " : ""}{compact ? option.shortLabel : option.label}
                        {(!toolbar || options.some((item) => item !== option && item.shortLabel === option.shortLabel)) && option.idSuffix}
                    </NativeSelectOption>
                ))}
                {providers.data && <NativeSelectOption value="settings">管理模型服务…</NativeSelectOption>}
            </NativeSelect>
            <ModelSelectionHelp
                id={id}
                providers={providers}
                disabled={disabled}
                variant={variant}
                recovery={recovery}
                options={options}
                reselect={reselect}
                onOpenSettings={onOpenSettings}
            />
        </div>
    )
}

function ModelSetupButton({
    providers, disabled, onOpenSettings, toolbar,
}: Pick<Props, "providers" | "disabled" | "onOpenSettings"> & { toolbar: boolean }) {
    const offline = providers.fetchStatus === "paused"
    const retry = providers.isError || offline
    const busy = providers.isFetching
    return (
        <Button
            type="button"
            variant="ghost"
            size={toolbar ? "sm" : "lg"}
            className={toolbar ? "min-w-0 flex-1 justify-start px-1.5" : "min-w-0 max-w-[42%] gap-1 px-1 text-primary @sm:gap-1.5 @sm:px-2"}
            disabled={disabled || busy || offline}
            onClick={retry ? () => void providers.refetch() : onOpenSettings}
            aria-haspopup={retry ? undefined : "dialog"}
        >
            {retry ? <RefreshCw aria-hidden="true" /> : <Cpu aria-hidden="true" />}
            <span className="truncate">{offline ? "当前离线" : busy ? "正在读取模型…" : retry ? "重试读取模型" : "配置模型"}</span>
        </Button>
    )
}

function ModelSelectionHelp({
    id, providers, disabled, variant, recovery, options, reselect, onOpenSettings,
}: Pick<Props, "providers" | "disabled" | "variant" | "recovery" | "options" | "reselect" | "onOpenSettings"> & {
    id: string
}) {
    const toolbar = variant === "toolbar"
    const compact = variant !== undefined
    return (
        <>
            {recovery === "reselect" && (
                <Button type="button" size={toolbar ? "icon-sm" : "xs"} variant={toolbar ? "ghost" : "link"}
                    aria-label="重新读取模型" title="重新读取模型" disabled={providers.isFetching || disabled} onClick={() => void providers.refetch()}>
                    {toolbar ? <RefreshCw aria-hidden="true" /> : "重新读取模型"}
                </Button>
            )}
            {recovery === "configure" && (
                <Button type="button" size={toolbar ? "icon-sm" : "xs"} variant={toolbar ? "ghost" : "link"}
                    aria-label="检查模型配置" title="检查模型配置" onClick={onOpenSettings}>
                    {toolbar ? <Settings aria-hidden="true" /> : "检查模型配置"}
                </Button>
            )}
            <div id={`${id}-help`} className={compact ? "sr-only" : "text-xs leading-5 text-muted-foreground"}>
                {providers.isError ? (
                    <span role="alert">
                        模型列表读取失败。
                        <Button
                            type="button"
                            size="xs"
                            variant="link"
                            disabled={providers.isFetching}
                            onClick={() => void providers.refetch()}
                        >
                            重试
                        </Button>
                    </span>
                ) : providers.data && !options.length ? (
                    <>
                        暂无可用模型。
                        <Button type="button" size="xs" variant="link" onClick={onOpenSettings}>
                            配置模型
                        </Button>
                    </>
                ) : reselect ? (
                    <span role="alert" className="text-destructive">
                        服务配置或默认模型已变化，请重新选择模型。
                    </span>
                ) : (
                    "仅用于本次生成，不更改默认模型。"
                )}
            </div>
        </>
    )
}
