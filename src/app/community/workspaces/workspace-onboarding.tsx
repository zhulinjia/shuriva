import type { ReactNode } from "react"
import { Link } from "react-router"
import { useQuery, type UseQueryResult } from "@tanstack/react-query"
import { ArrowRight, CircleCheck, Plus } from "lucide-react"
import type { PublicDatasource } from "@shared/schemas/datasource"
import { Button } from "@/components/ui/button"
import { buttonVariants } from "@/components/ui/button-variants"
import { WorkspaceIllustration } from "./workspace-illustration"
import { providerListQuery } from "../queries"

function nextStep(sources: UseQueryResult<PublicDatasource[]>, models: UseQueryResult<number>) {
    if (sources.fetchStatus === "paused" || models.fetchStatus === "paused") return <>恢复网络后会重新读取配置。<br />你可以先在创建页填写需求。</>
    if (sources.isError || models.isError) return <>请重试读取失败的配置。<br />已保存的设置无需重新添加。</>
    if (!sources.isSuccess || !models.isSuccess || sources.isFetching || models.isFetching) return "可以先进入创建页，写下你想解决的业务问题。"
    if (!sources.data.length) return models.data
        ? <>生成模型已就绪。<br />请先添加数据源，再向 AI 提问。</>
        : <>连接数据库、API 或导入文件。<br />配置模型后，就能用自然语言查询。</>
    if (!models.data) return <>数据源已就绪。<br />配置模型后就能向 AI 提问。</>
    return <>选择数据源，用一句话描述你的需求。<br />AI 会生成图表和表格，预览满意后再保存。</>
}

function SetupStatus({ query, name, completed, children }: {
    query: UseQueryResult
    name: string
    completed?: string
    children: ReactNode
}) {
    const heading = <span className="font-medium text-foreground">{name}</span>
    if (query.fetchStatus === "paused") return <span role="status">{name}离线</span>
    if (query.isPending || query.isFetching) return <span role="status">正在读取{name}…</span>
    if (query.isError) return <div className="flex flex-wrap items-center gap-1">
        <span role="alert" className="text-destructive">{name}读取失败</span>
        <Button size="sm" variant="outline" onClick={() => void query.refetch()} aria-label={"重试读取" + name}>重试</Button>
    </div>
    return completed ? <span className="inline-flex items-center gap-1.5">
        <CircleCheck aria-hidden className="size-4 text-success" />{heading}<span>{completed}</span>
    </span> : children
}

export function WorkspaceOnboarding({ sources, onCreate }: {
    sources: UseQueryResult<PublicDatasource[]>
    onCreate: () => void
}) {
    const models = useQuery({
        ...providerListQuery,
        select: data => data.providers.reduce((count, service) => count + service.models.filter(model => model.enabled).length, 0),
    })
    const link = buttonVariants({ variant: "link", className: "h-9 gap-1 px-1" })
    return (
        <section aria-label="首次创建工作台"
            className="mx-auto grid max-w-5xl items-center gap-4 py-5 @lg:py-10 @min-[740px]:min-h-[min(65svh,38rem)] @min-[740px]:grid-cols-[1fr_1.08fr] @min-[740px]:gap-8 @min-[740px]:px-6 @min-[940px]:gap-14">
            <div className="min-w-0 text-center @min-[740px]:text-left">
                <h2 className="text-display font-semibold text-primary @min-[512px]:text-3xl @min-[940px]:text-4xl">从一个问题开始</h2>
                <p className="mx-auto mt-4 max-w-[24em] text-body leading-relaxed text-balance text-muted-foreground @lg:text-base @lg:leading-7 @min-[740px]:mx-0">
                    {nextStep(sources, models)}
                </p>
                <Button onClick={onCreate} className="mt-6 h-12 gap-2 px-6 text-base font-semibold @lg:mt-8">
                    <Plus className="size-5" aria-hidden />创建工作台
                </Button>
                <div role="group" aria-label="创建准备情况"
                    className="mt-5 flex flex-wrap items-center justify-center gap-x-6 gap-y-2 text-nav text-muted-foreground @min-[740px]:justify-start">
                    <SetupStatus name="数据源" query={sources} completed={sources.data?.length ? `已添加 ${sources.data.length} 个` : undefined}>
                        <Link to="?section=sources" className={link}>添加数据源<ArrowRight aria-hidden /></Link>
                    </SetupStatus>
                    <SetupStatus name="模型" query={models} completed={models.data ? `已启用 ${models.data} 个` : undefined}>
                        <Link to="?section=settings" className={link}>配置模型<ArrowRight aria-hidden /></Link>
                    </SetupStatus>
                </div>
            </div>
            <WorkspaceIllustration />
        </section>
    )
}
