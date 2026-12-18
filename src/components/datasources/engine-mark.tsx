import { cn } from "@/lib/utils"

const ENGINE_MARKS = {
  PostgreSQL: { letter: "P", className: "bg-primary/10 text-primary" },
  MySQL: { letter: "M", className: "bg-info-soft text-info" },
  ClickHouse: { letter: "C", className: "bg-warning-soft text-warning" },
  SQLite: { letter: "S", className: "bg-info-soft text-info" },
  文件: { letter: "F", className: "bg-success-soft text-success" },
  "REST API": { letter: "R", className: "bg-primary/10 text-primary" },
  GraphQL: { letter: "G", className: "bg-warning-soft text-warning" },
}

export type EngineMarkEngine = keyof typeof ENGINE_MARKS

type EngineMarkProps = {
  engine: EngineMarkEngine
  size?: "sm" | "md" | "lg"
  className?: string
}

export function EngineMark({
  engine,
  size = "md",
  className,
}: EngineMarkProps) {
  return (
    <span
      className={cn(
        "grid shrink-0 place-items-center rounded-md font-semibold",
        size === "sm" && "size-5 text-[10px]",
        size === "md" && "size-7 text-[11px]",
        size === "lg" && "size-9 text-sm",
        ENGINE_MARKS[engine].className,
        className
      )}
      aria-hidden="true"
    >
      {ENGINE_MARKS[engine].letter}
    </span>
  )
}
