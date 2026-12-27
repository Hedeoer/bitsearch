# Keenable：接入三种 Agent 检索能力的可选供应商

## 当前状态与下一步

**目标：** Keenable 作为用户自备官方 API Key 的供应商，参与 `web_search`、`web_search.extra_sources` 和 `web_fetch`，不新增 MCP 工具，不改变旧配置的既有路由行为。

**当前阶段：** 四个阶段的代码和文档已交付。Provider 停用时测试返回 0/0 的行为已修复，类型检查、124 项测试和本地模拟验证通过。2026-12-27 使用用户导入的真实 Keenable Key 完成真实上游冒烟：Key 测试、Billing 额度同步、Keenable 主搜索、补充来源补足（含 Keenable 作为补充候选）与 web_fetch 实时抓取全部成功；请求仅访问官方认证路径，用量与组织级余额按响应记录。冒烟后管理端配置已恢复原状（Keenable 路由关闭、主搜索 `llm_first`、通用路由 `tavily → firecrawl → keenable`）。

**下一步：** 本计划验收完成，无必需剩余项。可选跟进（不在本计划内）：`192.168.2.7:8097` 的旧实例（另一台机器、独立数据、旧前端）重新构建部署；完整质量基准。

**需求来源：** 用户与助手在 2026-12-26 至 2026-12-27 关于 Keenable 的讨论和逐轮确认。上游依据：[Linux.do 介绍帖](https://linux.do/t/topic/3434284)、[Keenable Search](https://docs.keenable.ai/api-reference/search)、[Fetch](https://docs.keenable.ai/products/fetch)、[价格与额度](https://keenable.ai/pricing)、[用量](https://docs.keenable.ai/credits)。官方条款风险已由用户说明本项目为个人使用，不作为本计划的发布门槛。

## 已确认的结果与边界

以下行为不可由实现阶段自行改变；命名、文件拆分和内部接口可以按现有项目习惯决定。

1. **供应商和三处接入点。** `keenable` 纳入远端 Provider 和 Key 池。Search 参与 `web_search` 主搜索与 `extra_sources`；Fetch 参与 `web_fetch`。不接入 `web_map` 或任何 Keenable 专属 MCP 工具。继续使用现有 MCP 返回契约，不增加工具数量。
2. **配置与认证。** 沿用 Provider 的可编辑 `baseUrl` 和超时配置，官方地址为 `https://api.keenable.ai`。只接受导入、启用的官方 Keenable API Key；不得实现、自动回退或静默尝试 `/v1/search/public`、`/v1/fetch/public`、MCP 免 Key 路径。无可用 Key 时按配置尝试下一供应商。Key 复用加密存储、文本/CSV 导入、启停、标签/备注、健康状态和 LRU 逐 Key 轮换，不并发广播到多个 Key。
3. **主搜索与兼容性。** 主搜索顺序支持 `search_engine`、`tavily`、`keenable` 任意有序组合；旧的 `llm_first`、`llm_only`、`tavily_first`、`tavily_only` 配置必须继续表示原有顺序和结果，不能因增加 Keenable 而自动改变。配置并启用 Keenable 只自动纳入通用路由，不自动加入主搜索；主搜索需要用户显式选择。Keenable 固定使用 Pro，主搜索请求最多 10 条；不新增 `objective` 或以其他方式扩展 MCP 入参。供应商无可用结果时按现有空结果故障转移原则处理下一供应商。
4. **主搜索返回。** Keenable 没有 Tavily 式 `include_answer`。作为主搜索上游时只返回可引用的标题、URL 和检索摘录，复用现有无综合答案的本地组装格式；不额外调用 LLM；不增加 Keenable 专属 MCP 返回字段。继续使用 session、来源查询、结果 artifact 和分页。
5. **通用路由。** 保留“主搜索路由”和“通用路由”两组设置。默认通用顺序为 `tavily → firecrawl → keenable`，Keenable 启用且有可用 Key 后作为最后候选参与，无需再次开启一个独立开关。通用路由必须按工具能力过滤：`web_map` 只可使用 Tavily/Firecrawl；`web_fetch` 和 `extra_sources` 可使用三者中支持该能力的供应商。只有 Keenable 可用时，`web_fetch` 和 `extra_sources` 应可用，`web_map` 不得暴露为可调用。
6. **补充来源。** `extra_sources=N` 表示尽量补足 N 条新的、不重复来源，N 为 0 至 10 的整数。超过 10 在调用任何上游前返回参数错误，不静默裁剪。排除主搜索已经使用的搜索供应商，以及主搜索来源和已收集来源中的重复 URL；按通用路由的可搜索供应商顺序，每次按剩余缺口请求，达到 N 条立即停止。成功调用后来源不足时继续下一家，不因数量不足再次调用同一家；可重试的请求失败才进行 Key 级轮换。所有候选失败或不足时返回已经获得的结果，记录实际来源数量、尝试和用量，不能把不足报告成已达到 N 条。
7. **网页正文。** `web_fetch` 继续只接受 `url`，不暴露缓存时效、Prompt 或字符上限参数。调用 Keenable Fetch 时固定请求最大 50,000 字符的正文，并设置 `retrieval.max_age_hours: 0` 强制实时读取；不发送 `content.prompt`。返回原始 Markdown，经过现有 artifact 保存和 BitSearch 分页，不把上游截断误报为原始页面完整。已有 Tavily/Firecrawl 的入参、输出和路由不变。
8. **失败与配额。** Keenable 的 401、402、408、429、可重试的 5xx 和超时按现有 Key 级冷却/轮换原则处理；同一 Provider 所有 Key 失败后切换下一供应商。402 的处理不得意外改变 Tavily/Firecrawl 的既有错误分类。明确的参数错误和不可恢复页面错误不盲目重试。Key 测试使用一次 `mode=pro`、`max_results=1` 的真实官方 Search 请求，必须事先说明消耗一次额度。额度同步使用官方 Billing Beta；失败只显示同步不可用，不将 Key 判为无效，也不阻断请求。记录响应中的实际用量；余额标注为组织级，不把多个 Key 的余额相加，不新增跨 Key 组织分组或同组织跳过。
9. **不在本次范围。** `web_map`、Tavily 原生爬取、Firecrawl 异步爬取/批量抓取/结构化提取、Realtime、`objective`、Fetch Prompt/缓存参数、免 Key 模式、组织分组、并行搜索、搜索结果重排和完整质量基准。不因接入修改六阶段规划工具或增加 MCP 工具数量。

## 已核实的实现基线

- `src/shared/contracts.ts` 当前只列出三个远端 Provider 和两个 Key 池 Provider；`src/server/repos/provider-repo.ts` 按这些集合过滤/保存配置，Key 记录和加密已有复用入口。
- `src/server/db/schema.ts` 的 `provider_configs`、`provider_keys` 以 Provider 文本作为标识；实现时仍需检查所有枚举、校验和查询是否接纳新值，不能仅因已有表结构就推断完成。
- `src/server/lib/generic-routing.ts`、`src/server/repos/settings-repo.ts` 和 `src/server/services/search-upstream-service.ts` 当前只认识两家通用 Provider 和四个搜索模式；`src/server/services/tool-surface-service.ts` 目前让 `web_fetch`、`web_map` 共用通用可用性。Keenable 接入必须改为按 Tool 能力判断，否则只有 Keenable 时会错误暴露 `web_map`。
- `src/server/mcp/register-tools.ts` 当前对 `extra_sources` 没有数值上限的业务校验，会向候选供应商依次请求后截取，再与主来源去重；这与“按缺口补足、达到目标停止”不一致。`web_fetch` 的执行分支当前分别适配 Tavily/Firecrawl，需要加入 Keenable 并保留 artifact 分页。
- `src/server/providers/fetch-router.ts` 的可重试状态目前不含 402。新增处理应明确供应商范围，不能无条件改变旧供应商的故障转移。
- 现有相关测试入口包括 `tests/admin-search-upstream.test.ts`、`tests/search-upstream-regressions.test.ts`、`tests/search-upstream-service.test.ts`、`tests/search-upstream-ui.test.ts`、`tests/mcp-search-upstream.test.ts`、`tests/tool-surface.test.ts`、`tests/key-pool-service.test.ts` 和 `tests/guidance-consistency.test.ts`。后者对 README 和技能中的措辞有精确断言，文档变更时需同步核对。
- 运行及验证方式见 `package.json` 和仓库指南：`npm run check`、`npm test`，涉及用户可见流程时运行 `npm run dev` 手工验证。OCE 当前未登记本仓库，不把 OCE 检索作为验证依据。

## 推荐路线与执行阶段

### 阶段 1：Provider、Key 池与官方客户端

**结果：** Keenable 可配置、导入和管理 Key，能在不改变现有路由的情况下测试与同步额度，并具备可调用的 Search/Fetch 客户端。

1. 将 `keenable` 纳入共享 Provider/Key Pool 类型、后台配置与密钥管理入口，使用官方地址默认值和现有加密/导入/启停/健康状态模型。所有未识别 Provider 的过滤、排序、统计、备份和 UI 选择器都要一并检查。
2. 新增官方客户端，封装 Search、Fetch、Billing；只构造官方认证端点请求，使用官方 `X-API-Key` 认证。Search 固定 Pro、主搜索最多 10 条；Fetch 固定实时抓取、最大 50,000 字符、无 Prompt；解析响应 `usage` 中官方实际报告的消耗字段。额度同步成功则显示组织级快照；Billing 失败保留 Key、显示同步不可用。
3. 后台 Key 测试真实调用 `mode=pro`、`max_results=1` 的 Search，明确提示一次消耗，并区分认证、额度、限流和上游错误。不得以测试支出为理由改为免 Key 或跳过实际认证。

**验收：** 定向测试验证导入/加密/启停/LRU、默认地址、无可用 Key 时不发请求、不发往任何 `/public` 路径；同步测试 Billing 失败不改变 Key 健康状态；客户端请求断言上述固定参数、认证头、超时和用量记录。

### 阶段 2：能力路由、主搜索与失败策略

**结果：** Keenable 能作为主搜索的可选上游，通用路由按 Tool 能力决定候选，旧配置保持原行为。

1. 将主搜索改为可持久化的有序 Provider 列表，保留旧四个模式到等价顺序的迁移。Keenable 配置/启用不自动追加到主搜索。统一处理 `search_engine`、Tavily、Keenable 的结果适配；Keenable 只产生检索摘录，走现有本地组装，不调 LLM。
2. 保持通用路由的原有设置方式，加入默认末尾的 Keenable；建立按能力过滤的路由结果：补充来源和 Fetch 支持 Tavily/Firecrawl/Keenable，Map 支持 Tavily/Firecrawl。Firecrawl 继续提供既有的补充来源，不作为主搜索上游。Tool surface 按具体能力隐藏或暴露工具，不能由“存在任意通用供应商”推断 `web_map` 可用。
3. 在 Keenable 的 Key 请求失败分类中支持 402 冷却与同池轮换，完整失败后切换下一供应商；保持旧供应商错误分类不变。空结果按现有上游接管规则处理；主搜索 Keenable 最多取 10 条。

**验收：** 用测试覆盖旧四模式迁移与旧用户默认顺序、主搜索三家供应商的顺序/失败接管/空结果/禁用/无 Key、只有 Keenable 时 `web_fetch` 可用而 `web_map` 隐藏、402 只触发 Keenable 的 Key 轮换、Tavily/Firecrawl 原有回归不变。后台路由界面/端点测试确认能保存并读取新的有序配置，且不会把 Keenable 自动设为主搜索首选。

### 阶段 3：缺口补足与网页正文接入

**结果：** `extra_sources` 不再浪费有效额度去请求超过缺口或已用过的主供应商；`web_fetch` 可通过 Keenable 获取实时 Markdown，旧返回保持不变。

1. 重写补充来源的候选迭代：先校验 N 为 0 至 10 的整数（超过直接报错，不请求上游），跳过主搜索已用搜索供应商，按能力路由顺序请求剩余缺口，按完整 URL 与主来源/已收集来源去重，达到目标停止；保留失败继续、成功不足继续、最终部分结果和实际数量/用量记录。不能沿用“先全部请求再截断”的行为。
2. 将 Keenable 加入 `web_fetch` 执行分支，按阶段 1 的固定实时参数请求单 URL，错误按 Key/Provider 规则处理，成功正文进入现有 artifact 与分页；明确处理上游截断，不能声称已返回完整页面。

**验收：** 测试至少包括：主来源跳过同供应商、重复 URL 不计入目标、第一家足够时不请求第二家、第一家不足时第二家补齐即停、所有候选不足返回既有来源和实际数量、N>10 无上游调用、Key 失败后继续下一个 Key/供应商而成功但不足不重复调用同家；Fetch 请求体、无 Prompt、实时参数、502/402/错误分类、Markdown 保存、分页与截断标识全部通过；`web_map` 没有 Keenable 分支。

### 阶段 4：文档、回归与运行验证

**结果：** 使用者能通过现有入口配置 Keenable，项目说明与实际 MCP 能力一致，所有验证有记录。

1. 更新中英文 README、后台帮助和必要的技能研究指引：描述三家 Provider、两套路由、仅三处接入点、补充来源上限、Key 测试消耗和额度同步的限制；保持工具总数不变。核对 `tests/guidance-consistency.test.ts` 中的固定措辞，并只在行为确已改变时更新其断言。
2. 运行 `npm run check`、`npm test` 以及受影响的定向测试；运行 `npm run dev` 手工验证 Provider 配置、Key 导入/测试、主搜索路由、补充来源和 `web_fetch`。如用户提供真实官方 Key，执行一次真实 Search 和 Fetch 冒烟，并记录消耗；否则明确只完成模拟/本地验证，不声称完成真实上游验证。

**验收：** 全量检查与测试通过；手工验证结果和真实 Key 验证结果分别记录；没有遗留的 Keenable 免 Key、`web_map`、Realtime 或专属工具入口；文档不再将通用路由描述为仅 Tavily/Firecrawl。

## 检查清单

- [x] Keenable Provider 与 Key 池在所有共享类型、仓储、后台路由/页面和工具可用性快照中一致出现。
- [x] 官方 Search/Fetch/Billing 客户端仅访问官方认证路径，参数与用量符合本计划。
- [x] 旧主搜索模式与旧通用路由迁移无行为回归；Keenable 不自动加入主搜索。
- [x] 通用路由按 Search/Fetch/Map 能力过滤，只有 Keenable 时 `web_map` 不暴露。
- [x] `extra_sources` 按缺口补足、上限 10、超额报错、去重后停止并报告实际数量。
- [x] Keenable Fetch 固定实时 50,000 字符、无 Prompt、保留 artifact 分页。
- [x] 402 仅对 Keenable 启用既定轮换行为；Billing 失败不影响 Key 可用性；余额不跨 Key 相加。
- [x] 后台 Key 测试调用认证 Search 并提示消耗；文档和 guidance 一致性测试通过。
- [x] `npm run check && npm test` 通过；手工/真实 Key 验证状态明确记录。

## 实施与验证记录

- **实现取舍。** Keenable 可重试的 Key 错误使用 60 秒持久化冷却。旧通用顺序追加 Keenable 时保留 Tavily 与 Firecrawl 的相对顺序，严格单一供应商模式保持原设定。Firecrawl 保留原有补充来源能力。
- **自动验证。** `npm run check && npm test` 通过，共 123 项测试。`npm run build` 和 `git diff --check` 通过。Keenable 的定向用例在 [tests/keenable.test.ts](../../../tests/keenable.test.ts)，管理端配置兼容性和控件测试在 [tests/admin-search-upstream.test.ts](../../../tests/admin-search-upstream.test.ts) 与 [tests/search-upstream-ui.test.ts](../../../tests/search-upstream-ui.test.ts)。
- **开发服务验证。** `npm run dev` 使用临时 SQLite 与本地模拟服务。通过 Vite 代理验证管理台登录、供应商保存、文本及 CSV 导入、去重、停用、备注、每把已启用 Key 一次付费形态测试、组织余额，并检查 SQLite 存的是密文。通过实际 Streamable HTTP MCP 连接验证主搜索顺序变更、Keenable 摘录、补充来源去重及短缺、Markdown 截断和仅 Keenable 可用时隐藏 Map。模拟服务未收到免 Key 路径请求。
- **使用入口。** 在 **Providers** 启用 Keenable，在 **Keys → Keenable** 导入自备 Key。在 **Search Upstream** 显式设置它参与主搜索。通用路由独立设置。详见 [中文 README](../../../README.zh-CN.md#keenable密钥池) 和 [英文 README](../../../README.md#keenable-key-pool)。
- **本地手动验收反馈。** 用户已导入真实官方 Key。开发数据库显示 Key 已启用、Provider 停用、没有 Key Test 请求记录。修复后 Provider 开关只控制自动路由，手动 Test 和 Sync 仅受 Key 启停状态约束。没有可检查的 Key 时显示警告，失败时不显示成功通知。隔离开发服务和模拟上游验证了停用 Provider 时 Test 和 Sync 成功、401 显示为失败、停用 Key 时不发请求。全量 124 项测试通过。
- **真实上游冒烟（2026-12-27，用户自备 Key）。** 经管理 API 与 MCP Streamable HTTP 顺序执行 5 个真实请求，全部成功且只访问 `https://api.keenable.ai`（无 `/public` 免 Key 路径）：key_test（`search.pro`，1 credit）；`web_search` Keenable 主搜索（无综合答案的摘录组装，未调 LLM）；`web_search + extra_sources=3`（主搜索 Keenable 被排除，补充来源由 Tavily 轮换后补足）；`web_search + extra_sources=3`（Keenable 作为补充候选一次成功）；`web_fetch`（`fetch.live` 实时 Markdown，进入 artifact 与分页）。用量与组织级余额按响应记录：组织余额 399.996 → 399.972 USD（每次搜索/抓取 0.004 USD）。冒烟后已恢复原配置。
- **冒烟附带观察。** Tavily 池大量既有无效 Key 在轮换中返回 401（与本地管理台截图一致），与 Keenable 接入无关，不影响本计划验收。用户已在本地手动验证 Key 测试与路由开关；Billing Beta 真实同步在本冒烟中通过 quota-sync 验证。
