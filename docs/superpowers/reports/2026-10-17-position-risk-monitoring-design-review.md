# 持仓风险监控第一期设计核对

> 历史阶段报告：以下“尚未实施/待批准”描述当时状态。后续用户已批准执行；当前实现与验收以[实施审查报告](2026-10-17-position-risk-monitoring-implementation-review.md)为准。

日期：2026-10-17。对象：[第一期设计草案](../specs/2026-10-17-position-risk-monitoring-design.md)。这是文档自检与一致性核对，不是代码实现审查或生产验证。最新状态：用户已要求继续编写实施计划，共享通知已同步为明确确认的C与当前状态汇总；原B推荐不再适用。

后续确认同步：用户已确认交易所请求统一走 CCXT，风险字段可使用 CCXT 封装的专用原始方法，不另加官方 SDK 或手写交易所 HTTP 客户端。已同步第一期 spec、相邻 trace 和可行性报告；最新用户确认另将 Bitget 全仓保证金率数值报警后置，第一期用标记价／预估强平价接近度报警，ADL 及其他已明确的保证金指标保留；G1 语义未核实，但不再阻塞本期。

## 1. 结论及证据缺口

第一期范围与用户选择一致，已形成可评审草案；用户在设计说明与CCXT选型后要求继续，已按设计默认值形成计划，具体执行尚待批准。交付复核采用关联对冲任务已确认的通知策略，已据其最新第9节与相邻trace同步为C：渐增到每30分钟长期重试，并按当前状态汇总积压，未知投递可能重复；未沿用已失效的B或长期暂停建议。

后续启用 Bitget 全仓保证金数值分类仍以 G1 为条件；本期已按用户决定暂缓此项：官方账户页未给出 `crossedRiskRate` 的单位及与强平边界的明确映射。已核对账户页、经典强平说明并补充公开站内检索，未取得足以消除该缺口的定义。不能因其名称含 riskRate 就断言阈值为 0.8/0.95。

自检修正：

- 在设计第 4.3、6 节明确局部十进制精度及请求取消/在途占位，避免仅 Promise.race 超时产生重叠请求，避免全局 40 位精度舍入边界。
- 在第 4、5 节区分 Bitget 无强平价、OKX 空值、零持仓、数据缺失和风险恢复；对空账户不制造虚构仓位风险。
- 在第 7、8 节明确共享单发送器、本地唯一键与上游幂等的区别、已确认的C与当前摘要/重复风险、持久退避及存储故障零外部调用；已知成功响应只补记结果，真实未结束调用不重叠。
- 同步可行性报告及两个决策记录，分期从建议改为已确认；移除报告旧的模糊网络重试建议及已失效的 UNKNOWN 长期暂停推荐。关联任务的新增决策仅以其 trace 为依据引用，未将关联设计的旧B提案记为用户决策。

## 2. 源码与外部合同核对

| 定位 | 核对结论 |
| --- | --- |
| `src/strategy/order-monitor.ts::OrderMonitor.recoverOnce` | 是对冲恢复执行链；新风险采集必须独立、只读 |
| `src/main.ts::composeService`、`src/storage/sqlite-process-owner.ts::claimSqliteProcessOwnership` | 已有组合入口、单连接及进程独占；本期不引入第二数据库进程 |
| `src/exchanges/profiles/okx-profile.ts::OkxProfile.fetchAccountSettings` | 是执行预检读账户，不是完整持仓风险实现 |
| `node_modules/ccxt/js/src/okx.js::parsePosition` | 统一 marginRatio 使用 mmr/collateral；新规则必须读取 raw mgnRatio |
| `node_modules/ccxt/js/src/bitget.js::describe` | 声明经典 v2 ADL 方法；不等于项目已实现 ADL 监控 |
| `src/domain/decimal.ts::decimal` | 全局精度 40，风险比较须使用足够局部精度，不改变交易全局配置 |
| `docs/standards/code-rules.md` 第 2、4、5、6 条 | 错误证据、完全对账、持久投递、请求幂等边界均已体现 |

外部证据使用本会话已取得的 Bitget 经典持仓／账户／强平说明和 OKX 官方文档正文；补充检索仅访问公开文档搜索。Bitget rank 的方向有定义，完整值域未明确，因此设计只支持 [0,1] 输入子域，范围外报口径不支持，不将其声称为官方完整值域。OKX ADL 按官方 0—5，账户根与币种层 mgnRatio 分开。

## 3. 设计阶段验证记录

此表保留最初五份设计文档的验证记录；此后新增计划、共享合同对齐的最新检查，以[计划核对报告](2026-10-17-position-risk-monitoring-plan-review.md)为准。未运行应用测试、启动服务、迁移数据库、访问交易所或发送消息。

