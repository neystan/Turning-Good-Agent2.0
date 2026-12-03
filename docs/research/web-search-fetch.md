# 网页搜索与网页抓取调研

调研目的：TGA 阶段 A 的六个工具里有网页搜索和网页抓取，开发者希望用免费方案。本文整理可选方案的事实，供讨论时选择。本文只记录事实，不包含 TGA 的设计决定；涉及 TGA 的内容集中在第 8 节，只列问题。

范围：

- pi 生态里现成的搜索、抓取工具。
- 搜索：自建（SearXNG）、免密钥抓取搜索结果页、Exa 的公开 MCP、有免费额度的搜索 API、国内的搜索 API、模型厂商自带的搜索。
- 抓取：自己实现（下载、提取正文、转 Markdown）、Jina Reader 等服务。
- Claude Code、OpenCode、Gemini CLI 的做法。
- 中国社区的免费做法：Cherry Studio、LobeChat、AstrBot、open-webSearch。
- 这些服务在中国大陆能否访问。

方法：以官方页面（价格页、文档、README）为准；第三方资料只用来找线索，用到时会注明。官方页面没读到的也会注明。价格和额度经常变动，使用前以官方页面为准。调研时间 2026-12-03。

> 状态：初稿，待开发者审阅。

---

## 1. 速览

| 方案 | 用途 | 免费程度 | 主要限制 |
|---|---|---|---|
| SearXNG（自建） | 搜索 | 软件免费，需要自己的服务器 | 上游搜索引擎会把它当成机器人，返回验证码或封锁 |
| open-webSearch（自建，抓取 Bing、百度、搜狗等的结果页） | 搜索、抓取 | 免费，不需要密钥 | 依赖对方网页结构；README 写明仅供个人使用 |
| 抓取 DuckDuckGo 的结果页 | 搜索 | 免费，不需要密钥 | 不是官方接口，会被限流；DuckDuckGo 在中国大陆被封锁 |
| Exa 公开 MCP | 搜索、抓取 | 不需要密钥，但有速率限制 | 限额没有公开；要用 MCP 协议连接 |
| Tavily | 搜索、抓取 | 每月 1,000 credits，不需要信用卡 | 当月用完就停 |
| Brave Search API | 搜索 | 每月 $5 额度，约 1,000 次 | 订阅需要信用卡 |
| Jina 搜索（s.jina.ai） | 搜索 | 新 key 赠 1,000 万 token，约 1,000 次 | 必须有 key；页面没说额度会不会重置 |
| Google Custom Search JSON API | 搜索 | 每天 100 次 | 不对新用户开放，2027-01-01 停止服务 |
| DeepSeek 自带的搜索和读网页 | 搜索、抓取 | 不按次收费，只算 token | 只在用 DeepSeek 模型时可用；pi-ai 不支持 |
| 国内搜索 API（DeepSeek、智谱、火山引擎、阿里云） | 搜索 | 收费，每千次 5 到 56 元 | 官方页面没写免费额度 |
| 自己实现抓取 | 抓取 | 免费 | 不执行 JavaScript |
| Jina Reader（r.jina.ai） | 抓取 | 不带 key 免费，每分钟 20 次 | 网页内容经过 Jina 的服务器；有中国大陆备用域名 |

---

## 2. pi 生态

- pi 官方仓库（v1.5.0 和目前最新的 v1.7.0）没有网页搜索或抓取工具，pi-durable 自带的工具里也没有。
- pi.dev 上有社区写的扩展。它们是按 pi coding agent 的扩展接口写的，不能直接装进 pi-durable，要用就得移植或参考。下表依据 pi.dev 上的包页面，内容由各包作者撰写：

