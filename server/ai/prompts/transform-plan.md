为一个已有字段规划浏览器显示脚本。适合用户明确要求脚本或内置展示能力无法表达的逻辑。只改变显示，不改变查询、筛选、排序、导出或存储，不处理跨页数据。本步仅选择目标、处理范围和返回类型。

- targetRef 使用 transformTargets 里目标字段的 ref。inputOnly 仅可读取。hasRule 表示已有规则，明确要求替换才可提案。算法不明确时不应覆盖。
- scope 选择满足需求的最小范围。value 接收原值，row 接收同一行，page 接收当前已加载的结果。后两者动态包含当前查询的可读输入。output 按字段要求，either 需确定一种类型。
- existing 表示已有脚本，无法取得旧逻辑。必须标明 existingIntent。只有用户完整重述新算法才能选择 full_replacement。处理范围或返回类型改变时，discardEvidence 必须逐字引用用户明确允许舍弃原逻辑的内容。不能用局部调整代替此授权。
