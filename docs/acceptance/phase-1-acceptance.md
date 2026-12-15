# 第一阶段登录和只读工作台验收

## 隔离验收

安装依赖后在项目根目录运行以下命令。

```bash
pnpm build:app
pnpm test:browser community-entry community community-navigation community-tab-session create-entry source-types
```

每个浏览器用例自动启动独立临时实例，使用 SQLite 文件和本地模型替身，结束后清理。无需单独启动测试服务或创建测试账号。测试通过仅代表对应交互与服务流程可用。真实模型的验收见[模型连接说明](phase-2-ai-connection-acceptance.md#真实模型验收)。

- [入口与重试](../../tests/community-entry.browser.js)检查根路径与旧地址回到 `/community`、登录校验和服务不可用时的重试。
- [工作台](../../tests/community.browser.js)检查登录、数据源、创建、查询、保存和修改。
- [站内导航](../../tests/community-navigation.browser.js)和[跨标签会话](../../tests/community-tab-session.browser.js)检查切页、退出和再次登录后的状态。
- [创建入口](../../tests/create-entry.browser.js)和[数据源类型](../../tests/source-types.browser.js)检查创建流程与来源选择。

## 手工复验

按[自部署说明](../../README.md#正式自部署)初始化自己的验收实例，添加只读数据源并配置模型。手工生成会向选定模型发送请求，可能消耗额度。

1. 登录后检查目录和数据源。打开创建页，选择已连接的来源，描述查询需求。
2. 生成结果后核对数据源、表格、排序与分页。保存工作台，刷新后再次打开。
3. 通过助手修改已保存的工作台。确认修改成功后已自动保存，版本历史中可查看更改和预览旧版本。
4. 在另一个标签页打开同一实例。退出登录后，两边均应返回登录页。
