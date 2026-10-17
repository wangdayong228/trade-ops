# 再审回归修复实施计划

> 执行约定：按 `executing-plans` 在现有隔离工作树逐项执行；用户于 2026-10-17 要求“继续修复”，执行授权沿用，不另设批准环节。

**目标：** 修复旧快照更新、合法 GTC 均价证明和不可交易残差状态展示三项已复现问题，并处理独立复核确认的 GTC 完全成交展示偏差。

**架构：** 沿用现有 SQLite 事务、对账唯一授权及前端响应校验。CAS 比较事务读取的原始快照文本；GTC 数量、方向与均价按同一组市场成交证据核验。

**技术栈：** 沿用 Node.js 20.19.4、TypeScript、better-sqlite3、decimal.js、Fastify、node:test 和原生前端；无新增依赖或 schema。

## 范围裁决与风险

- 依据 `2026-10-16-review-fixes-design.md` 第 4.4、4.5 节，以及 `2026-09-05-hedge-reconciliation-module-design.md` 第 7.3、8.3 节，恢复已批准合同，不增加业务能力。
- 旧快照的格式差异不能被解释为竞争；真正 CAS 失败仍须回滚事件和订单更新。不可修改历史事件或直接修复真实业务库。
- 只有残差大侧均价用于参考价；小侧可缺均价，但大侧缺均价、数量不等于残差、方向错误、非终态或重复补单仍拒绝。
- 只接受已定义的失败码；状态页须显示实际敞口，不能因此恢复确认入口。
- 不读取真实 credentials、`.env` 或业务 SQLite，不调用真实交易所 API。测试只用 fake、Fastify inject、内存/临时 SQLite 和本地 VM。
- Node 命令使用 `PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:$PATH`；此前修改按用户要求先提交，本轮修复交付时保留为未提交差异。用户随后明确要求 `git commit`，因此本轮修复独立提交，不推送。

## Task 1：旧快照可持续更新

文件：`src/storage/sqlite-strategy-repository.ts`、`tests/storage/sqlite-repository.test.ts`、`tests/acceptance/quote-budget.test.ts`。

- [x] 用旧实现的真实属性顺序直接插入合成 snapshot/event；先验证读回及事件合法，再验证普通 base 更新和历史 base→quote 更新均失败于 CAS。
- [x] `attachSnapshotInsideTransaction` 在事务内保留 `selectOrder.get` 读取的原始 `snapshot_json`，将其作为 `previousSnapshotJson`；继续通过 `getOrder → orderFromRow` 验证记录，保留其余 CAS 条件及同事务事件写入。
- [x] 验证更新成功、重复更新返回 unchanged、旧事件字节不变、重开 repository 可回放；运行现有真实竞争与仅时间竞争回滚测试。

关键实现约束：

```ts
previousSnapshotJson: row.snapshot_json
```

不得重新序列化 normalized snapshot 构造 CAS 期望值，也不得移除 snapshot 的 CAS 条件。

## Task 2：GTC 均价与残差授权一致

文件：`src/storage/sqlite-strategy-repository.ts`、`public/app.js`、`tests/storage/sqlite-repository.test.ts`、`tests/strategy/hedge-coordinator.test.ts`、`tests/http/server.test.ts`。

- [x] 为 spot 大侧和 contract 大侧分别补回归：两腿成交 1 与 0.6，小侧均价 null，GTC 0.4；覆盖新规划、已有 WAITING_HEDGE 回读/恢复、UI 展示。
- [x] 补反例：大侧均价 null，仍不得授权/读取 GTC；保留 wrong residual、方向和终态等既有拒绝测试。
- [x] 删除逐单强制均价的循环检查；精确比较市场成交后，仅检查大侧 snapshot.averagePrice。前后端使用相同规则。
- [x] 运行 storage、coordinator/reconciliation、HTTP/UI 定向测试，确认再次恢复不重复创建市场单或 GTC。

核心规则：

```ts
const largerRole = comparison > 0 ? 'SPOT_MARKET' : 'CONTRACT_MARKET';
```

均价必需性只绑定 `largerRole`，而不是每个正成交订单。

## Task 3：失败状态完整展示与交付

文件：`public/app.js`、`tests/http/server.test.ts`、本计划、同日验证报告及相关设计补充。

- [x] 从实际 repository/HTTP 状态响应构造不可交易残差场景，经浏览器加载与刷新验证 HEDGE_INCOMPLETE、实际 unmatched 数量和禁用确认；先确认失败于 failureCode 白名单。
- [x] 给 `strategyFailureCodes` 增加 `HEDGE_RESIDUAL_NOT_TRADABLE`，保留未知码拒绝。
- [x] 处理独立复核确认的既有 UI 偏差：按已批准对账设计第 7.3 节，两个方向完全成交且零剩余的 canceled GTC 可以显示 HEDGED；通过真实对账→HTTP→UI 加载/刷新回归，保留未完全成交 canceled 的未完成状态和伪造 HEDGED 拒绝。
- [x] 完整 `npm test` 和 `git diff --check` 退出 0；记录命令、状态和关键输出，执行独立受影响路径复核并处理确认问题。
- [x] 核对实现、设计和计划一致；同步本次修改回原工作区，按修改前哈希检查无并行覆盖，记录源文件逐一相等。

定向命令：`npm run build` 后执行 `node --test dist/tests/storage/sqlite-repository.test.js dist/tests/acceptance/quote-budget.test.js dist/tests/strategy/hedge-coordinator.test.js dist/tests/strategy/hedge-reconciliation.test.js dist/tests/http/server.test.js`。

## 执行记录

- 计划自检：三项回归均定位到已批准合同；不修复真实数据，不改变 GTC 一次性与零重发边界。当前基线 1861 tests passed、0 failed，退出 0。
- 用户要求先提交已有修改；原工作区已创建基线提交 `b815157`，提交前 1861 tests passed。隔离工作树已对齐该提交，逐一核验 51 个工作文件的内容未变。
- 红灯：旧快照组 5 项失败、小侧均价组 10 项失败、HTTP→UI 组 1 项失败，均定位到原审查问题；各组修复后定向回归通过。最初 HTTP 用例缺少 fake 价格量化配置，补齐后重新确认白名单红灯。
- 独立复核发现基线已有的 canceled GTC 完全成交展示偏差。补充两个方向 × 完全/部分成交四项 HTTP→UI 回归：修复前完全成交两项失败于 UI 显示 `—`，部分成交两项通过；修复后四项通过。最初测试夹具误用 fake 的 `id` 属性、成功结果误期待 `failureCode: null`，修正夹具后才确认上述有效红灯；未据此修改生产行为。
- 当前全量：Node 20.19.4 下 `npm test` 退出 0，1887 passed、0 failed、0 skipped；比基线新增 26。独立复核补充验证两个方向 canceled 完全/部分成交，确认修复符合批准合同，未发现其他可行动问题。最终证据见同日验证报告。
- 交付核验：同步前确认原工作区仍干净且 HEAD 为 `b815157`，所有既有文件均与基线及已有哈希相等；新增文件不存在。仅同步本轮 10 个文件，逐一核对 SHA-256；原工作区完整 `npm test` 退出 0，1887 passed、0 failed、0 skipped，`git diff --check` 退出 0。五维一致性核对通过，12 个复选框均有证据，无遗留项；工作树保留。
