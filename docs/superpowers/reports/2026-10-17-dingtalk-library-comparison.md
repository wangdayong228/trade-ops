# 钉钉通知库选型比较

日期：2026-10-17

最新适用性说明：用户已确认方案 C 加当前状态汇总，通知持续退避、不设自动截止，已恢复的积压告警发送恢复摘要；旧 UNKNOWN 永久暂停和有限预算已被替代。库比较结论继续有效，内置适配层选型已随完整规格获用户批准。当前投递规则见设计第 9.3—9.7 节。

状态：已完成公开资料、发布包源码和隔离行为核对；用户已确认采用 Node 内置适配层。本文补充[对冲监控设计](../specs/2026-10-17-hedge-monitoring-design.md)第 2、9 节，不是实施 Plan。

## 结论

本期推荐 **Node 内置 `fetch`、`AbortController`、`node:crypto` 实现小型钉钉适配层**，不新增 npm 依赖。适配层只负责一次加签请求及结果解析；项目的持久 outbox 负责用户确认的 C 持续退避、限流、本地去重、重启恢复和当前状态汇总。未知投递可按政策重试，仍保留可能已接收及重复风险；本地唯一键不提供上游幂等能力。

这一推荐是在核查第三方库之后作出的：当前需求只有群自定义机器人单向 Markdown 报警。核查版本的官方 SDK 没有找到对应 webhook 接口；社区库能够减少消息拼装，但仍需补齐本项目最关键的成功判定和投递可靠性。其中两个包还存在可复现的异步结果与敏感日志问题。

成熟库仍优先用于它们能显著降低风险的部分：现有 Fastify、better-sqlite3、decimal.js、Pino 继续复用。本比较不修改详细对冲进度、双腿状态、完整对账或页面报警需求。

## 范围与方法

- 目标接口为群自定义机器人 `POST /robot/send`，使用 webhook token 和 HMAC 加签。企业应用机器人、Stream 交互、GitHub Action、Egg 插件及独立监控平台不是同一种接入。
- 查询 npm 公开 registry 的版本、发布时间、依赖及 tarball；下载到临时目录，核对全部 6 个包的 SHA-512 integrity，仅解出源码、声明和说明文件。没有安装依赖、运行发布脚本或读取 npm 私有配置。
- 实际行为以 **npm 发布包**为依据，GitHub 当前主分支只用于判断维护活动，不能把主分支修复视为已发布。
- 对 3 个候选发送器使用 `node:vm`、fake HTTP、固定合成时间和合成凭证复核。VM 的 require 白名单只允许加密模块、fake HTTP 和日志捕获器，不提供联网客户端。
- 发布时间来自 npm；GitHub 活动只表明仓库有更新，不证明发布包质量或特定功能经过验证。本次没有完整依赖漏洞扫描，也没有真实钉钉联调。

## 版本与适配能力

| 方案 | 本次核查版本／发布日期 | 能力与成本 | 本期建议 |
| --- | --- | --- | --- |
| 官方 `@alicloud/dingtalk` | `2.2.48`／2026-09-11 | 有 TypeScript 声明；Apache-2.0；7 个直接运行依赖，发布包解包约 60.1 MB。`orgGroupSendWithOptions` 调用企业应用接口 `/v1.0/robot/groupMessages/send`；扫描 126 个 TS 源文件未找到 `/robot/send` | 不用于当前自定义 webhook；若未来采用企业应用机器人，再优先评估官方 SDK |
| `dingtalk-robot-sender` | `1.2.0`／2019-11-04 | MIT 声明；支持 Markdown、@、每次发送重新加签、返回 Promise、注入 HTTP client；发布包依赖 `axios ^0.19.0`，无内置类型声明；原样返回响应 | 社区候选中相对合适，但仍需可靠性包装，收益不足以抵消新增依赖与维护 |
| `dingtalk-robot-sdk` | `1.1.0`／2020-05-15 | MIT 声明；加签和消息模板；依赖 `axios ^0.19.0`、`debug ^4.1.1`，无类型声明；`send` 不返回请求 Promise，debug 会接收密钥 | 不采用该版本 |
| `dingtalk-robot-libs` | `1.0.0`／2024-03-10 | MIT 声明；依赖同上；发布较晚，但 `src/robot.js` 与上述 sdk 字节相同，具有相同问题 | 不采用该版本；不能用发布时间较新代替源码核查 |
| `ding-robot`、`dingtalk-robot` | `1.0.0`／2017-12-15；`1.0.3`／2017-03-13 | MIT；零运行依赖，使用 `https` 回调；未提供加签或超时设置；`if (result.errcode)` 会把字符串 `"0"` 视为错误，并丢弃数值错误码 | 不符合本方案的加签与错误判定要求 |
| Node 内置能力 | 沿用项目 Node >=20 | 零新增 npm 依赖；可控制整体超时、禁止重定向、严格业务码解析及脱敏；需要自己维护协议适配和相应测试 | 已确认采用 |

