import { providerListQuery } from "../../queries"
import { useQuery } from "@tanstack/react-query"
import { Button } from "@/components/ui/button"
import { apiErrorMessage } from "@/services/api/http"
import { AiProviderSettings } from "./ai-provider-settings"
import { MobileNavigation } from "../../layout/community-sidebar"

export function AiSettingsPage({
    onDirtyChange,
    onPendingChange,
}: {
    onDirtyChange: (dirty: boolean) => void
    onPendingChange: (pending: boolean) => void
}) {
    const settings = useQuery(providerListQuery)
    return (
        <div className="mx-auto w-full max-w-5xl p-6 md:p-10">
            <div className="flex items-center gap-2">
                <MobileNavigation />
                <h1 className="text-2xl font-semibold">AI 设置</h1>
            </div>
            <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
                同一类型可以添加多个服务，分别设置地址、密钥和模型。创建或修改工作台时可临时选择其他模型。
            </p>
            {settings.isError && (
                <div className="mt-5 flex flex-wrap items-center gap-3">
                    <p role="alert" className="text-sm text-destructive">
                        {settings.data
                            ? "无法刷新已保存的配置，当前输入已保留。"
                            : apiErrorMessage(settings.error, "读取 AI 配置失败，请重试。")}
                    </p>
                    <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={settings.isFetching}
                        onClick={() => void settings.refetch()}
                    >
                        重新读取
                    </Button>
                </div>
            )}
            {settings.data ? (
                <AiProviderSettings state={settings.data} onDirtyChange={onDirtyChange} onPendingChange={onPendingChange} />
            ) : settings.isPending ? (
                <p className="mt-7 text-sm text-muted-foreground" role="status">
                    {settings.fetchStatus === "paused" ? "当前离线，恢复网络后可重新读取配置。" : "正在读取配置…"}
                </p>
            ) : null}
        </div>
    )
}
