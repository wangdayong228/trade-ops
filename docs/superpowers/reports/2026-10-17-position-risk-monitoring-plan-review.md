# 持仓风险监控实施计划核对

> 历史阶段报告：以下“尚未实施/待批准”描述当时状态。后续用户已批准执行；当前实现与验收以[实施审查报告](2026-10-17-position-risk-monitoring-implementation-review.md)为准。

日期：2026-10-17。对象：[实施计划](../plans/2026-10-17-position-risk-monitoring.md)与[第一期设计](../specs/2026-10-17-position-risk-monitoring-design.md)。本次交付是计划及其自检，未执行任何实现任务。具体执行尚待批准；最新确认将 Bitget 全仓保证金率数值报警后置，G1 未解决但不再阻塞第一期。

## 1. 范围与自检修正

| 设计要求 | 计划承接 |
| --- | --- |
| 经典 Bitget／OKX 模式、原始字段、完整身份、单指标缺口 | Task 1；Bitget 全仓暂缓项及实际监控范围明确区分 |
| 保证金、强平接近度、ADL、精确边界、连续恢复 | Task 2 |
| 观察/报警/事件/outbox 原子提交、稳定业务键与严格迁移 | Task 3 |
| 独立采集、完整截止、非重入、迟到响应、共享预算 | Task 4 |
| 钉钉单次协议、签名、严格成功判定和秘密保护 | Task 5 |
| C 退避、当前状态摘要、未知结果、重启和成功落库失败 | Task 6 |
| 只读本地 API、页面、服务启停、配置与操作文档 | Task 7 |
| 真实故障路径的 fake 集成、交易隔离及完整交付门槛 | Task 8 |

自检定位与处理：

- Plan Task 3/5：共享投递类型在首次使用时建立或复用，不能等后续任务才定义；明确结构化限流标志，发送调度器无需解析错误文本即可执行全通道冷却。读取 DTO 明确字段及白名单，错误不返回任意原始 JSON。
- Plan Task 2 的 `AlertState/evaluateRisk`：不同恢复依据分别计连续轮次；降级样本不能算作阈值清除样本。保留局部高精度比较，不改交易 Decimal 全局配置。
- Plan Task 3/4 的 `applyCoverageTick/SourceAge`：过期年龄由当前进程单调时钟计算，重启待刷新，不跨进程复用旧单调时钟，也不因墙钟回拨延长可信期。
- Spec §7、Plan Task 3：复核时关联[对冲设计](../specs/2026-10-17-hedge-monitoring-design.md)已获批准。沿用 `hedge_alerts/hedge_notification_outbox/hedge_monitoring_events` 和现有严格 schema 迁移入口，取消前稿另起通用表名及独立元数据的提案。增加风险来源命名空间，风险记录不伪造策略 ID；对冲读路径限定 HEDGE，共享发送器覆盖两类。
- Plan Task 5/6：沿用关联计划的 `DingtalkClient/loadDingtalkConfig/NotificationDispatcher.runOnce` 及 `notification-policy.ts::retryDelayMs(failureCount, random)`；明确先实施者建立、后实施者复用，不能各造一个发送器。没有修改其他任务的已批准规格或未提交文件。
- Spec §8、Plan 全局约束及 Task 6：统一已确认 C 与当前状态摘要；没有次数/24 小时截止。原 UNKNOWN 保留，摘要继承退避，成功证据待保存时不重发。

## 2. G1 后置与外部证据

设计阶段已补查以下公开官方文档，均取得 HTTP 200；本次范围调整沿用该证据：

