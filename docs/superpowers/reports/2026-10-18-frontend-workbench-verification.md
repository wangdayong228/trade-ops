# 前端工作台改版验证报告

日期：2026-10-18。依据用户认可的 HTML 示例、正式设计第 1–8、10 节及“后续自动执行即可”授权实施。

2026-10-19 补充：本报告保留上一轮测试与交付的历史证据。用户随后指出正式页面与认可原型不一致；核对确认结构和视觉层级仍有偏差，因此本报告不作为原型已完整还原的证明。后续修正与新验证见 [原型还原验证报告](2026-10-19-workbench-preview-alignment.md)。

## 结果与交付

- 首页整合开仓和只读监控；新建区默认收起，草稿与监控选择独立。旧监控链接保留任务 ID 并跳到工作台。
- 持仓风险改为紧凑可展开列表，已加载活动报警对象优先，仅触发报警的指标着色；覆盖、共享保证金池、通知和完整证据保留。
- 三页采用统一导航与样式，保留真实单位、精度文本、授权和错误证据；运行状态的陈旧内容保持正文对比度。
- 工作在 `feat/frontend-workbench` 隔离分支完成；本地同步状态及原工作区验证结果见第 6 节。不提交、不推送。

## 1. 变更范围与安全边界

代码范围为 `public/`、对应 HTTP/UI 测试、入口操作文档及本任务设计／计划／报告。没有修改 `src/`、依赖、配置、数据库 schema、API 或交易规则。

所有执行使用 fake gateways、内存 SQLite 和 fixture 中的临时环境值；没有读取真实 `.env`、credentials 或业务 SQLite，也没有调用真实交易所 API（包括公开行情）、订单或账户设置接口。浏览器只访问 loopback 临时预览服务。

预览脚本 `/tmp/trade-ops-frontend-preview.mjs` 静态提供白名单前端文件，API 响应来自隔离测试 fixture。该脚本会在 fake gateway／内存仓储上执行测试准备和 Fastify inject，不运行真实业务启动入口；运行状态使用显式测试环境组合，不加载仓库配置。界面与截图中的数字、任务 ID、时间和错误均为合成数据。

## 2. 构建和自动测试

开发目录：`.worktrees/frontend-workbench`。

| 命令 | 退出状态 | 关键输出 |
| --- | --- | --- |
| `npm run build` | 0 | `tsc -p tsconfig.json` |
| `/Users/dayong/.nvm/versions/node/v20.19.4/bin/node --test dist/tests/*.test.js dist/tests/*/*.test.js` | 0 | tests 2467，pass 2467，fail 0，skipped 0 |
| `/Users/dayong/.nvm/versions/node/v20.19.4/bin/node --test dist/tests/http/frontend-workbench-ui.test.js dist/tests/http/position-risk-ui.test.js` | 0 | tests 17，pass 17，fail 0 |
| Node 20 `--check`：`app.js`、`hedges.js`、`hedge-loops.js`、`position-risk.js`、`workbench.js`、`hedges-redirect.js` | 0 | 无语法错误 |
| `git diff --check` | 0 | 无输出 |

全量日志：`/tmp/trade-ops-frontend-full-final.log`。Node 20.19.4 与已有 better-sqlite3 原生模块匹配；没有用默认 Node 26 运行 SQLite 测试。

新增行为先见预期失败，再实现。证据日志包括 `/tmp/trade-ops-frontend-red.log`、`/tmp/trade-ops-risk-red.log`、`/tmp/trade-ops-lifecycle-red.log`。收尾发现风险行重建会收起证据，补测后先得到 `false !== true`（9 通过、1 失败），修复后 10 项风险 UI 测试全部通过；对应日志 `/tmp/trade-ops-risk-expanded-red.log`。

新增或扩展的测试覆盖实际首页全部脚本共存、DOM ID 唯一、草稿保持、确认受理／结果未知只读定位、双击只写一次、父子循环隔离、分页去重和排序、多账户报警关联、风险来源单位、超时与失败保留快照、页面返回后恢复单一轮询，以及刷新保留展开的风险证据。

## 3. 浏览器验证

