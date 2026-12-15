import { memo, useState } from "react"
import type { DatasourcePreferences, DatasourceTable } from "@shared/schemas/datasource-metadata"

export const SourceMetadataScope = memo(function SourceMetadataScope({
    tables,
    scope,
    onChange,
}: {
    tables: DatasourceTable[]
    scope: DatasourcePreferences["aiScope"]
    onChange: (value: DatasourcePreferences["aiScope"]) => void
}) {
    const [lastSelection, setLastSelection] = useState<typeof scope.tables>()
    return (
        <section className="rounded-lg border bg-card p-4">
            <h2 className="font-medium">提供给 AI 的结构</h2>
            <p className="mt-1 text-sm text-muted-foreground">
                助手可使用所选结构回答问题、查询记录或生成工作台。查询结果只展示给你，不发送给模型。此设置不替代用户数据访问权限。
            </p>
            <div className="mt-3 flex flex-wrap gap-x-6 gap-y-2 text-sm">
                <label className="flex items-center gap-2">
                    <input
                        type="radio"
                        name="ai-scope"
                        checked={scope.mode === "all"}
                        onChange={() => {
                            setLastSelection(scope.tables)
                            onChange({ ...scope, mode: "all" })
                        }}
                    />
                    全部读取到的表和字段（默认）
                </label>
                <label className="flex items-center gap-2">
                    <input
                        type="radio"
                        name="ai-scope"
                        checked={scope.mode === "selected"}
                        onChange={() =>
                            onChange({
                                mode: "selected",
                                tables: lastSelection ?? (
                                    scope.tables.length
                                        ? scope.tables
                                        : tables
                                              .map((table) => ({
                                                  name: table.name,
                                                  columns: table.columns.map((column) => column.name),
                                              }))
                                              .filter((table) => table.columns.length)
                                ),
                            })
                        }
                    />
                    仅选择的表和字段
                </label>
            </div>
            {scope.mode === "selected" && (
                <p className="mt-2 text-xs text-muted-foreground">在下方逐表勾选字段；未勾选的结构不会发送给 AI。</p>
            )}
        </section>
    )
})
