# 工作台助手显示效果与自主纠错验收

本次在已有[任务恢复优化](2026-12-29-assistant-recovery.md)上继续。冻结原始目标、授权和累计预算。由模型选择处理顺序和实现，服务端核对可验证的事实。对已有配置的重复提案，服务端只确认没有变更。单项显示修改需要额外对照原指令和生效效果复核。模型能修正时继续，无法完成时根据未解决的事实解释。服务中断或解释无效才显示系统诊断。

## 五个阶段

| 阶段 | 交付与验收重点 |
| --- | --- |
| 1 | [统一无变化结果](../../server/workspaces/editing/unchanged.ts)和[纠错反馈](../../server/ai/turn-repair.ts)。独立复测 11 项，包含部分交付、撤权及取消 |
| 2 | [格式生效规则](../../shared/schemas/workspace-blocks/table-format.ts)与渲染、复制、编辑和图表分析保持一致。独立检查 49 项及 59 项边界。修复受保护空值文字在同绑定编辑中丢失的问题 |
| 3 | [交付核对](../../server/ai/delivery-review.ts)结合精确目标、原始要求和固定合成输入。独立验收发现模型把目标和提案都写成近似值时可漏检，修复后复测 17 项、12 项模拟及 3 项隐私检查 |
| 4 | [重新规划](../../server/ai/workspace-recovery.ts)、[字段取值范围](../../server/ai/field-inspection-scope.ts)、分项规则、任务证据及[脚本继续](../architecture/browser-script-transforms.md#从提案到生效)。独立复测 173 项、脚本 52 项及更新后 31 项，跨模块 12 项。修复了字段顺序导致的无关标题变动误判 |
| 5 | [动作目录](../../shared/action-operations.ts)统一标识、版本和触发方式，[提供商适配](../../server/ai/provider-options.ts)集中协议、用途和参数。保留现有操作、默认值和授权链。同步编码、产品、交互、数据安全及质量验收五份项目技能，运行时使用产品提示词和契约 |

各组有交集。固定响应和本地传输验证可用选项、实际校验和副作用。不能据此估算某个真实模型的选路概率、语言理解能力或线上时延。未接入真实模型和生产数据。

## 28 项对照

| 编号 | 输入与应观察结果 | 本地证据 |
| --- | --- | --- |
| A01 | 上轮已换算为上海时间，本轮要求去掉文字。原样重提收到无变化反馈，确认新格式后保留秒和跨日换算，查询及另一张表不变 | [连续编辑](../../tests/server/assistant-followup.test.ts)、[复制](../../tests/server/table-format.test.ts)、[Chrome](../../tests/table-format.browser.js) |
| A02–A05 | 要四位却重复两位、提交三位或把目标也改成三位均需纠正。已经四位、添加等效默认配置均不重存 | [原始要求与生效结果](../../tests/server/assistant-followup.test.ts) |
| A06–A08 | 隐藏币符保留换算。百分比切换进度保留输入单位，68 保持 68%。十分制 8 分保持 8/10 | [单元格和复制](../../tests/server/table-format.test.ts) |
| A09–A10 | 同一阈值 80，高于仅报 90，低于仅报 70，等号及长小数边界另检 | [图表分析](../../tests/server/chart-analysis.test.ts) |
| A11–A13 | 已有说明但参数缺失，先向模型反馈。错误目标可在选中范围内改正，越界目标禁止执行 | [编辑回合](../../tests/server/display-turn.test.ts) |
| A14–A16 | 已授权列可核对。存在筛选条件或没有授权时只提供受控原因，不扩大取值 | [探针范围](../../tests/server/field-inspection.test.ts) |
| A17–A18 | 同一需求分别通过内置格式、查询、脚本提案。格式受阻后改用受检查询。重复无效 SQL 后模型可以重新规划，保留原事项及预算 | [多路径](../../tests/server/assistant-explanation.test.ts)、[重复失败](../../tests/server/partial-delivery.test.ts) |
| A19–A20 | 先生成草稿再继续，手动保存后重核目标。两个脚本逐个提案，未确认、隐藏、变更查询或沿用旧引用不能跳过检查 | [脚本回合](../../tests/server/transform-ai.test.ts)、[浏览器单项确认](../../tests/transform-ai.browser.js) |
| A21 | 模型中断，仅在允许部分交付时保留已核验组。整体交付暂缓，并说明真实故障 | [阶段交付](../../tests/server/workspace-stage.test.ts) |
| A22–A23 | 调整标题保留独立列证据，修改精度、来源或依赖后需要复核 | [任务记忆](../../tests/server/workspace-memory.test.ts) |
| A24–A25 | 40 组件局部修改只改目标，首轮仍能选探针和脚本。200 轮对话保留目标、近期决定和受控回查 | [压力矩阵](../../tests/server/workspace-pressure.ts)、[对话窗口](../../tests/server/assistant-memory.test.ts) |
| A26–A27 | 重复没有变化时有界停止并传达原因。取消、授权或修订变化时中断旧结果 | [编辑失败](../../tests/server/assistant-edit-failures.test.ts)、[撤权及取消](../../tests/server/partial-delivery.test.ts)、[记忆冲突](../../tests/assistant-saved-memory.browser.js) |
| A28 | 可按需查看合成示例，内容与渲染一致，无需读真实记录，不能据此增加权限 | [能力示例](../../tests/server/edit-capabilities.test.ts) |

## 使用边界

- 隐藏标签与取消时区换算分开。带明确偏移的时间按指定时区转换，无时区的时间不擅自解释为 UTC。自定义空值文案只在原绑定保留。
- 进度条未指定比例仍按 0 到 100。显式 `scale: "unit"` 的输入按 0 到 1 处理。已有工作台如曾显式配置原单位却传入 0 到 100，需要核对配置。本次未迁移实例或改写已保存文档。
- 模型可提议脚本，不能启用脚本。用户继续后重核授权与绑定，剩余目标提示有效期 15 分钟。每项仍须在浏览器试运行并确认。多项目标的跨轮回放使用模拟确认状态，实际单项试跑与保存另由浏览器覆盖。

## 扩展检查与首次失败

- 对照组首轮 1,042 项，1,039 项通过。两条旧断言把“没有变化”当作文本回复，已改为检查内部幂等结果及其隐私边界。另一个失败来自裁剪复核上下文时移除了配色对应的可见列。只补回同组件、同字段、同展示位置的列，不能将其充当配色证据。新增断言确保无关列不会进入复核。
- 独立验收发现非表格格式只补默认属性时仍可生成无效草稿。对照[指标和图表](../../tests/server/presentation-plan.test.ts)及[附加系列](../../tests/server/chart-ai-series.test.ts)实际格式配置和生效结果，保证标题变化不会伪装成格式变化。隐藏列只做本地等效比较，真正的预配置仍可保存。
- 复验组覆盖 106 个文件，1,052 项通过。改用分组执行，原先未分组的全量尝试在执行期间停止，未将其计为全仓通过。之前通过的重型导出用例单独计，复验组加入展示编辑用例。跨轮修复后再检查 185 项，重规划夹具更新后再测 42 项，均通过。
- 连续编辑浏览器初测暴露了旧模拟复核器依赖分项清单的问题。调整后发现真实跨轮问题，单项显示复核完成后，下一轮仍被当成旧任务，导致查询能力时就必须声明交付。改为仅保留这次回执、历史及已核实位置，不遗留该已完成单项。Chrome 保存、刷新、再追问实测两次修改、两次复核、一次查能力，写入两次。连续修改还覆盖指标数值、变更布局及重复布局不写入。
- 恢复模拟器按是否已声明目标，分别核对可用的非读取工具集合。已声明目标且预算允许时可返回规划，未声明时原有限制不变。审批、撤权、现有查询预检和触发范围均未放宽。
- 独立安全审查的 17 项与 24 项检查通过，修复字段证据类型后再核查 13 项。沙箱首次创建 SQLite 测试来源失败，允许本地子进程后同条件通过。服务端 HTTP 注入分别拒绝未登录、旧修订和撤权。表列、指标、图表横纵轴、系列和详情六处自定义空值均未进入元数据、复核、历史或示例。动作与工作流组合 71 项，字段证据和动作注册 18 项，提供商与策略 21 项，均通过。覆盖四个适配器、五种用途及 429 单次请求约束。所有组存在交集。
- Chrome 图表分析与其他回归同时运行时触及 180 秒，保持原门槛重跑用时 125.9 秒通过。脚本运行时并发首测出现意料之外的时间限制，独立重跑通过。未调整产品限制、测试时限或隔离策略。多任务争用下仍有耗时波动。

## 短测与条件预测

使用两个各 100 万行的隔离 SQLite 来源，每轮 36 个共享计数请求和 4 个分页请求。实测 309 秒、10 轮、400 次逻辑读取，包含与浏览器、类型检查等并行的时间。逐轮耗时为 2651、1993、2402、3749、2942、5917、4922、3162、7481、3063 毫秒。P50 为 3063 毫秒，P95 为 7481 毫秒，低于 10 秒门槛。峰值工作进程 5，每轮完成后活跃数 0。单轮事件循环 P99 最高 96 毫秒。显式回收后的堆内存首尾均 43 MiB，进程 RSS 由 150 到 151 MiB。

首轮立即开始，每轮结束后间隔 30 秒。假设设备和负载不变，按均值 3.8282 秒计算，72 小时约为 `ceil((259200 + 30) / (30 + 3.8282))` 即 7664 轮、306560 次逻辑读取。按本次 P95 或 P50 持续运行的两个情景分别约为 6917 或 7841 轮。短样本及整数内存采样不能验证慢性泄漏、跨日变化和持续争用。未运行 72 小时，以上仅为吞吐量预测。

## 性能对照

[压力程序](../../tests/server/workspace-pressure.ts)截获序列化的本地模拟请求，每次独立启动，预热后执行相同的 22 组 35 回合。三轮均为 35/35，38 次请求。历史列取自[上轮验收记录](2026-12-29-assistant-recovery.md)，没有在同一时段重建上次未提交工作区。时延包含进程调度和本地协议处理，不能将差异直接归因于某项改动。

| 指标 | 历史 | 本次 |
| --- | ---: | ---: |
| 每轮产生预期草稿且保留探针、脚本选项 | 35/35 | 35/35 |
| 最大单次请求字节数 | 102053 | 106032 |
| 单回合最大累计字节数 | 162625 | 170583 |
| 最大上下文字节数 | 60811 | 60811 |
| P50 中位数，毫秒 | 153.0 | 164.9 |
| P95 中位数，毫秒 | 817.3 | 1018.0 |
| 峰值 RSS 中位数，MiB | 329.5 | 344.9 |

并发初测的 P95 为 1804.0 毫秒。独立进程三轮 P95 依次为 1161.9、1018.0、909.0 毫秒，中位数较历史高 24.55%。最大单次请求增加 3.90%。压力矩阵主操作为局部改名。另做最大组合局部显示修改的独立回放，40 组件、20 查询、500 列、10 来源，只处理末组件末列。读取结构、提交、复核共 3 次请求，最大 104580 字节，累计 175987 字节，未读业务行，其他组件及所有查询不变。单项显示复核会额外消耗一次模型请求，仍计入原预算。

两个 10 万行 SQLite 来源验证共享计数、4 轮各 12 个分页请求、4 个执行中、40 个取消、1 个拒绝和独立来源恢复。容量组使用两个各 100 万行来源，500 张表、10000 字段、500 个工作台，目录 801 毫秒、列表 12 毫秒，连续 8 轮刷新 P50 为 3346 毫秒，P95 为 4982 毫秒。以上测试只在本机隔离环境执行。

## 浏览器和产物复验

生产构建后按影响选择 Chrome 场景。分批核对通过的 11 个入口为 `assistant-followup`、`assistant-saved-memory`、`chart-analysis`、`chart-settings`、`table-format`、`transform-ai`、`workspace-increment`、`assistant-diagnostics`、`field-inspection`、`repeated-repair`、`table-permissions`。按修改影响重跑失败项和受影响路径。未运行所有常规浏览器入口。

隔离脚本在 Windows、Chrome 159.0.8154.113、i5-8250U 上使用固定 200 行，每种模式冷启 30 次、预热 100 次，另测取消与替换。首两次逐行预热 P95 为 105.04、100.49 毫秒，均超过 100 毫秒门槛，正常样本输出均正确。与前轮对照，专项页面、Worker 和 Wasm 的产物指纹与大小完全一致。第一次的预热准备与执行 P95 分别为 1.56、103.48 毫秒，第二次分别为 1.50、99.24 毫秒，主要耗时在执行阶段。分段百分位不能直接相加。其余任务全部停止后原命令完整复测通过，未调整阈值、批量大小、客体隔离或脚本执行器。以下为最后一次样本。前两次超限说明仍存在性能波动。

| 模式 | 冷启 P50 / P95，毫秒 | 预热 P50 / P95，毫秒 |
| --- | ---: | ---: |
| 内置规则 | 1.53 / 3.12 | 0.60 / 1.56 |
| 逐值 | 217.24 / 305.33 | 58.59 / 78.95 |
| 逐行 | 165.44 / 256.50 | 48.21 / 67.34 |
| 整页 | 117.00 / 215.63 | 6.92 / 15.63 |

静态检查、类型检查、前后端构建和产物验证通过。产物测试用临时 SQLite 完成 CSV 导入、计数及已授权更新。离线工具箱 7 组夹具核对通过。架构检查提示 5 个长函数，包含交付复核、对话和回合规划等，应在后续调整时控制复杂度。

## 复验入口

下列命令用于本地复核核心路径。其中覆盖对照场景的 15 个服务端文件在最终版本再次合并执行，244 项全部通过。准备提示词夹具时必须带 `--check-fixtures` 才会在实际模型调用前退出。浏览器专项与性能采样分开运行。

```powershell
pnpm lint
pnpm typecheck
pnpm build:app
pnpm check:build
node --import tsx --test --test-isolation=none tests/server/assistant-followup.test.ts tests/server/presentation-plan.test.ts tests/server/chart-ai-series.test.ts tests/server/table-format.test.ts tests/server/chart-analysis.test.ts tests/server/display-turn.test.ts tests/server/field-inspection.test.ts tests/server/assistant-explanation.test.ts tests/server/partial-delivery.test.ts tests/server/transform-ai.test.ts tests/server/workspace-stage.test.ts tests/server/workspace-memory.test.ts tests/server/assistant-memory.test.ts tests/server/assistant-edit-failures.test.ts tests/server/edit-capabilities.test.ts
node --import tsx --import ./tests/fixtures/compiled-server.mjs tests/workspace-prompt-eval.ts --check-fixtures --toolbox
node --expose-gc --import tsx tests/server/workspace-pressure.ts
pnpm test:browser assistant-followup assistant-saved-memory chart-analysis chart-settings table-format transform-ai workspace-increment assistant-diagnostics field-inspection repeated-repair table-permissions
pnpm test:browser:transforms
pnpm test:browser:sandbox
pnpm check:load
pnpm check:capacity
node --expose-gc scripts/check-workspace-load.mjs --short-soak
```