复用 ego-browser TaskSpace 6 / p1。最终临时预览地址为 `http://127.0.0.1:52646/`；仅提供合成数据，不是业务服务。没有创建新浏览器或绕过用户控制边界。

| 范围 | 结果 |
| --- | --- |
| 三页 × 1440 / 1024 / 390 / 320px | 页面 `scrollWidth <= clientWidth`；任务表只在命名且可聚焦的容器内滚动 |
| 1440px 工作台 | 监控默认主体，展开新建后参数／预检双栏，两腿对照保留 |
| 单次与循环参数开合 | 基础数量、循环总量与每轮数量在收起后保留；未勾选时确认禁用且显示中性色 |
| 循环预检与已有循环加载 | 合成循环完成预检并加载；父 ID、总量／轮数和持续授权可见；加载不勾选风险、不自动确认；320px 无溢出 |
| 旧链接与空筛选 | 旧链接只带原 ID 到 `/?id=…#task-detail`；无结果有明确提示 |
| 等待 GTC 与已验证终态 | 等待显示现货 1、合约 0.7、残差 0.3；独立已验证 fixture 显示已对冲／完整性已验证、残差 0 |
| 风险报警／证据 | 强平报警置顶，ADL 未触发时保持中性；展开行和报警 JSON 后刷新保持展开，显示数据仍更新 |
| fake API 503 | 工作台和风险保留快照并显示陈旧；工作台完成阶段撤去健康色；运行状态保留失败全文且容器 opacity 为 1 |
| 资源范围 | 三页已加载资源均来自 loopback，无外部资源请求；沿用本地 CSP |

截图已实际打开检查：

- `/tmp/trade-ops-preview/workbench-default-final.png`
- `/tmp/trade-ops-preview/workbench-desktop-final.png`
- `/tmp/trade-ops-preview/workbench-320-final.png`
- `/tmp/trade-ops-preview/workbench-loop-final.png`
- `/tmp/trade-ops-preview/workbench-verified-final.png`
- `/tmp/trade-ops-preview/risk-1440-final.png`
- `/tmp/trade-ops-preview/risk-390-final.png`
- `/tmp/trade-ops-preview/risk-mobile-stale-final.png`
- `/tmp/trade-ops-preview/status-1440-final.png`
- `/tmp/trade-ops-preview/status-mobile-stale-final.png`

风险最终样式的桌面行高约 108px，390px 两条示例行约 140 / 117px；320px 约 156px。窄屏将次指标放到紧凑次行，精确样本时间和次指标阈值仍可展开查看。

## 4. 受影响行为路径审查

按 `docs/standards/code-rules.md` 与 affected-path-review，审查输入、校验、转换、读写出口及未修改的调用链。最终未发现阻塞问题。

| 行为与符号 | 核对结果与证据 |
| --- | --- |
| `public/workbench.js:showComposer` → `index.html` | 显隐只改变 hidden 和 aria-expanded；不重置表单、不发送 API 写请求；原容器 ID 唯一 |
| `public/app.js:updateConfirmButton`、预检／加载／确认监听器 → `src/http/server.ts` 预检／确认路由、`ConfirmationService.confirm` | 原输入快照、revision、风险勾选、状态及 pending 门槛保留；只传明确 ID 给监控。确认失败不重新确认，accepted 只表示受理；后端 schema 与确认复检未修改 |
| `public/hedges.js:select` → `refresh` → 监控只读路由 | 仅 GET；任务 ID 编码；草稿与预检目标不在监控作用域内；完成后 5 秒刷新、10 秒整体超时，旧请求按 generation 丢弃。pagehide 暂停、pageshow 恢复，不增加第二套单次轮询 |
| `public/hedge-loops.js:renderSnapshot/confirm/refresh` → 原循环校验和路由 | 最新子任务来自校验后的 snapshot；普通父刷新不切换监控选择；确认后或明确点击子任务按钮才定位。父 ID、子 ID 和授权分开，单次控制器不能确认循环子任务 |
| `SqlitePositionRiskRepository.readOverview/readAlerts` → `public/position-risk.js:metricValue/metricThreshold/subjectRow/drawSubjects` | 来源原始值、单位和观察时间保留；报警按 subjectKey + accountAlias + exchangeId 关联；阈值取报警冻结 evidence 或当前服务端 policy；只排序已加载对象，不把本页无报警解释为安全 |
| `risk-observation.ts`、`risk-evaluator.ts:compareMetric` → 风险摘要 | LIQUIDATION rawValue 为强平价；多头 q 为 liq/mark，空头为 mark/liq，前端仅展示分子／分母，不计算风险数值。OKX 保证金率比较方向为 ≤，其余为 ≥；ADL rank / level 不混用 |
| 风险 `refresh/drawSubjects` | 失败和晚到响应保留最后快照，分页 Map 去重；稳定 key 保留仍存在对象及报警证据展开状态，新值仍正常更新 |
| `status.html/status.css` → 未修改的 `status.js` | 保留全范围／增量全部类别计数和来源时间；服务就绪与交易可用性分开；陈旧撤健康色，正文不降透明度 |
| `hedges-redirect.js`、README、操作员说明 | 旧入口只解析并编码 ID；新文档入口和按钮名称与实际页面一致；无新配置和依赖 |

