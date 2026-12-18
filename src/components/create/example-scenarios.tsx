import { useState } from "react"
import { ChartColumn, ChevronDown, Table2, TrendingUp, Users } from "lucide-react"
import { TrendTemplate } from "./trend-template"
import { Button } from "@/components/ui/button"

type ExampleScenario = {
    title: string
    prompt: string
    icon: typeof Table2
}

const EXAMPLES: readonly ExampleScenario[] = [
    {
        title: "订单管理",
        prompt: "创建一个订单管理工作台，可以搜索订单号，按订单状态筛选。",
        icon: Table2,
    },
    {
        title: "客户管理",
        prompt: "创建一个客户管理工作台，可以按姓名搜索客户，点击一行查看客户详情。",
        icon: Users,
    },
    {
        title: "订阅分析",
        prompt: "创建一个订阅分析工作台，可以按订阅状态和到期日期区间筛选会员。",
        icon: ChartColumn,
    },
]

export function ExampleScenarios({ generating, applyExample }: { generating: boolean; applyExample: (prompt: string) => void }) {
    const [expanded, setExpanded] = useState(false)
    function fill(prompt: string) {
        setExpanded(false)
        applyExample(prompt)
    }
    const style = "h-10 gap-2 rounded-full px-3 text-primary sm:px-4"
    return (
        <section className="@container mt-5 sm:mt-6" aria-label="业务场景示例">
            <div className="mx-auto grid max-w-xs grid-cols-2 gap-2 @min-[540px]:flex @min-[540px]:max-w-none @min-[540px]:justify-center @min-[540px]:gap-3">
                {EXAMPLES.map(({ title, prompt, icon: Icon }) => (
                    <Button key={title} type="button" variant="secondary" className={style} disabled={generating}
                        title={prompt} onClick={() => fill(prompt)}>
                        <Icon aria-hidden />{title}
                    </Button>
                ))}
                <Button type="button" variant="secondary" className={style} aria-controls="trend-template"
                    aria-expanded={expanded} aria-label="定制趋势分析模板" onClick={() => setExpanded(!expanded)}>
                    <TrendingUp aria-hidden />趋势分析
                    <ChevronDown aria-hidden className={expanded ? "size-3.5 rotate-180" : "size-3.5"} />
                </Button>
            </div>
            <div id="trend-template" hidden={!expanded}>
                <TrendTemplate generating={generating} applyExample={fill} />
            </div>
        </section>
    )
}
