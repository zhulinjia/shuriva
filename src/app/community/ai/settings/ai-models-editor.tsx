import { useId, useLayoutEffect, useRef, useState } from "react"
import { Check, Loader2, Plus, Trash2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Field, FieldError, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import { Switch } from "@/components/ui/switch"
import type { AiModel } from "@shared/schemas/ai-settings"
import type { AiModelDraft, AiModelTestResult } from "./ai-provider-draft"
import { AiTestFeedback } from "./ai-test-feedback"

type Props = {
    models: AiModelDraft[]
    defaultModel: string
    errors: Record<string, string>
    pending: boolean
    testingModel?: string
    activeTestModel?: string
    testedModels: Record<string, AiModelTestResult>
    testFailure?: { model: string; message: string }
    onChange: (rowKey: string, patch: Partial<AiModel>) => void
    onAdd: () => void
    onRemove: (rowKey: string) => void
    onDefault: (rowKey: string) => void
    onTest: (modelId: string) => void
}

export function AiModelsEditor({ compact = false, ...props }: Props & { compact?: boolean }) {
    const [expanded, setExpanded] = useState(!props.defaultModel)
    const enabled = props.models
        .filter((model) => model.enabled && model.id.trim())
        .map((model) => ({ ...model, label: model.label.trim() || model.id.trim() }))
    const selected = enabled.find((model) => model.id === props.defaultModel)
    const hasErrors = Object.keys(props.errors).some((field) => field === "defaultModel" || field.startsWith("models"))
    if (compact && hasErrors && !expanded) setExpanded(true)
    if (!compact) return <ModelList {...props} />
    if (expanded || !selected) {
        return <ModelList {...props} onCollapse={selected && props.defaultModel && !hasErrors ? () => setExpanded(false) : undefined} />
    }
    return (
        <div data-model-list tabIndex={-1} className="flex min-w-0 items-end gap-2">
            <label className="grid min-w-0 flex-1 gap-1.5 text-sm font-medium">
                默认模型
                <NativeSelect
                    value={selected.rowKey}
                    title={selected.id}
                    disabled={props.pending}
                    className="w-full min-w-0 [&>select]:truncate"
                    onChange={(event) => props.onDefault(event.target.value)}
                >
                    {enabled.map((model) => {
                        const duplicate = enabled.some((other) => model.rowKey !== other.rowKey && model.label === other.label)
                        return (
                            <option key={model.rowKey} value={model.rowKey}>
                                {duplicate ? `${model.label} · ${model.id}` : model.label}
                            </option>
                        )
                    })}
                </NativeSelect>
            </label>
            <Button type="button" variant="outline" disabled={props.pending} onClick={() => setExpanded(true)}>
                管理模型
            </Button>
        </div>
    )
}

function ModelList({ onCollapse, ...props }: Props & { onCollapse?: () => void }) {
    const id = useId()
    const list = useRef<HTMLElement>(null)
    const addedAfter = useRef<number | null>(null)
    useLayoutEffect(() => {
        if (addedAfter.current === null || props.models.length <= addedAfter.current) return
        addedAfter.current = null
        const input = list.current?.querySelector<HTMLInputElement>(`input[name="models.${props.models.length - 1}.label"]`)
        input?.focus({ preventScroll: true })
        input?.closest('[role="group"]')?.scrollIntoView({ behavior: "instant", block: "center" })
    }, [props.models.length])
    return (
        <section
            ref={list}
            data-model-list
            tabIndex={-1}
            aria-labelledby={`${id}-title`}
            className="min-w-0 rounded-md focus-visible:outline-2 focus-visible:outline-ring"
        >
            <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 id={`${id}-title`} className="mr-auto text-sm font-medium">
                    模型列表
                </h3>
                {onCollapse && (
                    <Button type="button" size="sm" variant="ghost" disabled={props.pending} onClick={onCollapse}>
                        收起
                    </Button>
                )}
                <Button type="button" size="sm" variant="outline" disabled={props.pending} onClick={() => {
                    addedAfter.current = props.models.length
                    props.onAdd()
                }}>
                    <Plus aria-hidden="true" />
                    添加模型
                </Button>
            </div>
            <p className="mt-2 text-xs leading-5 text-muted-foreground">
                保存后，已启用的模型会出现在工作台中。
            </p>
            <FieldError className="mt-2">{props.errors.models ?? props.errors.defaultModel}</FieldError>
            {!props.models.length && (
                <p className="py-5 text-sm text-muted-foreground">还没有模型，点击「添加模型」填写名称和 API 模型 ID。</p>
            )}
            <div className="mt-1 divide-y">
                {props.models.map((model, index) => (
                    <ModelRow key={model.rowKey} {...props} model={model} index={index} />
                ))}
            </div>
        </section>
    )
}

function ModelFields({ id, model, index, errors, pending, onChange }: Pick<Props, "errors" | "pending" | "onChange"> & {
    id: string
    model: AiModelDraft
    index: number
}) {
    return (
        <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)]">
            <Field data-invalid={Boolean(errors[`models.${index}.label`])}>
                <FieldLabel htmlFor={`${id}-label`} className="text-xs">
                    显示名称
                </FieldLabel>
                <Input
                    id={`${id}-label`}
                    name={`models.${index}.label`}
                    value={model.label}
                    placeholder="例如：业务分析模型"
                    disabled={pending}
                    onChange={(event) => onChange(model.rowKey, { label: event.target.value })}
                    aria-invalid={Boolean(errors[`models.${index}.label`])}
                    aria-describedby={errors[`models.${index}.label`] ? `${id}-label-error` : undefined}
                />
                <FieldError id={`${id}-label-error`}>{errors[`models.${index}.label`]}</FieldError>
            </Field>
            <Field data-invalid={Boolean(errors[`models.${index}.id`])}>
                <FieldLabel htmlFor={`${id}-api-id`} className="text-xs">
                    API 模型 ID
                </FieldLabel>
                <Input
                    id={`${id}-api-id`}
                    name={`models.${index}.id`}
                    value={model.id}
                    placeholder="服务商提供的实际模型 ID"
                    autoComplete="off"
                    spellCheck={false}
                    disabled={pending}
                    onChange={(event) => onChange(model.rowKey, { id: event.target.value })}
                    aria-invalid={Boolean(errors[`models.${index}.id`])}
                    aria-describedby={errors[`models.${index}.id`] ? `${id}-id-error` : undefined}
                />
                <FieldError id={`${id}-id-error`}>{errors[`models.${index}.id`]}</FieldError>
            </Field>
        </div>
    )
}

