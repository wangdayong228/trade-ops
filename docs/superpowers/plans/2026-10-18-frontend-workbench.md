# Trade Ops 前端工作台改版实施计划

> **执行方式：** 用户已授权后续自动执行。主代理在当前会话按 executing-plans 逐项执行；遵循项目对子代理模型核验的要求，本任务不创建无法核验模型的子代理。步骤使用复选框记录，完成后自动继续验证与本地交付，不重复询问执行方式。

**目标：** 按已认可 HTML 示例完成三页正式界面、开仓与监控同页整合、紧凑风险列表，并保留既有交易合同。

**架构：** 共享 CSS 与一致侧栏负责视觉；现有三个控制器保持各自闭包，监控仅提供只读 `select(id)`。原开仓 DOM ID 保留在预检与加载证据区域，持续执行详情由监控显示；独立小脚本只负责新建区显隐。风险行使用来源字段与服务端报警，不计算风险数值。

**技术栈：** 原生 HTML5/CSS/JavaScript，现有 Node >=20 / TypeScript ^7.0.2 / node:test；本机 Node 20.19.4；无新依赖。

## 全局约束

- 绑定 `specs/2026-10-18-frontend-workbench-redesign-design.md` 第 1–8、10 节及用户自动执行授权，第 9 节为原型范围。
- 不修改 `src/`、数据库 schema、依赖、配置、交易规则或 API，不读取 `.env`、credentials 或业务数据库，不访问任何交易所端点。
- 色彩、字体、208px 导航与 1100/720px 响应式边界沿用设计；320px 页面不横向溢出，宽任务表仅容器滚动。
- 确认仍需显式加载／预检、风险勾选、状态门槛；循环父子 ID 分开，结果未知只核对原任务。
- 监控完成后间隔 5 秒，超时 10 秒，隐藏暂停；没有第二套独立单次任务轮询。
- 所有动态内容用安全 DOM；证据完整，未知与过期不显示为健康。
- `.worktrees/frontend-workbench` 开发，最终同步修改到原工作区，不提交或推送。
- 每项先补行为测试并看到预期失败，再实现。纯视觉不添加 CSS 镜像测试。验证只用 fake gateways、内存／临时 SQLite 与隔离环境。

## 文件职责

- `public/styles.css`：共享 token、导航、表单、面板、可访问性与窄屏布局。
- `public/index.html`、`public/hedges.css`：监控主体、新建参数／预检、加载区、父循环和主执行详情。
- `public/app.js`、`public/hedges.js`、`public/hedge-loops.js`：保持校验与授权，仅增加必要的作用域隔离和只读定位。
- `public/workbench.js`：独立的新建区显隐与加载后可见性，无 API 写入。
- `public/hedges.html`、`public/hedges-redirect.js`：旧链接只保留任务 ID 并跳到同页监控。
- `public/position-risk.html`、`.css`、`.js`：紧凑对象行、报警优先与辅助覆盖信息。
- `public/status.html`、`.css`：统一框架及服务／同步器的分层，不改变 `status.js` 业务读取。
- `tests/http/frontend-workbench-ui.test.ts`：实际脚本共存、只读定位与草稿／确认隔离。
- `tests/http/position-risk-ui.test.ts`：风险来源单位、分页范围、陈旧与排序。
- 既有开仓／循环／监控测试：保持单控制器测试职责，并在新集成测试中验证完整页面。
- `README.md`、`docs/usage/operator-guide.md`：同步三个主入口、新建区、预检证据和按钮名称，不修改交易操作语义。

## Task 1：同页工作台与确认边界

**消费：** 现有任务、预检和监控 API；真实 renderer 与 in-memory monitoring fixture。
**产出：** `window.tradeOpsMonitoring.select(id)` 只读选择；`window.tradeOpsWorkbench.showComposer()` 仅展示表单。

- [x] 新增完整页面脚本测试：DOM ID 唯一、脚本同域加载无全局重名；默认监控可见、新建区收起、点击展开／收起保留输入；列表点击不能勾选或改变预检目标；确认受理／丢失响应均定位原 ID，重复点击不会再写；旧入口保留合法 ID。

```ts
assert.equal(page.element('composer').hidden, true);
await page.element('new-hedge').emit('click');
assert.equal(page.element('composer').hidden, false);
assert.equal(page.element('risk-ack').checked, false);
assert.equal(page.calls.filter(c => c.init?.method === 'POST').length, 0);
```