| 包 | 搜索 | 抓取 | 其他 |
|---|---|---|---|
| pi-web-access | 支持约 50 个后端。没配密钥时默认走 Exa 的公开 MCP，也能用自建的 SearXNG、DuckDuckGo 页面等 | 普通 HTTP 下载，用 Readability 提取正文；被拦截时退到 Firecrawl、Crawl4AI、Jina Reader 等 | MIT；pi.dev 上同类包里下载量最多；也能作为独立的 MCP 服务器运行（`npx -y pi-web-access`，需要 Node 22.19 以上），但这时有部分功能用不了 |
| pi-web-extension | 只有免密钥方式：先抓 Brave 搜索的网页，失败再抓 DuckDuckGo 的 HTML 页面 | 去掉非正文元素，用 Turndown 转成 Markdown，存进临时文件，让 agent 分段读 | MIT；代码很小（约 22 KB） |
| pi-web-search-and-fetch | 只有 Exa；默认用 Exa 的公开 MCP，不需要密钥 | 转成 Markdown，默认最多 5,000 字符；README 没写具体实现 | MIT |

---

## 3. 搜索

### 3.1 自建 SearXNG

SearXNG 是开源的元搜索引擎：它把查询转发给上游搜索引擎，再把结果合并返回。文档说它支持 261 个引擎，默认启用 80 个。

- **调用**：`/search` 支持 GET 和 POST，参数包括 `q`（必填）、`categories`、`language`、`pageno`、`time_range`、`format`、`safesearch`。
- **JSON 输出**：要在 `settings.yml` 的 `search` 段打开对应格式，否则请求返回 403。文档提醒很多公开实例都关了这些格式，所以一般要自己部署。
- **部署**：官方推荐用 Docker Compose，包括 SearXNG 本身和一个 Valkey 数据库；镜像是 `docker.io/searxng/searxng`。
- **上游封锁**：文档的原话是，SearXNG 转发的请求会被当成机器人，"receives a CAPTCHA or is blocked by the search engine"。文档里的限流器（limiter，需要 Valkey）是用来限制访问本实例的可疑请求的，解决不了上游封锁。
- **国内引擎**：引擎列表里有 baidu、sogou、360search、quark。从页面上看不出它们是否默认启用。Cherry Studio 的文档给了在中国大陆使用的配置方法（见 6 节）。

### 3.2 抓取搜索结果页

不通过官方接口，直接下载搜索引擎的结果页再解析。

- **open-webSearch**（开源项目，Apache-2.0）：抓取多个引擎的结果页，包括 Bing（默认）、百度、搜狗、CSDN、掘金、DuckDuckGo、Brave 等，README 写明不需要 API key。详见 6 节。
- **pi-web-extension**：先抓 Brave 搜索的网页，失败再抓 DuckDuckGo（见第 2 节）。
- **DuckDuckGo**：官方 API 页面这次没读到（返回了 202 空页面）。下面几条来自第三方资料，只看了搜索结果摘要，没有逐页核对：
  - DuckDuckGo 没有公开的网页搜索 API，官方的 Instant Answer API 不返回网页结果；
  - 常见做法是抓 `html.duckduckgo.com` 或 `lite.duckduckgo.com` 的页面再解析，Python 的 ddgs 库（原名 duckduckgo_search）就是这样做的；
  - 请求多了会被限流，返回 202 是常见的信号。
- **共同的问题**：依赖对方的网页结构，对方一改版就可能失效；请求太频繁会被临时封锁。是否符合对方的服务条款，需要自己核实。open-webSearch 的 README 写明"仅供个人使用"，并要求遵守各引擎的服务条款。
- DuckDuckGo 在中国大陆被封锁（见 7 节）。

### 3.3 Exa 的公开 MCP

依据 Exa MCP 服务器的官方 README：

- 托管地址是 `https://mcp.exa.ai/mcp`，原话是 "works anonymously with rate limits"，也就是不用密钥也能用，但有速率限制。
- 默认提供两个工具：`web_search_exa`（搜索，返回整理好的内容）和 `web_fetch_exa`（把一个或多个网页读成 Markdown）。
- 用 OAuth 或 API key 可以提高限额。
- README 没写的：限额的具体数字、能否用于正式产品、数据保留政策。Exa 官网的价格页和计费页这次连接失败，没有读到。
- 它是 MCP 服务（streamable HTTP），要用 MCP 客户端连接，比如 pi-mcp。
- pi-web-access、pi-web-search-and-fetch 在没配密钥时默认都用它；Cherry Studio 也把它设为默认的搜索服务（见 6 节）。

