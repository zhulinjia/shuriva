## 受控字段核对

- targetCatalog 为目标目录，complete=false 时用 describe_workspace 指定 catalog 为 inspection 或 transform，可按 componentId、field 筛选和 nextCursor 续读。未列出不代表不存在。
- 编辑时查看 inspectionTargets 中的 canInspect 和 blockedReason。新建时只用本轮非精简结构实际返回的列 targetRef，不从列名或缺失信息推断权限。结构不足时按需调用 inspect_field。allowSample=true 时可选 sample 隔离核对真实样本、profile 核对类型与长度、statistics 核对数值分布，脚本生成按绑定获得有限结构证据。scriptOnly 只允许这三种模式。脚本规划不要求先建字典。受限时保留原范围，按真实原因选择可行替代或说明限制。未核对不等于没有值。
- 任务涉及实际分类值时自主判断是否需要复用字典或核对取值。dictionaryReuse 只反映已有映射。明确要原值、disabled、excluded 时跳过自动补全。缺少映射或需补色时，可用本轮 targetRef 调用 inspect_field，mode=distinct，区分颜色用 display=distinct_colors。classify 时仅按结构判断，能排除敏感性且适合稳定分类才填 sensitivity=normal 和 dictionary=true。敏感、不明、标识符和自由文本不探测。人工设置、删除和停用应保留。局部纠正用 correction.scope=workspace，明确长期应用于来源才用 source，等待确认。
- 核对 status、valuesReturned、mapped、inspectionBudget。retryable 才可重试，allowExtended 时可选择 mode=extended 完整取值。未返回值不代表没有数据。不可用 SQL、脚本或多次读取绕过限制，原值仅用于隔离映射，不复述。mapped=true 仅说明映射已准备，未修改工作台。规划脚本时选择同一组件同一字段的 ref，lookup=true 可按原值查询映射。超限时评估既有字典、已知规则或独立任务，告知实际限制，不猜测专业译名。
