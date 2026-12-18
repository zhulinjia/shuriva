import { Check, Loader2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { AiTestFeedback } from "./ai-test-feedback"
import type { useAiProviderSettings } from "./use-ai-provider-settings"

type Settings = ReturnType<typeof useAiProviderSettings>
export type PendingAction = "save" | "activate" | "test" | "reload"

type ActionProps = Pick<Settings, "testFailure" | "failure" | "success" | "reloadAfterConflict"> & {
    onReturn?: () => void
    id: string
    hasActiveProvider: boolean
    pending?: PendingAction
    defaultTestActive: boolean
    defaultTestResult?: Settings["testedModels"][string]
    onTest: () => void
}

function DefaultTestButton({
    id, pending, defaultTestResult, onTest, testingDefault, hasFeedback,
}: Pick<ActionProps, "id" | "pending" | "defaultTestResult" | "onTest"> & {
    testingDefault: boolean
    hasFeedback: boolean
}) {
    return (
        <Button
            id={`${id}-default-test-button`}
            type="button"
            variant="outline"
            disabled={!!pending}
            onClick={onTest}
            aria-describedby={hasFeedback ? `${id}-default-test-feedback` : undefined}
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
    )
}

function SaveFeedback({
    pending, reloadAfterConflict, failure, success,
}: Pick<ActionProps, "pending" | "reloadAfterConflict" | "failure" | "success">) {
    return (
        <>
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
        </>
    )
}

export function ProviderActions({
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
}: ActionProps) {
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
                <DefaultTestButton
                    id={id}
                    pending={pending}
                    defaultTestResult={defaultTestResult}
                    onTest={onTest}
                    testingDefault={testingDefault}
                    hasFeedback={testingDefault || !!footerResult || testFailure?.source === "default"}
                />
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
            <SaveFeedback pending={pending} reloadAfterConflict={reloadAfterConflict} failure={failure} success={success} />
        </div>
    )
}