### 3.4 有免费额度的搜索 API

| 服务 | 免费额度 | 条件 | 超出后 |
|---|---|---|---|
| Tavily | 每月 1,000 credits。basic 搜索每次 1 credit，advanced 每次 2；Extract（抓取）basic 每成功 5 个网页 1 credit | 不需要信用卡；每月 1 号重置；用完就停，直到重置或升级 | 按量 $0.008/credit |
| Brave Search API | 每月 $5 免费额度。Search 计划 $5/1,000 次，所以每月约 1,000 次；上限每秒 50 次 | 页面写明订阅需要信用卡。据页面 FAQ（来自页面摘要，不是原文），要保存搜索结果需要定制计划 | $5/1,000 次 |
| Jina 搜索（s.jina.ai） | 新 API key 带 1,000 万免费 token，每次搜索至少扣 10,000 token，最多约 1,000 次 | 没有 key 不能用；有 key 每分钟 100 次。页面没说免费 token 是一次性的还是会重置 | 购买 token |
| Google Custom Search JSON API | 每天 100 次 | 官方原话 "closed to new customers"；现有用户也只能用到 2027-01-01 | $5/1,000 次（仅现有用户） |

### 3.5 国内的搜索 API

都不免费，列在这里供服务器放在国内时参考。这几家的官方页面都没写免费额度。

| 服务 | 价格 | 说明 |
|---|---|---|
| DeepSeek Search API（`POST /v1/tools/search`） | 每千次 5 元（$0.75） | 每个账户每秒 100 次；只对返回 200 且有结果的请求收费 |
| 智谱 Web Search API | 基础版 search_std 0.01 元/次；高级版 search_pro 0.03 元/次；搜狗、夸克引擎 0.05 元/次 | 文档里没写免费额度；价格页是动态页面，没读到 |
| 火山引擎 豆包搜索 | 按量 0.02 元/次；包月套餐如 5.9 元 1,000 次（每天最多 50 次） | 有新闻报道说每月有 500 次免费，官方计费页上没有找到 |
| 阿里云 信息查询服务（IQS）联网搜索 | 每千次 8 到 56 元，国内版 Lite 最便宜，8 元 | — |

百度只找到新闻报道的价格，没找到官方价格页，所以没有列入。

### 3.6 模型厂商自带的搜索

以 DeepSeek 为例（依据 DeepSeek 官方文档）：

- 在 Chat Completions、Responses、Messages 三种接口里，都可以声明服务端工具 `deepseek_web_search`（搜索）和 `deepseek_read_url`（读网页）。工具在 DeepSeek 的服务器上执行。在 Chat Completions 里，调用记录放在 `message.server_tool_calls` 这个扩展字段中。
- **计费**：官方价格页写明，从北京时间 2026-11-18 12:00 起，调用模型时触发的服务端搜索和抓取不再按次收费，返回的内容并入上下文，按 token 计费。
- **适用模型**：指南写的是用 `deepseek-flash`，没写 `deepseek-v4-pro` 支不支持。`tool_choice` 不能指定这两个工具，否则返回 400。
- **pi-ai 不支持**：pi-ai 1.5.0 的源码里没有处理这类服务端工具的代码（搜不到 `server_tool_calls`、`deepseek_web_search`）；1.7.0 的 Chat Completions 实现和 DeepSeek 厂商代码里也没有，更新记录里也没提到。所以通过 pi-ai 调用时用不上这个功能。
- 这类搜索只在用这一家的模型时可用。

其他产品的例子：Claude Code 的 WebSearch 用 Anthropic 自己的搜索后端，Gemini CLI 的 google_web_search 用 Gemini API 的 Google 搜索（见第 5 节）。

---

## 4. 抓取

### 4.1 自己实现

