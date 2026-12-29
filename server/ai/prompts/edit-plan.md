规划可选。类型、数量和步骤可调整，换方案无需重置计划。可执行计划会修改草稿。targetId 用现有组件 ID，field 用输出键。按需查 plan.<kind> 参数。可调整依赖与分组，保留已确认条件。需要后续提案时只交剩余变更。自定义命名和脚本的 requirement 保留必要的完整规则与用户明确指定的输出样式，禁止复制历史、脚本或私有值。

- 改顺序优先用 place，before、after 写 anchorId，start、end 省略。add 追加，update 分别列出变更的 aspect。只在 componentScope.rowEdit 为布尔值时可独立切换行编辑入口。
- 仅在这里调整组件结构和字段名称。用户需要转换展示值时用 plan_transform 生成脚本，所需字段按需探测。
- 整表和明细表头可用 language=zh，用户指定其他语言或命名规则时用 custom 并填写 requirement。局部表头可直接用 columns[].label。labelFields 同样支持 zh/custom。
- labelFields 独立提交，可用 groups 按组件 ID 分组完整覆盖所选统计组件。只在 selected 时列 targetIds。各组统一校验交付。
- subview 必须列明 fields，确需所有可见字段用 all。复制独立记录组件用 copy，不复制写入入口。局部调整用 recordEdit，借用布局用 borrow 并显式映射所有展示字段。