- [Bitget 中文经典账户](https://www.bitget.com/zh-CN/docs/catalog/classic-contract-account/classic-contract-account)：`crossedRiskRate` 仍仅定义为“全仓时风险率”。
- [Bitget 中文经典强平说明](https://www.bitget.com/zh-CN/futures/introduction/liquidation-summarize)：说明维持保证金风险率达到 100% 时的处置，未把该边界与上述 raw 字段的单位明确绑定。

对 `crossedRiskRate`、全仓风险率及 100% 的公开站内检索没有补齐映射；UTA 或现货杠杆结果不能用于经典合约。现有证据不足以确定 Bitget 全仓分类阈值，不能猜成 0.8/0.95。用户随后确认第一期 Bitget 全仓使用标记价／预估强平价接近度、暂缓 crossedRiskRate 数值报警，因此 Task 1/8 改为验证暂缓项边界，不保留阻塞本期的 G1 任务。未来启用该数值分类前仍需补齐证据。未进行交易所 API 探测，也不要求用户提供凭证或猜测字段含义。

绑定源码检查：`node_modules/ccxt/js/src/base/Exchange.js::fetch` 在第 1040 行清除超时，随后第 1042 行调用 `handleRestResponse`；`fetch2`（第 5450 行）先等待节流。Task 4 因此要求在 CCXT 的可注入 transport 内覆盖排队和完整响应体截止，不能仅凭 `timeout=5000` 声称已满足整体时限。此处仍由 CCXT 签名、路由和解释协议，没有第二个交易所 HTTP 客户端。

## 3. 设计阶段离线 CCXT 方法核对

以下命令已运行，退出 0；只导入锁定 CCXT，以完全合成的密钥参数和 fake transport 返回固定响应，不加载真实环境或业务库。全局 fetch 也设为拒绝网络调用。

```bash
node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { bitget, okx } from 'ccxt';
globalThis.fetch = async () => { throw new Error('unexpected network access blocked'); };
const calls = [];
const bindings = [
  [bitget, '00000', [
    ['privateMixGetV2MixPositionAllPosition', {productType: 'USDT-FUTURES'}, '/api/v2/mix/position/all-position'],
    ['privateMixGetV2MixAccountAccounts', {productType: 'USDT-FUTURES'}, '/api/v2/mix/account/accounts'],
    ['privateMixGetV2MixPositionAdlRank', {productType: 'USDT-FUTURES'}, '/api/v2/mix/position/adlRank'],
  ]],
  [okx, '0', [
    ['privateGetAccountConfig', {}, '/api/v5/account/config'],
    ['privateGetAccountPositions', {instType: 'SWAP'}, '/api/v5/account/positions'],
    ['privateGetAccountBalance', {}, '/api/v5/account/balance'],
  ]],
];
for (const [Exchange, code, methods] of bindings) {
  const client = new Exchange({apiKey:'synthetic-key', secret:'synthetic-secret', password:'synthetic-passphrase', enableRateLimit:false,
    fetchImplementation: async (url, init) => {
      calls.push({exchangeId: client.id, method:init.method, path:new URL(url).pathname});
      return new Response(JSON.stringify({code, msg:'', data:[]}), {status:200});
    }});
  for (const [method, parameters, path] of methods) {
    assert.equal(typeof client[method], 'function');
    await client[method](parameters);
    assert.deepEqual(calls.at(-1), {exchangeId:client.id, method:'GET', path});
  }
}
assert.equal(calls.length, 6);
for (const call of calls) console.log(call.exchangeId, call.method, call.path);
console.log('PASS: 6 CCXT methods; all traffic intercepted by fake fetchImplementation');
JS
```

实际输出为六条预期 GET 路径和 `PASS: 6 CCXT methods; all traffic intercepted by fake fetchImplementation`。这只证明安装版本的方法绑定和 transport 注入可用，不证明真实账户权限、字段语义、生产时延或通知可达；尤其不能用它关闭 G1。

## 4. 文档验证

本轮未运行应用测试、启动服务、迁移数据库、提交代码或发送真实通知。检查覆盖本任务七份文档，包括未跟踪文件；单独的 `git diff --check` 不足以检查这些新文件。

可复现文档检查：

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
    'docs/superpowers/plans/2026-10-17-position-risk-monitoring.md',
    'docs/superpowers/reports/2026-10-17-position-risk-monitoring-plan-review.md',
]
errors, links = [], 0
for name in files:
    p = Path(name)
    text = p.read_text()
    assert text.endswith('\n'), name
    assert len(re.findall(r'^```', text, re.M)) % 2 == 0, name
    for i, line in enumerate(text.splitlines(), 1):
        if line.rstrip() != line:
            errors.append(f'{name}:{i}: trailing whitespace')
    prose = re.sub(r'^```[^\n]*\n.*?^```\s*$', '', text, flags=re.M | re.S)
    for target in re.findall(r'\]\(([^)]+)\)', prose):
        if target.startswith(('http://', 'https://', '#')):
            continue
        links += 1
        if not (p.parent / target.split('#')[0]).resolve().exists():
            errors.append(f'{name}: missing link {target}')
    if re.search(r'\b(?:TODO|TBD|FIXME)\b', prose):
        errors.append(f'{name}: placeholder')
    if ('/specs/' in name or '/plans/' in name) and not name.endswith('-decision-trace.md'):
        assert len(text.splitlines()) < 500, name
plan = Path(files[5]).read_text()
assert re.findall(r'^## Task (\d+)：', plan, re.M) == [str(i) for i in range(1, 9)]
assert not re.search(r'^- \[[xX]\]', plan, re.M)
assert plan.count('G1') >= 4 and '无自动截止' in plan
assert 'G1 移至后续，不阻塞第一期' in plan
assert 'Bitget 全仓第一期策略' in Path(files[1]).read_text()
for token in ('hedge_alerts', 'hedge_notification_outbox', 'hedge_monitoring_events'):
    assert token in plan and token in Path(files[0]).read_text(), token
print(f'checked={len(files)} local_links={links} errors={len(errors)}')
print(f'tasks=8 completed=0 unchecked_steps={plan.count("- [ ]")} plan_lines={len(plan.splitlines())}')
for error in errors:
    print(error)
raise SystemExit(bool(errors))
PY
```

实际验证记录：

| 命令 | 退出状态 | 关键输出 |
| --- | --- | --- |
| 上方 Node 离线脚本 | 0 | 六个预期 GET，`PASS: 6 CCXT methods; all traffic intercepted by fake fetchImplementation` |
| 上方 Python 七文件检查 | 0 | `checked=7 local_links=17 errors=0`；`tasks=8 completed=0 unchecked_steps=51 plan_lines=321` |
| `python3 /Users/dayong/.agents/skills/superpowers-decision-trace/scripts/decision_trace.py read docs/superpowers/specs/2026-10-17-position-risk-monitoring-design.md` | 0 | 六项明确决策；Bitget 全仓策略调整将 G1 移至后续 |
| `git diff --check -- docs/superpowers/specs/2026-10-17-position-risk-monitoring-design.md docs/superpowers/specs/2026-10-17-position-risk-monitoring-design-decision-trace.md docs/superpowers/plans/2026-10-17-position-risk-monitoring.md docs/superpowers/reports/2026-10-17-position-risk-monitoring-design-review.md docs/superpowers/reports/2026-10-17-position-risk-monitoring-plan-review.md docs/superpowers/reports/2026-10-17-financial-monitoring-okx-feasibility.md docs/superpowers/reports/2026-10-17-financial-monitoring-okx-feasibility-decision-trace.md` | 0 | 无输出；未跟踪文件另由 Python 实际读取验证 |

初次文档检查退出 1：把围栏内 JavaScript 下标调用误识别为 Markdown 链接。定位到本报告的离线探针调用行后，修正为仅扫描非围栏正文；重跑退出 0，未通过删除有效链接检查掩盖问题。

## 5. 一致性清单

- ✅ 会话：经典账户、三类持仓风险、第一期页面＋钉钉、CCXT-only、继续计划及 Bitget 全仓调整的六项决策一致；没有恢复普通订单监控、UTA 或直连交易所方案。
- ✅ 纵向：spec 与 plan 内的阈值、时序、覆盖缺口、连续恢复、C 与摘要合同一致；风险、强平/ADL 已发生事件与投递受理没有混同。
- ✅ 横向：八项任务覆盖设计验收矩阵；已批准关联设计的共享表、迁移与通知入口被复用，风险来源扩展明确；接口名称和相邻任务的类型依赖一致。尚无实现、调用点或 PR，不能把接口草图当成现有能力。
- ✅ 配置：开关默认关闭、非敏感阈值文件、三项钉钉配置和固定时序在 spec/plan 一致；模板与操作文档由 Task 7 同步。本轮未改实际配置，不读取真实环境。
- ✅ 文档：源码事实定位到文件/符号；六方法验证是离线绑定验证；新 API/页面/表均明确为待实现。七份文档的当前状态统一为计划送审。
- ✅ 范围边界：G1 未核实但已明确后置；本期不使用 crossedRiskRate 数值分类，不因暂缓项制造故障报警，也不把价格接近度称为账户级保证金率。
- ❌ 实施尚未完成：所有实现任务尚未执行，计划需获执行批准。不得用文档/离线探针宣称功能或全部验收完成。

判定：本计划已同步最新确认范围，G1 移至后续，不再阻塞调整后的第一期验收。执行仍需按获准计划开展，当前没有业务代码实现。