流程是：下载网页，提取正文，转成 Markdown。可用的开源库：

| 库 | 作用 | 许可 | 在 Node 里怎么用 |
|---|---|---|---|
| @mozilla/readability | 提取正文，Firefox 阅读模式用的就是它；输出 HTML | Apache-2.0 | 需要外部的 DOM 实现，README 的例子用 jsdom |
| turndown | 把 HTML 转成 Markdown | MIT | 直接传入 HTML 字符串 |
| defuddle | 提取正文，可以直接输出 Markdown（`markdown: true`）；自称 Readability 的替代品，是为 Obsidian Web Clipper 开发的 | MIT | 用 `defuddle/node`，配合 linkedom 或 jsdom。README 开头写着"仍在开发中"。本地提取不到内容时，`parseAsync()` 可能会去请求第三方接口，可以用 `useAsync: false` 关掉 |
| linkedom | 轻量的 DOM 实现 | ISC | README 说它不完全符合 DOM 标准，需要完全兼容时推荐用 jsdom |

- **安全**：Readability 的 README 强烈建议，处理不可信的网页时，用 DOMPurify 之类的库净化输出；还建议保持 jsdom 的默认设置，不运行脚本、不加载远程资源。
- **局限**：不执行 JavaScript，正文靠脚本渲染出来的网页拿不到内容。

### 4.2 Jina Reader

依据 Jina 官方页面：

- **用法**：请求 `https://r.jina.ai/<网址>`。默认用无头浏览器渲染页面，先执行 JavaScript 再提取正文，转成 Markdown。
- **速率**：不带 key 每分钟 20 次（按 IP 计算）；带免费 key 每分钟 500 次。页面 FAQ 里另有"免费 100 RPM"的说法，两处不一致。
- **缓存**：同一个网址 5 分钟内返回缓存。加 DNT 请求头可以要求不缓存、不记录。页面声明不用请求内容训练模型。
- **中国大陆备用域名**：据 LobeChat 的文档，`r.jinaai.cn` 和 `s.jinaai.cn` 是 Jina 的中国大陆备用域名，原话是 jina.ai 在大陆访问不了时有用，认证和接口行为不变。
- 网页内容会经过 Jina 的服务器。

### 4.3 其他

- Exa 公开 MCP 的 `web_fetch_exa`（见 3.3）。
- DeepSeek Fetch API（`POST /v1/tools/fetch`）：每千次 5 元，每秒 25 次，另外还有按域名的限速。`deepseek_read_url` 见 3.6。
- 火山引擎网页解析：0.003 元/次。
- 无头浏览器：LobeChat 的 browserless 抓取器、open-webSearch 可选的 Playwright 渲染（见 6 节）。
- pi-web-access 把 Firecrawl、Crawl4AI 当作被拦截网页的兜底（据 pi.dev 页面）。

---

## 5. 成熟产品的做法

| 产品 | 搜索 | 抓取 |
|---|---|---|
| Claude Code | 用 Anthropic 的搜索后端，不能更换，想用别家只能另接 MCP；只返回标题和网址 | 请求时优先要 Markdown。主模型不直接看网页全文，而是由另一个模型按问题读完后给出回答。同一网页缓存 15 分钟。跳转到其他域名时只返回新地址，由模型决定要不要再抓。拒绝 localhost 和不带点的主机名 |
| OpenCode | 都需要 API key：Exa、Firecrawl、Parallel、Tavily、TinyFish。第一次使用时让用户选择；某一家被限流或额度用完时，自动换一家 | 返回 markdown、text 或 html，默认 markdown；最多等 120 秒；只接受文本类内容；内容太长时截断，全文另存 |
| Gemini CLI | 用 Gemini API 的 Google 搜索，返回生成的摘要和来源 | 用 Gemini API 的 urlContext 读取；失败时在本机直接下载，并检查目标地址，拒绝内网、回环等地址 |

Claude Code 这一行来自官方页面的摘要部分，不是原文。

---

## 6. 中国社区的免费做法

