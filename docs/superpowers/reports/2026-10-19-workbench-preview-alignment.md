# 已认可原型的正式页面还原验证

日期：2026-10-19。依据已认可原型 `docs/previews/trade-ops-workbench.html`、设计第 11 节和对应修正计划。上一轮交付保留了旧页面的较多结构，本轮修正这些实施偏差。

## 修正结果

- 摘要标签与快照并排；通知从摘要面板移出，首行简短，完整投递计数和证据仍可展开。
- 新建区按原型恢复说明、关闭图标、双栏参数和预检空状态。有效预检按现货／合约两腿展示价格与余额；变更参数撤销预检和风险勾选。加载 ID 的入口、约束和按钮保留。
- 任务列表改为搜索优先的五列：任务／交易对、交易所、状态、成交／未匹配、对账。交易对是主标题，完整任务 ID 保留在元信息、可访问名称和提示中。
- 执行详情突出两腿累计实际成交和未匹配量；角色、进度、均价和订单 ID 可直接核对，原完整订单字段保留在展开区。新增订单证据和通知详情不会在只读刷新后自动收起。
- 三页补齐导航图标；状态页移除重复外层面板，风险列表仅放大实际触发指标。新建和显式选择任务按原型滚动定位并设置键盘焦点，定时刷新不移动焦点。

## 与原型保留的必要差异

原型使用虚构任务、固定五档 ADL 和百分比进度条；正式页保留真实原始数量、来源专属单位与服务端结论，不新增前端金额、数量或风险计算。现有环境标识、独立父循环进度、ID 加载、完整状态分类、订单及通知证据均保留；没有新增固定循环次数模式。正式页不会展示原型虚构的风险计数徽标。

## 验证命令与证据

隔离目录：`.worktrees/workbench-preview-alignment`，基线 `272d0ce`；Node 20.19.4 与已有 SQLite 原生模块匹配。

| 命令／阶段 | 退出状态 | 关键输出 |
| --- | --- | --- |
| 基线 `npm run build` + Node 20 的五组相关 UI 测试 | 0 | tests 103，pass 103，fail 0 |
| 首轮回归 `frontend-workbench-ui` + `hedge-monitoring-ui` | 1 | 缺少 `preview-empty`；任务主标题仍包含 UUID，2 项预期失败 |
| 订单证据展开回归 | 1 | 刷新后 `false !== true`，复现展开区被重建收起 |
| 通知详情展开回归 | 1 | 刷新后 `false !== true` |
| 新建／任务焦点回归 | 1 | 预期焦点次数 1，实际 0 |
| `npm run build` | 0 | `tsc -p tsconfig.json` |
| `/Users/dayong/.nvm/versions/node/v20.19.4/bin/node --test dist/tests/http/*.test.js` | 0 | tests 509，pass 509，fail 0，skipped 0 |
| `git diff --check` | 0 | 无输出 |

日志：`/tmp/trade-ops-alignment-baseline.log`、`/tmp/trade-ops-alignment-red.log`、`/tmp/trade-ops-alignment-evidence-red.log`、`/tmp/trade-ops-alignment-notification-red.log`、`/tmp/trade-ops-alignment-focus-red.log`、`/tmp/trade-ops-alignment-reviewed-build.log`、`/tmp/trade-ops-alignment-reviewed-http.log`。测试只用 fake gateways 与内存 SQLite；没有访问真实配置、凭据、数据库或交易所。

## 浏览器对照

ego-browser 新修正任务空间 7 / p1；前一已完成任务空间 6 归用户控制，本轮没有接管它。服务 `/tmp/trade-ops-alignment-preview.mjs` 仅监听 `127.0.0.1:52603`，白名单静态文件与 fake fixture API，不运行真实业务入口。页面中的环境、账户别名、数量、时间及错误均为合成数据。

| 检查 | 实测结果 |
| --- | --- |
| 原型与正式页 1440px 同宽截图 | 导航、摘要、区块、表单、任务表与两腿层级逐项对照 |
| 三页 1440 / 1024 / 390 / 320px | 页面无横向溢出；工作台表格在窄屏独立滚动 |
| 新建／单次预检／循环预检 | 先空状态、再两腿快照；确认仍需勾选；循环授权全文和父进度可见 |
| 等待 GTC | 实际现货 1 BTC、合约 0.7 BTC、未匹配 0.3 BTC；没有完整性已验证声明 |
| 已验证 | 服务器证明已对冲，残差 0 BTC；fake 503 后保留历史数据，健康色撤为中性 |
| 活动报警／风险／状态失败 | 显示真实 fixture 报警及证据；三页 fake 503 保留失败全文与历史快照 |
| 焦点和展开证据 | 新建后焦点 `task-type`；选择后焦点 `task-detail`；订单展开后手动刷新仍为 open |

