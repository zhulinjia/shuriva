import { ChartColumn, Table2, Users } from "lucide-react"
import { cn } from "@/lib/utils"

type ExampleScenario = {
    title: string
    description: string
    prompt: string
    icon: typeof Table2
}

const EXAMPLES: readonly ExampleScenario[] = [
    {
        title: "订单管理",
        description: "订单号搜索、订单状态筛选",
        prompt: "创建一个订单管理工作台，可以搜索订单号，按订单状态筛选。",
        icon: Table2,
    },
    {
        title: "客户管理",
        description: "客户资料搜索、详情查看",
        prompt: "创建一个客户管理工作台，可以按姓名搜索客户，点击一行查看客户详情。",
        icon: Users,
    },
    {
        title: "订阅分析",
        description: "订阅状态筛选、到期区间查询",
        prompt: "创建一个订阅分析工作台，可以按订阅状态和到期日期区间筛选会员。",
        icon: ChartColumn,
    },
]

export function ExampleScenarios({ generating, applyExample }: { generating: boolean; applyExample: (prompt: string) => void }) {
    return (
        <section className="mt-6" aria-labelledby="create-examples-heading">
            <div className="flex flex-wrap items-end justify-between gap-2">
                <div>
                    <h2 id="create-examples-heading" className="text-section-title font-semibold text-foreground">
                        从一个业务场景开始
                    </h2>
                    <p className="mt-1 text-caption text-muted-foreground">选择示例后可继续编辑</p>
                </div>
                <span className="text-caption text-muted-foreground">示例不会替你执行查询</span>
            </div>

            <div className="mt-3 grid gap-3 min-[700px]:grid-cols-3">
                {EXAMPLES.map((example) => {
                    const Icon = example.icon

                    return (
                        <button
                            key={example.title}
                            type="button"
                            disabled={generating}
                            onClick={() => applyExample(example.prompt)}
                            className={cn(
                                "rounded-lg border border-border bg-card p-4 text-left transition-colors",
                                "enabled:hover:border-primary/20 enabled:hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-50",
                            )}
                        >
                            <span className="inline-flex text-primary">
                                <Icon className="size-4" aria-hidden="true" />
                            </span>
                            <strong className="ml-2 align-top text-card-title font-medium text-foreground">{example.title}</strong>
                            <p className="mt-1 text-caption leading-relaxed text-muted-foreground">{example.description}</p>
                        </button>
                    )
                })}
            </div>
        </section>
    )
}