60.1 MB 是官方 SDK 的完整发布包解包体积，包含源码、编译产物和声明，不等于运行内存或前端包体积。对官方 SDK 的结论限于核查版本与所需 webhook，不推断所有钉钉 SDK 都不支持机器人。

## 关键源码发现

### 1. 官方 SDK：接口类型不同

`@alicloud/dingtalk@2.2.48` 的 `src/robot_1_0/client.ts::Client.orgGroupSendWithOptions`（4478 行起）使用 `robotCode`、`openConversationId`、`msgKey/msgParam` 和 `x-acs-dingtalk-access-token`，请求路径为 `/v1.0/robot/groupMessages/send`。这与本设计的 webhook token、timestamp、sign 及 Markdown body 不同。

核查全部 `src/**/*.ts` 的 `/robot/send` 字面量匹配为零；因此没有发现可直接复用的本期接口封装。即使使用 SDK 通用 HTTP 能力，仍需自行处理 webhook 协议，缺乏引入完整 SDK 的收益。没有为无关企业应用接口继续验证底层重试默认值，也不把其默认行为套用到 webhook。

来源：[npm 固定版本](https://registry.npmjs.org/@alicloud%2Fdingtalk/2.2.48)、[固定发布包](https://registry.npmjs.org/@alicloud/dingtalk/-/dingtalk-2.2.48.tgz)、[官方 SDK 仓库](https://github.com/aliyun/alibabacloud-typescript-sdk)。仓库最新提交 `dc0994738a7b75de701eb9ff7ce54527f0637779` 是整个 SDK 仓库的活动，不表示钉钉模块当天发布。

### 2. dingtalk-robot-sender：能发消息，但不是可靠报警模块

`lib/bot.js::ChatBot.send`（39 行）每次调用生成新签名并返回 HTTP Promise；`lib/sign.js` 使用官方要求的 HMAC-SHA256、Base64 和一次 URL 编码。fake HTTP 验证签名符合固定合成向量。

同一个实验返回 HTTP 200、`errcode=410100` 后，`send` 正常 resolve 原始响应；调用者仍必须检查业务码。发送参数没有 timeout 或 maxRedirects，可以通过注入已配置客户端补齐，但库本身没有强制满足本设计的超时及重定向约束。源码没有自动重试，适合由外部 outbox 接管重试，但也没有持久排队、节流、报警去重和恢复通知。

维护证据需要区分两处：GitHub 最新提交为 2024-02-23 的 `c7883319b0065ce26f9f8d115d148313c7068a60`，其 package.json 已改为 `axios ^1.6.4` 并声明 `index.d.ts`；**npm 1.2.0 仍是 axios ^0.19.0 且没有声明文件**。额外 `@types/dingtalk-robot-sender@1.1.5` 依赖 `axios ^0.16.1`，也不能视为零成本补齐。旧依赖增加维护负担；本文未做漏洞扫描，不将依赖年龄直接等同于已证明存在可利用漏洞。

来源：[npm 固定版本](https://registry.npmjs.org/dingtalk-robot-sender/1.2.0)、[固定发布包](https://registry.npmjs.org/dingtalk-robot-sender/-/dingtalk-robot-sender-1.2.0.tgz)、[GitHub 固定提交 package.json](https://github.com/x-cold/dingtalk-robot/blob/c7883319b0065ce26f9f8d115d148313c7068a60/package.json)、[@types 固定版本](https://registry.npmjs.org/@types%2Fdingtalk-robot-sender/1.1.5)。

### 3. sdk 与 libs：调用者拿不到投递结果，debug 暴露密钥

两个发布包的 `src/robot.js::Robot.request`（41 行）调用 `axios.post(...).then(...)`，却没有 `return`；因此 `Robot.send` 返回 `undefined`，调用者无法 `await` 真实发送结束，也无法从该返回值取得业务结果或捕获请求拒绝。`then` 只对 `310000` 特别打印消息，不把其他业务失败转为调用者可判断的结果。

`Robot.getWebHook` 第 35 行向 debug 传入 `timestamp + '\n' + this.secret`。启用相应 debug namespace 时会暴露加签密钥，不能靠业务层最终错误脱敏补救。隔离探针只使用合成密钥，确认日志捕获器收到该值，没有读取或输出真实凭证。

两者 `src/robot.js` 的 SHA-256 均为 `96198c72560d860624fbf39b8906db747abc7ff32e8450c5daad62058c9fcac8`。这两个问题在发布包中实际复现，不能仅通过调整超时参数解决。

来源：[sdk 固定版本](https://registry.npmjs.org/dingtalk-robot-sdk/1.1.0)、[sdk 源码固定提交](https://github.com/ineo6/dingtalk-robot-sdk/blob/044d3755c0b833ee17d5fb07719c7f6d9be96d47/src/robot.js)、[libs 固定版本](https://registry.npmjs.org/dingtalk-robot-libs/1.0.0)、[libs 仓库](https://github.com/ropeteddy/dingtalk-robot-libs)。libs 仓库最新提交 `e0adc2ccd014c72a02694e06a6097a6be7e8629d` 晚于 npm 发布，以上行为以发布包为准。

### 4. 旧的零依赖库

`ding-robot@1.0.0::DingRobot.prototype._send` 和 `dingtalk-robot@1.0.3::send` 只拼接 access token，不生成签名。两者均用 errcode 真值判断、`new Error(result.errmsg)`，无法满足规范字符串零的兼容及错误码保留。除此以外未作全面审计。

来源：[ding-robot 固定版本](https://registry.npmjs.org/ding-robot/1.0.0)、[GitHub 仓库](https://github.com/hustcc/ding-robot)、[dingtalk-robot 固定版本](https://registry.npmjs.org/dingtalk-robot/1.0.3)。后者 npm 指向的 `fineen/dingtalk-robot` 仓库本次返回 404；这只代表当前公开访问失败，不推断删除原因。

## 完整性与复杂度取舍

| 方案 | 完整性：补齐后能否覆盖本期需求 | 业务复杂度 | 实现复杂度 |
| --- | --- | --- | --- |
| 官方 SDK + 企业应用机器人 | 可做群通知，但需改变接入设计并核实应用权限、token 生命周期；不能作为自定义 webhook 直接替换 | 增加应用及群标识管理；报警规则仍需自己实现 | 新 SDK 及依赖、token 管理，仍需本地 outbox |
| sender + 可靠性包装 | 可覆盖；需补类型、严格返回解析、HTTP 配置、脱敏、C 退避及 UNKNOWN/摘要管理 | 与内置方案相同 | 包装层加库及 HTTP 依赖；省掉的主要是签名和消息组装 |
| sdk/libs + 修补或 fork | 修复异步结果和敏感日志后才可继续评估 | 与内置方案相同 | 承担 fork、旧依赖、协议包装及 outbox 维护，不推荐 |
| Node 内置适配层 + 本地 outbox | 可覆盖；严格按 spec 第 9 节实现并验证 | 沿用同一套报警及投递状态 | 无新 SDK 或服务；本项目负责适配层的协议和故障测试 |

**所有候选都不能替代对冲完整性判断。** 报警何时发生、升级、恢复，以及当前对冲中状态、两腿进度、对账证据，仍来自项目业务模型；消息库没有这些信息。项目当前也没有可直接接用的独立报警模块。

内置方案的代价是协议维护责任在本项目。实施验收必须覆盖：独立签名向量；整体超时包含响应体；拒绝重定向；HTTP 200 的业务失败；数值／字符串零；畸形返回；限流冷却；故障脱敏；outbox 崩溃恢复及重复发送边界。这些要求已在设计稿第 9、10 节列入，不能因为不用 SDK 而省掉。

新版规范复核补充：上述库均未提供本期 webhook 的稳定幂等键或原通知结果核实能力；更换库不能证明“超时即未发送”。用户现已选择通知层 C：10 秒、30 秒、1 分钟、2 分钟、5 分钟、15 分钟、30 分钟，之后每 30 分钟，无自动截止；未知仍可能重复。原通知参数冻结、尝试证据保留；陈旧消息以独立新 ID 的当前摘要关联替代，不能伪造原项已接收，摘要也不重置退避。明确永久错误等待修复，存储不可用零发送；这些规则不授权交易订单重发。库实验只证明前述发布包行为，没有验证拟实现的重试或汇总功能。

若未来确认企业内部应用权限、私聊／群管理或互动能力，再以实际需求重新比较官方 SDK；当前不为这些未来需求增加实现。

## 验证记录与边界

| 命令／工具 | 状态 | 关键结果 |
| --- | --- | --- |
| Firecrawl MCP `firecrawl_search`：Node 钉钉机器人相关查询 | 工具成功 | 找到社区仓库；另查 npm registry 补齐 SDK 与 2024 发布候选 |
| `python3 -`：urllib 查询公开 npm metadata、GitHub metadata/commits；校验并解出 tarball | 0 | 6 个发布包 SHA-512 全部匹配；记录版本、日期、依赖及固定提交；个别错误仓库路径／不可访问仓库返回 404，未作为能力证据 |
| `rg -n -F '/robot/send' .../alicloud__dingtalk-2.2.48/package/src`；Python 递归断言复核 | rg 无匹配；Python 0 | 126 个 TS 文件中匹配数 0；源码定位到 `Client.orgGroupSendWithOptions` 的企业应用接口 |
| `python3 -`：比较 sdk/libs 的 `src/robot.js` 字节和 SHA-256 | 0 | 文件字节相同，hash 如上 |
| `node /tmp/trade-ops-dingtalk-library-probe.cjs` | 0 | sender 签名匹配且限流业务码原样 resolve；sdk/libs 返回 undefined、debug 收到合成密钥；三者各仅一次 fake HTTP 调用，`ALL PASS` |
| `python3 -`：文档结构、链接、空白、需求、章节引用和 decision trace 自检 | 0 | 初轮三份文档通过，当时保留三项已确认决定；不是当前重试方案的验证。最新六项决定及 C/摘要、完整设计批准的检查见设计核对记录 |
| `git diff --check` | 0 | 已跟踪文件无空白错误；新增文档由上述 Python 检查覆盖 |

临时研究文件位于 `/var/folders/6p/7_k4z27j63l2p6bbs1p4yhc80000gn/T/trade-ops-dingtalk-libs-icmu_4fa`，不属于项目依赖；探针位于上述 `/tmp` 路径。重新核查可以从所列固定版本 metadata 的 `dist.tarball` 下载并校验 `dist.integrity`。临时探针只验证所列差异，不是库的完整安全认证。

官方 webhook 协议证据见[既有设计核对记录](2026-10-17-hedge-monitoring-design-review.md)。本轮没有执行真实 API 发送、交易所请求或业务服务，没有读取 `.env`、真实 credentials 或业务 SQLite；没有修改 package.json、锁文件或应用代码。

## Consistency Checklist

- ✅ 会话：保留详细进行中进度与页面＋钉钉；用户要求比较库后，已明确确认完整设计及 Node 内置适配层选型。
- ✅ 纵向：推荐、对照表和源码发现一致；区分 npm 发布版、GitHub 当前提交和拟实现能力。
- ✅ 横向：监控 spec 第 2、9 节与本报告一致；实施 Plan 以已批准 spec 为依据；无应用实现、接口或 PR 变更。
- ✅ 配置：继续使用 spec 的群机器人 token/secret；没有混入企业应用 token，没有安装新依赖或创建真实配置。
- ✅ 文档：源码结论限制到具体包、版本、文件与符号；fake 实验不表述为真实投递成功；当前功能与提案明确区分。
- ✅ 新规范：C 持续退避、UNKNOWN 重复风险、冻结参数、新摘要关联和存储故障零发送与 spec 及核对记录一致；不声称库或本地键解决上游幂等。

结论：比较材料与设计一致；Node 内置适配层及完整对冲监控设计已获用户批准，下一步落实实施计划。