| 项目 | 免费搜索 | 抓取 | 其他 |
|---|---|---|---|
| Cherry Studio（国内常用的桌面客户端） | 文档写明有两种免费方案：默认的 Exa 公开 MCP（"免密钥即用"）和自建 SearXNG。其余服务商（Tavily、博查、智谱等）都要各自的密钥 | 搜索只返回摘要，拼进提示词；要正文时，由单独的"网址抓取"服务从网址抓正文，默认用 Jina，也可以用内置的 Fetch（无需配置）。搜索结果默认 5 条，默认截断到 2,000 字符 | SearXNG 在大陆默认会选中 Google 等引擎，因为访问不了而失败；文档给的办法是只保留百度引擎。SearXNG 本身没有认证，文档要求务必用 Nginx 等反向代理加上 HTTP 基本认证 |
| LobeChat（可自部署的聊天应用） | 列出的搜索源里，只有 SearXNG 只需填实例地址，其余都要各自的 API key | 抓取器可以配多个，原话是配多个能提高成功率，系统按优先级尝试。内置的 naive 不需要 key；jina、browserless（无头浏览器）、firecrawl 等需要 key。每个网址失败默认重试 1 次 | 提供 `JINA_USE_CN_DOMAINS`，把 Jina 换成中国大陆备用域名（见 4.2） |
| AstrBot（QQ、微信等平台的聊天机器人框架） | 支持 9 种接入方式；只有 AnySearch 留空 key 时走匿名模式，有每日免费额度，其余都要 key。旧版的 default 搜索源已不再支持 | 由 Tavily、Firecrawl、Exa、DeepSeek 等服务按网址提取正文；要搜索还是要读网页，由模型决定 | 文档提醒：需要登录、有反爬限制、付费、靠脚本加载的网页可能取不到 |
| open-webSearch（开源项目，Apache-2.0） | 抓取多个引擎的结果页：Bing（默认）、百度、搜狗、CSDN、掘金、DuckDuckGo、Brave 等，不需要 API key | 通用网页抓取 `fetchWebContent`（默认最多 30,000 字符，可选用 Playwright 渲染），另有 CSDN、掘金、GitHub README 的专用抓取；README 提醒部分首页和靠 JavaScript 的页面可能取不到正文 | 可作为 MCP 服务器、命令行工具或本地 HTTP 服务运行，用 npx 或 Docker 部署；可以配置代理。README 写明：搜索太频繁会被引擎临时封锁，引擎改版可能失效，仅供个人使用 |

从这几个项目看到的共同做法：

- **免费搜索**主要有三种：Exa 公开 MCP、自建 SearXNG（在大陆改用百度等国内引擎）、直接抓取搜索引擎结果页（open-webSearch 这类工具）。
- **抓取**一般和搜索分开：搜索只给摘要，需要全文时再按网址单独抓。抓取先用普通下载提取正文，失败时换 Jina Reader 或无头浏览器；抓到的内容按长度截断。

---

## 7. 在中国大陆能否访问

依据维基百科"中国大陆被封锁网站列表"：

- Google 搜索：2014 年起完全封锁。
- DuckDuckGo：2014 年 9 月起封锁。
- Bing：没有封锁，访问会转到 cn.bing.com。
- Brave Search：列表里没有。

这个列表自称不完整，并标注"需要更新（2025 年 7 月）"。另外，Jina 提供了中国大陆备用域名（见 4.2），Cherry Studio 的文档说 SearXNG 默认选中的 Google 等引擎在大陆访问不了（见 6 节）。Tavily、Exa、Brave 的接口能否从国内服务器访问，国内的接口能否从海外服务器访问，都没有找到资料，需要在服务器上实测。

---

## 8. 与 TGA 相关的待讨论问题