## 5. 原型与正式实现的口径

独立原型 `docs/previews/trade-ops-workbench.html` 保持已认可版本，只用于示意。正式风险页不沿用虚构的 96.77% / 95% 计算及阈值，而是展示真实分子／分母和服务端策略；Bitget ADL 用 rank、OKX 用 level。保证金池独立列出，不重复解释成单仓资金。已同步设计第 10 节，后续实现以正式合同为准。

## 6. 原工作区同步与验证

原工作区为 `/Users/dayong/myspace/myproject/trade-ops`，分支 `main`，基线 `cc6b788f1683a86d8191cc43923634061593e265`。同步前逐个确认 18 个已跟踪目标文件与该基线一致，没有并发覆盖；精确复制 26 个本任务文件，逐个进行字节比较。没有复制 dist、依赖、环境文件、数据库或其他 worktree。

| 原工作区命令／检查 | 退出状态 | 关键输出 |
| --- | --- | --- |
| `npm run build` | 0 | `tsc -p tsconfig.json` |
| `/Users/dayong/.nvm/versions/node/v20.19.4/bin/node --test dist/tests/http/*.test.js` | 0 | tests 500，pass 500，fail 0，skipped 0 |
| `git diff --check` | 0 | 无输出 |
| 26 个交付文件逐字节比对 | 0 | 与开发 worktree 一致 |

原工作区测试日志：`/tmp/trade-ops-frontend-main-http.log`。精确文件与最终 hash 清单：`/tmp/trade-ops-frontend-sync-manifest.json`。隔离工作区和分支保留，全部修改以未提交的本地文件交付；未合并、提交或推送。

## 7. 一致性与计划复核

Consistency Checklist：

- ✅ 会话一致：按已认可示例实施；监控与开仓合页、紧凑风险列表、自动执行授权均落实；没有重新引入已放弃的双页面导航。
- ✅ 文档内部一致：设计第 9 节仅描述独立原型，第 10 节绑定正式实施与真实口径；plan 的文件职责、验证边界与执行结果一致。
- ✅ 跨文件一致：真实页面 ID、脚本闭包、只读 select 调用点、旧 URL 与集成测试一致；循环位于任务列表后、详情前；全部计划工作已完成。
- ✅ 配置一致：没有新增配置、环境变量或依赖；没有读取真实环境文件。
- ✅ 文档与代码一致：README 和操作员说明使用三个入口及实际按钮名称；报告明确原型百分比与正式 ratio 口径的区别。
- ✅ 验证一致：全量 2467 项与原工作区 HTTP 500 项均通过；浏览器结果来自 fake fixture，未表述为真实交易验收。

结论：一致性检查通过。post-verification-check 逐项核对本计划共 17 个复选框，新增勾选 17，剩余 0；每项依据见本报告测试、浏览器和路径审查证据。

## 8. 验证边界

本次证明本地代码、自动测试和合成数据下的浏览器布局／交互；没有连接真实交易所验收或部署。浏览器截图保存在临时目录，可能随系统清理消失；独立 HTML 示例与验证报告保留在仓库。浏览器提示 Ego Lite 有可选更新，本次没有升级。