| 命令 | 退出状态 | 关键输出 |
| --- | --- | --- |
| `python3 /Users/dayong/.agents/skills/superpowers-decision-trace/scripts/decision_trace.py read docs/superpowers/specs/2026-10-17-position-risk-monitoring-design.md` | 0 | 监控对象、Bitget 经典账户、分期与首期范围、交易所接入方式及设计推进阶段五项；CCXT 方式与继续编写计划均有用户明确回复，G1 未被视为已解决 |
| `git diff --check -- docs/superpowers/reports/2026-10-17-financial-monitoring-okx-feasibility.md docs/superpowers/specs/2026-10-17-position-risk-monitoring-design.md` | 0 | 无输出；本任务文件均尚未跟踪，该命令不单独作为新文件验证依据 |
| 下方 `python3` 文档检查 | 0 | `checked=5 local_links=8 errors=0`；同时检查空白、围栏、占位符及设计少于 500 行 |
| `rg -n 'claimSqliteProcessOwnership\|const marginRatio =\|v2/mix/position/adlRank' src/storage/sqlite-process-owner.ts node_modules/ccxt/js/src/okx.js node_modules/ccxt/js/src/bitget.js` | 0 | `sqlite-process-owner.ts:101`、`okx.js:6379`、`bitget.js:476`，核对独占入口、派生比例和经典路径 |

可复现文档检查（只读取列出的 Markdown，不读取配置或数据库）：

```bash
python3 - <<'PY'
from pathlib import Path
import re
files = [
    'docs/superpowers/specs/2026-10-17-position-risk-monitoring-design.md',
    'docs/superpowers/specs/2026-10-17-position-risk-monitoring-design-decision-trace.md',
    'docs/superpowers/reports/2026-10-17-position-risk-monitoring-design-review.md',
    'docs/superpowers/reports/2026-10-17-financial-monitoring-okx-feasibility.md',
    'docs/superpowers/reports/2026-10-17-financial-monitoring-okx-feasibility-decision-trace.md',
]
errors = []
links = 0
for name in files:
    p = Path(name)
    text = p.read_text()
    assert text.endswith('\n'), name
    assert len(re.findall(r'^```', text, re.M)) % 2 == 0, name
    for i, line in enumerate(text.splitlines(), 1):
        if line.rstrip() != line:
            errors.append(f'{name}:{i}: trailing whitespace')
    for target in re.findall(r'\]\(([^)]+)\)', text):
        if target.startswith(('http://', 'https://', '#')):
            continue
        links += 1
        if not (p.parent / target.split('#')[0]).resolve().exists():
            errors.append(f'{name}: missing link {target}')
    if '-review.md' not in name and re.search(r'\b(?:TODO|TBD|FIXME)\b', text):
        errors.append(f'{name}: placeholder')
    if '/specs/' in name and not name.endswith('-decision-trace.md'):
        assert len(text.splitlines()) < 500, name
print(f'checked={len(files)} local_links={links} errors={len(errors)}')
for error in errors:
    print(error)
raise SystemExit(bool(errors))
PY
```

## 4. 一致性清单

- ✅ 会话：监控对象、经典账户、分期及页面＋钉钉、CCXT 接入及设计推进及 Bitget 全仓策略调整与六项决策逐条一致；未恢复已排除的普通订单监控／UTA 方案；未越过真实配置、API 或数据库安全边界。
- ✅ 纵向：设计的三类风险、单位、比较方向、迟滞、过期及 C与当前摘要的未知投递重试在数据合同、阈值表及验收矩阵一致；尚未具备的能力均标拟新增或提案。
- ✅ 横向：可行性报告与第一期草案一致；对冲展示职责独立，共享投递采用其最新第9节已确认的C与当前摘要，不把旧B的24小时截止、暂停/总4次条款当现行依据。关联对冲设计现已获批准，本期沿用其 hedge_alerts/hedge_notification_outbox/hedge_monitoring_events 及严格 schema 迁移入口，扩展 POSITION_RISK 来源；沿用同一 DingtalkClient/NotificationDispatcher，取消前稿另命名共享表和独立 schema 元数据的提案。实施Plan已形成，代码、PR及运行行为尚未实现或验收。
- ✅ 配置：本次只提出开关、非敏感阈值文件及既有钉钉变量，未更改运行配置或模板；实施验收要求同步占位模板，真实环境不读取。10/5/15 秒时序、30/120 秒过期、两轮恢复、30 分钟提醒在各节一致。
- ✅ 文档：现有事实定位到源文件和符号；新路由、表、阈值与服务均明确是设计；不把草案当现有能力，不声称离线证据证明生产可达。
- ✅ 范围调整：G1 从第一期完成门槛移至后续事项；Bitget 全仓价格报警不冒充账户级保证金率，暂缓项不生成持续故障报警。
- ❌ 实施状态：执行计划尚待批准，功能尚未实现；不能把设计和文档核对称作运行验收通过。

判定：设计与计划已同步用户最新范围；G1 已移至后续，调整后第一期不被它阻塞，尚未执行实现或运行验收。最新计划核对见[计划核对报告](2026-10-17-position-risk-monitoring-plan-review.md)。