1. 免费方案选哪一种，还是几种组合、按顺序兜底：Exa 公开 MCP、自建 SearXNG、open-webSearch 这类直接抓取结果页的工具？
2. 搜索出错或额度用完时，要不要自动换一家（OpenCode 的做法）？
3. Exa 公开 MCP 要通过 MCP 协议连接，而 MCP 排在阶段 B。如果阶段 A 要用它，是不是在内部先用 pi-mcp 连它？它没有公开限额，也没写能否用于正式产品，这能接受吗？
4. 自建 SearXNG 或 open-webSearch，都要在服务器上多部署、维护一个服务，还要应对上游封锁。能接受吗？
5. DeepSeek 自带的搜索不按次收费，但只对 DeepSeek 模型有效，而且 pi-ai 目前不支持。要不要考虑？
6. 抓取是只做"下载、提取正文、转 Markdown"（不执行 JavaScript），还是再加 Jina Reader 之类的兜底？网页内容经过第三方服务器，能不能接受？
7. 抓到的内容怎么交给模型：截断后直接放进上下文，存成文件让模型分段读，还是像 Claude Code 那样先让一个便宜的模型按问题读一遍？
8. 云服务器上的抓取工具，要不要像 Claude Code 和 Gemini CLI 那样拒绝内网和本机地址？这可以防止模型被网页里的指令诱导，去访问服务器内部的地址。
9. 服务器放在国内还是海外（之后讨论），会直接影响上面大部分选择。

---

## 9. 出处

pi 生态：

- pi 仓库 v1.5.0、v1.7.0 的文件列表和 pi-ai 源码（本地检查）
- https://pi.dev/packages/pi-web-access
- https://pi.dev/packages/pi-web-extension
- https://pi.dev/packages/pi-web-search-and-fetch

搜索：

- https://docs.searxng.org/dev/search_api.html
- https://docs.searxng.org/admin/installation-docker.html
- https://docs.searxng.org/admin/searx.limiter.html
- https://docs.searxng.org/user/configured_engines.html
- https://github.com/exa-labs/exa-mcp-server
- https://docs.tavily.com/documentation/api-credits
- https://www.tavily.com/pricing
- https://brave.com/search/api/
- https://api-dashboard.search.brave.com/app/plans
- https://jina.ai/reader
- https://jina.ai/en-US/api-dashboard/rate-limit/
- https://developers.google.com/custom-search/v1/overview
- https://api-docs.deepseek.com/quick_start/pricing
- https://api-docs.deepseek.com/guides/search/
- https://api-docs.deepseek.com/guides/web_tools/
- https://docs.bigmodel.cn/cn/guide/tools/web-search
- https://docs.volcengine.com/docs/networked-search/online-search-product-billing?lang=zh
- https://help.aliyun.com/zh/document_detail/2862023.html
- DuckDuckGo 的第三方资料（只看了搜索结果摘要）：https://iproyal.com/blog/duckduckgo-api/ 、https://crawlbase.com/scrape-duckduckgo 、https://pypi.org/project/duckduckgo_search

抓取：

- https://github.com/mozilla/readability
- https://github.com/mixmark-io/turndown
- https://github.com/kepano/defuddle
- https://github.com/WebReflection/linkedom

成熟产品：

- https://code.claude.com/docs/en/tools-reference
- https://opencode.ai/docs/tools
- https://opencode.ai/docs/websearch
- https://github.com/google-gemini/gemini-cli/blob/main/docs/tools/web-fetch.md
- https://github.com/google-gemini/gemini-cli/blob/main/docs/tools/web-search.md

中国社区：

- https://cherryai.com.cn/docs/zh-cn/pre-basic/websearch/
- https://cherryai.com.cn/docs/zh-cn/pre-basic/websearch/free-search/
- https://cherryai.com.cn/docs/zh-cn/pre-basic/websearch/searxng/
- https://lobehub.com/docs/self-hosting/advanced/online-search（读到的是页面摘要）
- https://docs.astrbot.app/use/websearch.html
- https://github.com/Aas-ee/open-webSearch

可访问性：

- https://en.wikipedia.org/wiki/List_of_websites_blocked_in_mainland_China
- https://en.wikipedia.org/wiki/DuckDuckGo
