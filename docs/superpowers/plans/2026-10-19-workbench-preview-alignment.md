# 已认可原型的正式页面还原计划

> 按 `executing-plans` 在当前会话逐项执行；用户已授权“后续自动执行即可”，不重复请求实施确认。

**目标：** 修复正式页面偏离 `docs/previews/trade-ops-workbench.html` 的结构和信息层级。

**依据：** 已批准的 `2026-10-18-frontend-workbench-redesign-design.md` 第 3–7、10 节；本次用户指出实施页面与认可原型不一致，属于既有设计还原，无新增产品选型。

**架构与技术：** 沿用原生 HTML/CSS/JS 与现有控制器和 API。以原型的布局、间距、图标和层级为准；真实数量、单位、有效性和对账证据来自原响应，不复制原型假数据，不增加前端数量或风险计算。

**全局边界：** 仅 `public/`、对应 UI 测试和本任务文档；不改 `src/`、依赖、交易语义。保留运行环境标识、确认门槛、父子循环和只读轮询；不读取真实配置、数据库或访问交易所。修复在 `.worktrees/workbench-preview-alignment` 中进行，核验后仅同步本任务文件，不自动提交。

## Task 1：工作台结构与预检呈现

文件：`public/index.html`、`public/styles.css`、`public/hedges.css`、`public/app.js`；测试 `tests/http/frontend-workbench-ui.test.ts`。

- [x] 增加预检生命周期回归：初始空状态；有效预检显示双腿；参数变更回到空状态并撤销风险勾选，不能因只读监控恢复确认。

```ts
assert.equal(page.element('preview-empty').hidden, false);
await page.preflight();
assert.equal(page.element('preview-data').hidden, false);
await page.element('symbol').emit('input');
assert.equal(page.element('preview-data').hidden, true);
assert.equal(page.element('confirm-button').disabled, true);
```

- [x] 执行 `npm run build` 和 Node 20 的 `dist/tests/http/frontend-workbench-ui.test.js`，确认新测试因缺少空状态节点失败。
- [x] 按原型还原摘要顶部标签与快照、独立通知说明、区块标题与内容内边距、搜索优先筛选栏；预检按两腿分组，空状态与数据区由 `clearPreview` / `renderPreflight` 切换；已有任务加载保留常驻次级入口及校验。
- [x] 重跑上述测试；纯 CSS 不增加声明镜像测试。

## Task 2：监控扫描层级及共享框架

文件：`public/hedges.js`、`public/workbench.js`、`public/hedges.css`、三个主页面 HTML、`public/position-risk.css`、`public/status.css`；测试 `tests/http/hedge-monitoring-ui.test.ts`、`tests/http/frontend-workbench-ui.test.ts`。

- [x] 增加扫描层级回归：任务标题只展示交易对，完整 ID 在元信息；列表单列展示交易所；详情突出真实累计成交，订单详情仍完整可展开；非零残差不得显示完整性已验证。更新原测试中读取任务 ID 的节点到 `hedge-task-meta`。
- [x] 运行上述两组测试，确认新断言在旧实现失败。
- [x] 列表还原五列和状态标签；报警还原紧凑横条并保留证据、同页只读选择；详情还原交易对标题、元信息、最近检查、双腿事实和残差重点。完整订单证据降至展开区，不删除原字段；订单和通知详情在刷新后保持展开，新建和显式选择任务按原型滚动与聚焦。三个主页面补齐导航图标；风险指标行压紧、只放大触发指标；状态页移除重复外层面板，保留完整计数和失败证据。
- [x] 运行相关 UI 回归，核对只读选择不影响预检、草稿或风险勾选。

## Task 3：视觉对照、验证与同步

文件：适用 spec 的修正记录和 `docs/superpowers/reports/2026-10-19-workbench-preview-alignment.md`。

- [x] 用仅本机 fake gateways / 内存 SQLite 的预览服务对照原型和正式页面；1440、1024、390、320px 检查默认、新建、有效预检、循环、等待 GTC、已验证、过期及风险和运行状态，保存截图；表格允许自身滚动，页面无横向溢出。
- [x] 运行 `npm run build`、Node 20 的 `dist/tests/http/*.test.js`，记录退出码、数量与关键输出。若发现新行为问题，先补回归再修复；不扩展到后端。
- [x] 审查变更文件和调用点，检查文档、原型与真实合同一致；记录允许差异：环境标识、动态数据、真实风险口径、完整分类、精确订单证据，无虚构进度条。
- [x] 同步本任务变更到原工作区前逐个核对基线 hash；保留其他未跟踪文档，运行同步后的构建和相关测试。报告中列出实际命令、退出状态、截图及剩余差异，不自动提交。
