# 模拟盘自动测试合入 main 验证记录

用户明确要求主环境先 git commit，再将 `feat/demo-trading-integration` 合并到 main。已等到主环境提交 `cf98f62516fe5bb08bda421d36b2e071def05298` 且工作区干净后，合并分支提交 `7865a420447d34b1a4e799d0dd15f1f3d7b7bf9a`。本次本地合并授权替代先前“暂不合并”的交付选择；继续保留原分支和 worktree，不推送或部署。

## 冲突处理

- `public/index.html`、`position-risk.html`、`status.html`：保留 main 刚提交的工作台、导航和风险布局，在三个主页面接入 `runtime-environment.js`，初始环境为未知。
- `public/hedges.html`：保留 main 的旧链接兼容跳转，只携带原任务 ID，不增加数据请求或写操作。环境信息在目标工作台读取。
- `public/styles.css`：保留 main 共享样式，加入环境提示两条规则。`hedges.css`、`position-risk.css`、`status.css` 保留 main 版本，共享提示不重复定义。
- `tests/http/hedge-loop-ui.test.ts`：保留 main 的监控选择装置及仅运行开仓/循环脚本的边界。独立环境提示测试按三个主页面核对；旧链接测试改为实际执行该 HTML 的全部脚本并断言请求数为 0。
- 自动合并的 `tests/http/server.test.ts` 继续保留环境读取 fake；现有工作台联动、草稿、未知确认、分页和原 ID 合同未改。

`runtime-environment-ui.test.ts` 的页面接线测试先在 main 页面尚未接入提示时失败：10 tests、9 pass、1 fail，exit 1。补入提示后，环境、工作台、循环、监控、风险、状态和 server 专项测试共 453 项通过，exit 0。没有用旧四页结构覆盖新工作台。

## 离线验证

cwd：`/Users/dayong/myspace/myproject/trade-ops`。Node `v20.19.4`；CCXT 安装包 `4.5.68`（内部导出标识 `4.5.67`）。以下命令均清空继承环境，只使用 fake transport/gateway、合成凭证和临时数据库；不读取真实 `.env`、凭证或业务库，不访问交易所 API、不发送真实通知。

```sh
env -i PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:/usr/bin:/bin TMPDIR=/tmp npm test > /tmp/trade-ops-automation-evidence/main-merge-full.log 2>&1
env -i PATH=/Users/dayong/.nvm/versions/node/v20.19.4/bin:/usr/bin:/bin TMPDIR=/tmp npm run test:integration > /tmp/trade-ops-automation-evidence/main-merge-integration.log 2>&1
```

| 验证 | exit | tests / pass | fail / skipped / cancelled |
| --- | --- | --- | --- |
| 合并前分支 `npm test` | 0 | 2550 / 2550 | 0 / 0 / 0 |
| 合并后 UI 专项（含 build） | 0 | 453 / 453 | 0 / 0 / 0 |
| 合并后 `npm test`（含 build） | 0 | 2564 / 2564 | 0 / 0 / 0 |
| 合并后 `npm run test:integration`（含 build） | 0 | 679 / 679 | 0 / 0 / 0 |

UI 专项命令：同一 `env -i` 前缀下先运行 `npm run build`，再运行：

```sh
node --test dist/tests/http/runtime-environment-ui.test.js dist/tests/http/frontend-workbench-ui.test.js dist/tests/http/hedge-loop-ui.test.js dist/tests/http/server.test.js dist/tests/http/hedge-monitoring-ui.test.js dist/tests/http/position-risk-ui.test.js dist/tests/http/status-ui.test.js
```

关键最终输出为 `# tests 2564 / # pass 2564` 及 `# tests 679 / # pass 679`，两次的 fail、skipped、cancelled 均为 0。日志保留在 `/tmp/trade-ops-automation-evidence/`，SHA-256：

```text
main-merge-full.log          a441d95396f365cb85363a213194e6859db0cb2c37f7bdb3307c3597b2720658
main-merge-integration.log   b39d2d71d230e43ede3a22c23c0a1e76d6854e450d01a80b10421e47668c1027
merge-ui-green.log           af355b46764b61c8ca4bf3fa78eb8a960c26338552686c27a821e494207d3b6f
merge-banner-red.log         cfcf260a88a447059039c5ba8f52b89ba8ce2ef5aac0bdb168ffedd22defd056
```

## 一致性检查

- ✅ 会话：先等待主环境提交，再合并指定分支；保留本地分支/worktree，不推送或部署。
- ✅ 文档内部：合并验证与分支交付历史分开；历史报告中的“尚未合并”只描述当时状态。
- ✅ 实现与设计：保留新版三页工作台及纯跳转兼容入口，同时保留模拟盘身份提示、隔离启动和两层自动测试；所有相关脚本调用方已接线。
- ✅ 配置：没有新增配置或依赖；沿用已验证 Demo 白名单、独立数据库和端口。
- ✅ 文档与命令：README、操作员入口和[简明手册](../../usage/demo-integration-test-guide.md)指向实际自动测试命令；两套离线入口均已运行。

本次仅验证本地合并结果，真实模拟盘 D01–D06 仍为 NOT_RUN。完整能力与先前审查证据见[分支自动化报告](2026-10-18-demo-trading-automated-verification.md)。