截图目录 `/tmp/trade-ops-alignment/`。主要文件：`prototype-1440.png`、`workbench-final-1440.png`、`workbench-final-1024.png`、`workbench-final-390.png`、`workbench-final-320.png`、`composer-empty-1440.png`、`preflight-1440.png`、`loop-1440.png`、`loop-320-viewport.png`、`verified-1440.png`、`workbench-stale-320.png`、`risk-1440.png`、`risk-final-320.png`、`risk-stale-320.png`、`status-1440.png`、`status-stale-320.png`。已实际打开原型、桌面工作台、空态／预检、风险桌面／320px、状态桌面和循环 320px 截图检查。

## 受影响路径审查

按 `affected-path-review` 检查受影响的展示与操作路径；因项目要求子代理必须显式指定并核验与主代理相同的实际模型，本轮由主代理完成审查，未宣称独立子代理审查。

| 路径 | 文件与符号 | 核对结果 |
| --- | --- | --- |
| 预检与失效 | `public/app.js: validatedPreflightResponse → renderPreflight`；输入监听 → `invalidatePreflight → resetActionablePreview → clearPreview` | 只有校验通过的响应展示数据；修改草稿隐藏旧快照并清除授权；既有确认门槛未改变 |
| 循环父子 | `public/hedge-loops.js: configureFields / renderSnapshot` → `app.js: renderPreflight / renderStatus` | 仍展示首轮预检和独立父进度；循环按总量／每轮上限执行；未改控制器、请求或计算 |
| 只读定位 | `public/workbench.js` 新建点击；`public/hedges.js: select → refresh` | 焦点只在显式操作移动；监控 GET、取消、代次和轮询逻辑保留；不改表单目标和风险勾选 |
| 数据与证据 | `hedges.js: validateList / validateDetail → renderTasks / renderDetail / orderCard` | 原数量字符串直接展示，无浮点计算；原完整订单证据未删；完整性已验证结论仅来自服务端 `integrityVerified`；任务 ID 完整可访问 |
| 报警与通知 | `hedges.js: renderAlerts / renderSummary` | 严重性、伴随症状、原任务 ID、分页、完整投递计数和异常证据保留；动作仅选择原任务 |
| 三页框架 | 三页 HTML、`styles.css`、三个页面 CSS | 原脚本依赖顺序与环境脚本保留；无外部资源或新增依赖；风险／状态数据脚本未改 |

未发现阻止交付的未解决问题。原型中的示意值与正式业务合同的必要差异已逐项说明，不能用这些差异解释其余布局偏离。

## 同步与一致性

逐个比对主工作区文件与隔离分支基线内容后同步 17 个本任务文件；未覆盖其他两个未跟踪的同交易所对冲设计文档。同步清单与 SHA-256 记录在 `/tmp/trade-ops-alignment-sync.json`。

主工作区再次执行 `npm run build`（退出 0）、Node 20 的 `--test dist/tests/http/*.test.js`（退出 0，tests 509 / pass 509 / fail 0 / skipped 0）和 `git diff --check`（退出 0）。日志为 `/tmp/trade-ops-alignment-main-build.log`、`/tmp/trade-ops-alignment-main-http.log`。保留当前未提交变更及隔离分支，不提交、不推送。

一致性检查清单：

- ✅ 会话决策：遵循已认可原型和自动执行授权；没有恢复已拒绝的卡片风险设计，没有扩展固定次数模式或交易语义。
- ✅ 文档内部：原 spec 第 10 节是历史实施位置，第 11 节明确本次修正；旧验证报告补记后续发现的视觉偏差，不以旧测试冒充原型还原证据。
- ✅ 实现与计划：预检空状态、五列表格、双腿事实、完整证据、焦点、三页框架均有对应代码和验证；任务 ID、残差、成交匹配率的 DOM 迁移同步了调用点与测试。
- ✅ 配置：没有新增配置、环境变量、依赖或接口；既有运行环境脚本与标识保留，无需改配置模板或其他环境。
- ✅ 文档与行为：修正记录、必要差异、实际命令和截图与代码一致；API 与后端合同未变，原使用文档继续适用。

结论：检查通过。原型示意数据、额外环境标识及完整业务证据的差异已明确记录；没有未完成的实现项。