- [x] 运行新增测试，记录缺少组合页和定位行为的失败；基线已有 89 项通过。
- [x] 将开仓与监控控制器包在各自闭包，保留 `createHedgeLoopController` 工厂。只读入口绑定现有 `select`，URL 改为 `/?id=...#task-detail`；增加空列表提示与当前选择标记。

```js
window.tradeOpsMonitoring = { select };
// 单次确认成功或结果不确定时均使用原 ID，不发送第二次确认。
window.tradeOpsMonitoring?.select(confirmedStrategyId);
```

- [x] 合成首页：全局摘要／报警常驻，新建区与预检双列，加载常驻；保留旧输出 ID 到“预检与加载证据”，移除重复的主要执行状态标题。父循环有明确父 ID 和最新子任务的只读入口，不能由每次轮询强制改变选择。
- [x] 实现 `workbench.js` 显隐，以及仅导航的旧入口脚本；全部动态 URL 编码，不引入内联脚本或修改 CSP。
- [x] 跑新增测试及既有 `server`、`hedge-loop-ui`、`hedge-monitoring-ui`，记录命令、退出码与关键输出。

## Task 2：紧凑风险列表与覆盖

**消费：** `RiskOverview` 的 policy、accounts、subjects，及分页报警。
**产出：** 仓位行和保证金池行，指标与报警证据的可展开内容。

- [x] 扩展风险测试：活动报警优先、多个账户同交易对不串联、异常值保持原单位；强平 rawValue 不变成百分比；分页追加保留去重和已有报警优先；未知／陈旧保留最后证据。

```ts
assert.match(page.text('risk-positions'), /强平接近度.*mark\/liq|强平接近度.*标记价/s);
assert.doesNotMatch(page.text('risk-positions'), /62000%/);
assert.match(page.text('risk-pools'), /ratio/);
```

- [x] 运行风险测试，确认失败来自当前 renderer 的密度／排序和单位展示缺失。
- [x] 使用原 `subjects` 渲染入口保留分页去重，以 subjectKey 关联服务端报警；只在已加载对象内稳定排序。summary 显示身份、活动报警及关键指标；详情保留每项来源、有效性、时间、原因和报警 JSON。刷新保留仍存在对象和报警证据的展开状态。
- [x] 将仓位与活动报警放在前面，保证金池与覆盖放下方；覆盖缺口与过期始终可见，通知细节可折叠。所有原容器及分页按钮保留。
- [x] 运行风险 UI 与 HTTP 测试，确认失败快照保留、晚到请求和分页语义不退化。

## Task 3：共享视觉、运行状态与交付验证

**消费：** 已认可原型的 token 与布局，已组合的真实 DOM。
**产出：** 三页统一外观、隔离视觉证据、已验证的本地变更。

- [x] 用共享样式实现深蓝侧栏、紧凑页头、白色单层面板；工作台突出双腿，风险突出活动报警。恢复内容实际语义，未知数字使用 `—`。
- [x] 统一风险与运行状态三项导航，运行状态移除整体降透明度，过期仅用边界／文字并撤去健康色。保留所有同步计数与失败证据。
- [x] 编译与运行相关测试，再运行全部本地测试；强制 Node 20 路径，避免 ABI 差异。命令：

```sh
npm run build
/Users/dayong/.nvm/versions/node/v20.19.4/bin/node --test dist/tests/http/*.test.js
/Users/dayong/.nvm/versions/node/v20.19.4/bin/node --test dist/tests/*.test.js dist/tests/*/*.test.js
```

- [x] 用只监听 loopback 的临时静态预览服务与 fake API 响应检查桌面和窄屏；不运行真实业务启动入口、不读取真实配置或业务数据库；测试 fixture 仅用 fake gateways 与内存 SQLite。覆盖 1440、1024、390、320px、展开与收起、报警和陈旧；记录截图。浏览器继续复用原任务空间，若用户控制边界阻止则如实记录未完成项目，不绕过。
- [x] 完成受影响行为路径审查、验证后的一致性与计划复核；文档、示例与正式实现有差异时同步第 10 节，不扩大业务范围。
- [x] 检查原工作区无并发冲突后，用精确文件同步将修改带回；原工作区再运行构建与相关测试。生成 `docs/superpowers/reports/2026-10-18-frontend-workbench-verification.md`，给出命令、退出码、关键输出、截图路径和已知限制。