function ModelActivation({
    model, label, isDefault, pending, onChange, onDefault,
}: Pick<Props, "pending" | "onChange" | "onDefault"> & {
    model: AiModelDraft
    label: string
    isDefault: boolean
}) {
    return (
        <>
            <label className="flex items-center gap-2 text-xs">
                <Switch
                    size="sm"
                    checked={model.enabled}
                    disabled={pending}
                    aria-label={`启用 ${label}`}
                    onCheckedChange={(enabled) => onChange(model.rowKey, { enabled })}
                />
                启用
            </label>
            {isDefault ? (
                <span className="rounded bg-muted px-2 py-1 text-xs">默认模型</span>
            ) : (
                <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={pending}
                    aria-label={`将 ${label} 设为默认`}
                    onClick={() => onDefault(model.rowKey)}
                >
                    设为默认
                </Button>
            )}
        </>
    )
}

function ModelRow({ model, index, ...props }: Props & { model: AiModelDraft; index: number }) {
    const id = useId()
    const label = model.label || model.id || `模型 ${index + 1}`
    const modelId = model.id.trim()
    const isDefault = model.id === props.defaultModel && model.enabled
    const testing = props.pending && props.testingModel === modelId
    const tested = Object.hasOwn(props.testedModels, modelId) ? props.testedModels[modelId] : undefined
    const rowResult = tested?.source === "row" ? tested : undefined
    const error = props.testFailure?.model === modelId ? props.testFailure.message : undefined
    return (
        <div role="group" aria-label={`模型 ${label}`} className="grid min-w-0 scroll-mb-28 gap-2 py-3">
            <ModelFields id={id} model={model} index={index} errors={props.errors} pending={props.pending} onChange={props.onChange} />
            <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
                <ModelActivation
                    model={model}
                    label={label}
                    isDefault={isDefault}
                    pending={props.pending}
                    onChange={props.onChange}
                    onDefault={props.onDefault}
                />
                <div className="ml-auto flex items-center gap-2">
                    {!isDefault && <Button
                        id={`${id}-test-button`}
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={props.pending}
                        aria-label={`${tested || error ? "重新测试模型" : "测试模型"} ${modelId || label}`}
                        aria-describedby={testing || rowResult || error ? `${id}-test-feedback` : undefined}
                        className={
                            tested
                                ? "border-success-border bg-success-soft text-success hover:bg-success-soft hover:text-success"
                                : undefined
                        }
                        onClick={() => props.onTest(model.id)}
                    >
                        {testing && <Loader2 className="animate-spin" aria-hidden="true" />}
                        {!testing && tested && <Check aria-hidden="true" />}
                        {testing ? "测试中…" : tested || error ? "重新测试" : "测试"}
                    </Button>}
                    <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        disabled={props.pending}
                        aria-label={`移除模型 ${label}`}
                        onClick={() => props.onRemove(model.rowKey)}
                    >
                        <Trash2 aria-hidden="true" />
                    </Button>
                </div>
            </div>
            {(testing || rowResult || error) && (
                <div className="ml-auto w-full sm:max-w-xs">
                    <AiTestFeedback
                        id={`${id}-test-feedback`}
                        anchorId={props.activeTestModel === modelId ? `${id}-test-button` : undefined}
                        pending={testing}
                        result={rowResult}
                        error={error}
                    />
                </div>
            )}
        </div>
    )
}
