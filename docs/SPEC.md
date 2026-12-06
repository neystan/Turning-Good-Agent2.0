# 规格

本文写 TGA 现在的产品行为：命令、数据目录、模型配置、前后端协议、CLI，以及已经接受的边界。它是开发依据，改产品行为时同步改本文。代码怎么组织见 [ARCHITECTURE.md](./ARCHITECTURE.md)，取舍的理由见 [DECISIONS.md](./DECISIONS.md)，进度和待办见 [STATUS.md](./STATUS.md)。

## 1. 概述

目前完成的是阶段 A-1（最小闭环）：后端 `tga serve` 常驻在开发者自己的电脑上，开发者在命令行客户端 `tga cli` 里和一个模型连续对话。CLI 断线重连、后端重启（包括崩溃）后，对话内容不丢，没答完的回答会接着答完。

- 内核是 pi-durable 1.5.0：对话、排队、中止、自动压缩和重启后接着做，都由它完成。设置（重试、压缩、进度提交间隔等）全部用它的默认值。
- 只有一个对话，就是 pi-durable 的根对话（编号 1）。
- 没有任何工具，模型只能对话；不设系统提示。
- 没有斜杠命令，以 `/` 开头的输入也当普通消息发送。
- 命令：`tga serve` 启动后端，`tga cli` 打开命令行客户端。不带子命令或带 `--help` 时显示帮助；不认识的子命令显示帮助，退出码 1。

## 2. 数据目录

```
~/.tgagent/
├─ server/                后端的数据（上云后只在服务器上）
│  ├─ tga.db              所有对话（pi-durable 的 SQLite 存储）
│  ├─ tga.db-wal、-shm    SQLite 自动生成的辅助文件
│  ├─ server.lock         单实例锁
│  ├─ models.json         模型和密钥，由开发者手写（第 4 节）
│  └─ token               访问令牌
└─ cli/                   CLI 的数据（上云后在开发者的电脑上）
   └─ config.json         { "server": "ws://127.0.0.1:7420", "token": "…", "currentConversation": 1 }
```

- Windows 上是 `C:\Users\<用户名>\.tgagent\`。`tga serve --data <目录>` 只替换 `server/` 这一层；CLI 固定用 `~/.tgagent/cli/`。
- 不写日志文件，日志直接打印到后端的终端。
- `token` 和 `config.json` 用 0o600 权限写入（Windows 上不起作用，上云后在 Linux 上生效）。
- 迁移或重置：先停后端，再复制或删除整个 `server/`。后端运行时不要单独复制 `tga.db`。
- 数据目录必须在本地磁盘上，网络盘上的文件锁不可靠。

## 3. 后端（tga serve）

### 3.1 命令

`tga serve [--data <目录>] [--port <端口>]`：数据目录默认 `~/.tgagent/server`，端口默认 7420，只监听 127.0.0.1。

- 不认识的选项、多余的参数、端口不是 0 到 65535 的整数时，打印原因和用法，退出码 1；`--help` 打印用法，退出码 0。相对路径的数据目录按当前目录转成绝对路径。
- 启动成功后打印"已启动"、数据目录、地址（`ws://127.0.0.1:<端口>`）和根对话的模型（`厂商/模型`）。
- 预料之中的启动失败（数据目录被占用、models.json 有问题、端口被占用）只打印说明，其他异常打印调用栈，退出码都是 1。

### 3.2 启动顺序

1. 确定数据目录，不存在就创建。
2. 加单实例锁（3.3）。
3. 准备令牌（3.4）。
4. 读取并校验 models.json（第 4 节）。
5. 打开 tga.db 和 pi-durable，接着做上次没做完的工作（比如没答完的回答）。
6. 确保根对话存在（3.5）。
7. 开始监听，打印启动信息。

任何一步失败，都先释放已经拿到的资源，再退出。

### 3.3 单实例

- 一个数据目录同时只能有一个后端。第二个后端启动时打印"另一个后端正在使用这个数据目录：<路径>"，退出码 1。
- 锁按数据目录加，换一个数据目录就可以再起一个后端。
- 后端被强行结束时，锁立即释放，可以马上重新启动，不留需要手动清理的锁。
- 通过 `tga` 命令启动时，不出现 Node 加载 `node:sqlite` 的实验性功能警告。

### 3.4 令牌

- `<数据目录>/token` 不存在或去掉空白后为空时，生成 32 字节随机数（base64url）写入。文件内容就是令牌，读取时去掉首尾空白。
- 握手时按顺序检查：
  1. 请求头带 `Origin`（说明是浏览器里的网页发起的）→ 回 403，关闭。
  2. 没有 `Authorization: Bearer <令牌>`，或令牌不对 → 回 401，关闭。
  3. 通过 → 升级为 WebSocket。
- 比较令牌用 `timingSafeEqual`，长度不同直接判为不对。
- 令牌和密钥永远不写进日志和错误信息。
- 更换令牌：删掉 `token`，重启后端。

### 3.5 根对话

- 第一次启动时用默认模型（第 4 节）创建根对话。之后的启动直接用已有的根对话，它一直用创建时的模型，目前改不了。
- 如果之后从 models.json 删掉了这个模型或它的厂商，下一次回答会失败，失败原因显示在 CLI 的状态栏，后端照常运行。

### 3.6 网关

- 只提供 WebSocket，普通 HTTP 请求一律回 426。握手被拒时回一个没有内容的 HTTP 响应并关闭连接；后端正在关闭时回 503。
- 端口被占用时打印"端口 N 已被占用"，退出码 1。
- 客户端发来的单条消息超过 1 MiB（5.1）时，断开这个连接（关闭码 1009）。
- 心跳：每 30 秒检查一遍所有连接。上一轮的 ping 没有收到 pong 就断开；否则再发一次 ping。
- 每条消息按第 5 节解析和校验，交给对应的处理（3.7），恰好回一条 `result`。不是 JSON、拿不到 `id`、`type` 不认识、字段不对，都回 `bad_request`；拿不到 `id` 时，回应里的 `id` 为 `null`。一条坏消息不影响这个连接上的其他请求。
- 推送：每次推送都等交给网络后才继续。这期间 pi-durable 把新的变化合并起来，积压超过 1 万个操作就改成一次整体替换，所以客户端很慢时，后端也不会无限堆积。
- 连接断开时，停掉这个连接的所有 watch。

### 3.7 请求的处理

| 请求 | 做什么 |
|---|---|
| `watch` | 找对话，找不到回 `not_found`；这个连接已经在看这个对话（包括同时到达的两个 watch），回 `already_watching`。成功时先回 `result`（值为 `null`），再推送 `watch.value`，之后每批变化推送一条 `watch.ops`。watch 结束时，如果连接还在，推送 `watch.end`。 |
| `unwatch` | 没在看，回 `not_watching`；否则先让出位置（收到回应后可以马上重新 watch），再停掉 watch，回 `null`。`watch.end` 照常推送。 |
| `submit` | 找对话，把消息存进对话，回 `{ submissionId }`。这只表示消息已经存下，不表示已经回答。`whenBusy` 省略时用 `steer`。同一对话里 `requestId` 相同的提交只存一次，返回已有的那一个。 |
| `abort` | 找对话，撤回排队的输入，中止当前的工作，等对话变成空闲才回 `null`；对话本来就空闲时直接成功。 |
| `entries` | 找对话，分页读取条目，回 `{ items, next }`。`cursor` 不是上一页给出的值时，回 `bad_request`（"/cursor：不是上一页给出的值"）。 |

处理时出的错按 5.5 转成错误码：后端正在关闭时出的错回 `unavailable`；不认识的错误回 `internal`，详情只打印到后端日志。

### 3.8 关闭

收到 Ctrl+C（SIGINT）或 SIGTERM 时：

1. 停止接受新连接；之后收到的请求回 `unavailable`。
2. 关闭 pi-durable：所有 watch 以 `ended` 结束，并推送 `watch.end`；正在进行的模型请求被停下。正常关闭不算崩溃：已生成的部分保留为一条被中断的回答，下次启动时重新发送这个请求。
3. 等正在处理的请求回完、`watch.end` 推送完，关闭所有连接（关闭码 1001），释放单实例锁，退出码 0。这一步最多等 5 秒：客户端不读数据时（比如那台电脑睡眠了），发给它的推送一直交不出去，到时强行断开剩下的所有连接。

关闭过程中再按一次 Ctrl+C，立即退出，退出码 1。关闭开始和完成时各打印一行日志（"正在关闭""已关闭"）。

存储出错时（pi-durable 报告 `storage_failed`，比如磁盘满），pi-durable 已经自己关闭，之后所有调用都会失败。这时后端打印一行说明，照上面的步骤断开连接、释放锁，退出码 1。由开发者（上云后由 systemd）重新启动，pi-durable 从已提交的状态恢复。关闭期间收到的请求回 `unavailable`，CLI 留着这条消息，重连后重发。

### 3.9 日志

只打印这几类：

- 启动信息：数据目录、地址、根对话的模型；
- 连接建立和断开，用连接序号区分；
- 错误；
- pi-durable 的后台报告（任务出错、存储出错等）：种类、相关的任务和对话、错误。

永远不打印令牌、密钥和对话内容。启动信息之后的每行日志前面加上本地时间，例如 `[23:49:27] 连接 #1 已建立`。

## 4. 模型配置（models.json）

格式沿用 pi 官方的 models.json，只支持下面这些字段；出现其他字段就拒绝启动，并列出支持的字段。

```json
{
  "providers": {
    "deepseek": { "apiKey": "sk-..." },
    "my-proxy": {
      "baseUrl": "https://proxy.example.com/v1",
      "apiKey": "...",
      "api": "openai-completions",
      "models": [{ "id": "model-a", "contextWindow": 128000 }]
    }
  }
}
```

- `providers` 至少有一个厂商，键就是厂商 ID。
- 厂商 ID 是 pi-ai 1.5.0 的内置厂商时，只能写 `apiKey`。需要额外设置的内置厂商（Azure、Bedrock、Vertex 等）不支持。
- 其他厂商：`baseUrl`、`apiKey`、`models` 必填；`api` 可省略，默认 `openai-completions`，目前也只支持它。
- `models` 的每一项：
  - `id` 必填；
  - `name`、`reasoning`、`input`（`text`、`image`）、`contextWindow`、`maxTokens` 可选，默认依次为同 `id`、`false`、`["text"]`、128000、16384（和 pi-coding-agent 1.5.0 一致）；
  - 费用记为 0；
  - `contextWindow`、`maxTokens` 必须是正整数。
- `apiKey` 必须是非空字符串，按字面使用。不读环境变量，也不支持 pi 官方的"环境变量名"和"!命令"写法。
- 默认模型只在第一次创建根对话时用，取文件里的第一个厂商：
  - 其他厂商：取它 `models` 的第一项；
  - 内置厂商：取 pi-ai 内置目录里这个厂商的第一个对话模型（DeepSeek 目前是 `deepseek-flash`）。目录里没有对话模型时（比如 radius），拒绝启动。
- 只在启动时读一次，改了要重启后端才生效。开头带 BOM 的文件也接受。
- 报错的格式：
  - 第一行是"models.json 有问题：<文件路径>"；
  - 然后每个问题一行，写成"字段位置：原因"，例如"/providers/deepseek/baseUrl：内置厂商只能写 apiKey"，所有厂商的问题一次报出；
  - 最后附上支持的字段和正确格式的例子。
- 报错只说位置和原因，不带字段的值。JSON 语法错误只给行号和列号，因为原文可能带着出错位置附近的密钥。

## 5. 协议

### 5.1 总则

- 传输：一条 WebSocket 连接，每条消息是一个 JSON 文本帧，最多 1 MiB（按 UTF-8 字节算）。
- 三类消息：
  - 请求：CLI → 后端，带 `id`；
  - 回应：后端 → CLI，`type` 为 `result`，用 `id` 和请求配对；
  - 推送：后端 → CLI，不对应任何请求。
- 后端不记"当前对话"，每个请求自己带 `conversationId`。
- 回应和推送的内容是 pi-durable 自己的类型：对话视图、条目、chord 的增量操作。
- 不做版本协商，CLI 和后端必须出自同一份代码；不压缩增量。

### 5.2 请求

```ts
type Request =
  | { type: "watch"; id: string; conversationId: number; from?: number }
  | { type: "unwatch"; id: string; conversationId: number }
  | {
      type: "submit";
      id: string;
      conversationId: number;
      requestId: string;
      text: string;
      whenBusy?: "steer" | "followUp";
    }
  | { type: "abort"; id: string; conversationId: number }
  | {
      type: "entries";
      id: string;
      conversationId: number;
      query: { minEntryId?: number; maxEntryId?: number; order?: "ascending" | "descending" };
      limit: number;
      cursor?: Record<string, unknown>;
    };
```

- `id`：非空字符串，同一连接内不重复。CLI 用递增的数字转成字符串。
- `conversationId`、`from`、`minEntryId`、`maxEntryId`：正整数。`from` 是条目编号，表示从这一条开始看。
- `requestId`：非空字符串，CLI 用 `crypto.randomUUID()` 生成；重发同一条消息时不变。
- `text`：非空字符串。
- `limit`：1 到 200 的整数。`order` 默认 `descending`。`cursor` 原样传回上一页回应里的 `next`。
- 出现其他字段就拒绝。

### 5.3 回应

```ts
type Result =
  | { type: "result"; id: string | null; ok: true; value: unknown }
  | { type: "result"; id: string | null; ok: false; error: { code: ErrorCode; message: string } };
```

成功时的 `value`：`watch`、`unwatch`、`abort` 为 `null`；`submit` 为 `{ submissionId: number }`；`entries` 为 `{ items: EntryRecord[]; next?: Cursor }`。

### 5.4 推送

```ts
type Push =
  | { type: "watch.value"; conversationId: number; value: ConversationView }
  | { type: "watch.ops"; conversationId: number; ops: Op[] }
  | {
      type: "watch.end";
      conversationId: number;
      reason: "stopped" | "aborted" | "ended" | "listener_error" | "failed";
    };
```

- `watch.value`：watch 成功后推送一次，内容是 pi-durable 的对话视图，包括三部分：
  - 最近的条目窗口 `entries`：起初是最近 50 条，超过 100 条时裁回 50 条；
  - 窗口前一条的编号 `before`；
  - 状态文档 `docs`：`pi.live`、`pi.inbox`、`pi.usage`、`pi.agent`、`pi.provider`。
- `watch.ops`：chord 的增量操作，客户端用 `applyImmutable(view, ops)` 更新本地视图。积压过多时，pi-durable 会改发一条整体替换 `[["r", view]]`，同样当增量处理。
- `watch.end`：这个 watch 结束了，`reason` 来自 pi-durable 的 WatchEnd。

### 5.5 错误码

| 错误码 | 含义 |
|---|---|
| `bad_request` | 不是 JSON、拿不到 `id`、`type` 不认识、字段不对 |
| `not_found` | 没有这个对话 |
| `already_watching` | 这个连接已经在看这个对话 |
| `not_watching` | 这个连接没在看这个对话 |
| `unavailable` | 后端正在关闭 |
| `internal` | 其他错误，详情只写后端日志 |

`message` 是给人看的中文说明，不含令牌、密钥和对话内容。校验失败时写成"字段位置：原因"，例如"/text：缺少这个字段"；几处错误用"；"隔开，只说位置和原因，不带字段的值。

### 5.6 顺序与边界

- 同一连接上的消息按发送顺序到达。
- `watch` 的顺序固定：先 `result`，再 `watch.value`，之后才有 `watch.ops`。
- `submit` 的 `result`，和"这条消息出现在视图里"的那次 `watch.ops`，谁先到都有可能，客户端两种顺序都要能处理。
- 断线期间的推送不保存、不补发。重连后重新 watch，拿到当前状态，漏掉的条目用 `entries` 补齐。

## 6. CLI（tga cli）

### 6.1 启动

1. 读 `~/.tgagent/cli/config.json`（6.2）。不存在就用默认值创建：`{ "server": "ws://127.0.0.1:7420", "currentConversation": 1 }`。
2. 配置里没有 `token` 时，从本机的 `~/.tgagent/server/token` 复制进配置。那个文件也不存在（或去掉空白后为空）时，提示"先在这台电脑上启动一次 tga serve"并退出。
3. 不在终端里运行（标准输入或输出不是终端）时，提示"tga cli 需要在终端里运行"并退出。
4. 打开界面，状态栏显示"连接中"。
5. 连接后端（6.3），订阅 `currentConversation`，显示最近的消息，等待输入。

读配置出错时只打印说明，不打印调用栈，退出码 1。参数不对时打印原因和用法，退出码 1。`tga cli --help` 显示用法和按键。

### 6.2 config.json

- 字段：
  - `server`：以 `ws://` 或 `wss://` 开头，能解析成地址，不带 `#`；
  - `token`：可省略，省略时按 6.1 第 2 条复制；
  - `currentConversation`：正整数。
- 出现其他字段就报错。
- 写错时给出文件路径、具体问题（"字段位置：原因"）和正确格式，不带字段的值；JSON 语法错误只给行号和列号。
- 开头带 BOM 的文件也接受。用 0o600 权限写入。

### 6.3 连接与同步

- **握手**：请求头带 `Authorization: Bearer <令牌>`，不带 `Origin`。
  - 被拒（401 或 403）：停止重试，提示"令牌被拒绝：删掉 cli/config.json 里的 token，再重新打开 tga cli"。
  - 连不上（比如后端没启动）：按重连规则重试。
- **请求和回应配对**：每个请求一个 `id`，收到同一 `id` 的 `result` 才算结束。连接断开时，还没收到回应的请求一律按"连接断开"失败。
- **断线判断**：超过约 45 秒没收到 ping，或者连接被关闭，都算断线。从发起连接就开始计时，握手卡住也算断线。
- **重连**：间隔依次为 1、2、4、8、16、30 秒，之后一直是 30 秒；订阅成功后重置为 1 秒。
- **订阅失败**（比如后端正在关闭）：显示"订阅对话失败：原因"，断开后按重连间隔重试。收到看不懂的消息（不是合法 JSON）也断开重连。
- **本地视图**：收到 `watch.value` 就保存下来，收到 `watch.ops` 就用 `applyImmutable` 更新。每次更新后交给 pi-durable 的 `ConversationTranscript`，得到要显示的列表。
- **补缺口**：列表里的 `gap`（断线、卡顿留下的缺口）立即用 `entries` 补齐，一次一页，补到没有缺口为止。`earlier`（上面还有更早的历史）目前忽略，不提供往上翻看。本地还没有任何条目时，重连拿到的是最新的一段，前面的部分算 `earlier`，不算缺口。
- **重连后的顺序**：
  1. 重新握手；
  2. 发 `watch`，`from` 取 `ConversationTranscript.resume`，为空时不带 `from`；
  3. 收到 `watch.value` 后补缺口；
  4. 按输入顺序重发"未确认"的消息（`requestId` 不变）；
  5. 再发"等待发送"的消息。

  订阅成功就开始发送，和第 3 步的补缺口互不等待。
- **watch.end**：CLI 不发 `unwatch`，退出时直接断开，后端会停掉这个连接的 watch。所以收到 `watch.end` 一律当作连接出了问题：主动断开，走重连流程。
- **关闭**：主动关闭连接时，最多等后端回应 1 秒，超时直接断开，退出 CLI 不会因为后端没回应而卡住。
- **中止**：已连接时发 `abort`；没连上时不发，显示"没有连上后端，无法中止"。失败时显示原因。
- **失败原因**：订阅、发送、中止失败和令牌被拒绝的原因交给界面显示；之后再有请求成功时清除。

### 6.4 消息状态

- 回车后先检查大小：文字按 JSON 转义后的 UTF-8 字节数，超过 1 MiB 减 1 KiB（给请求的其余字段留出余量）时不发送。文字按粘贴的方式放回输入框（长文字显示成 `[paste #1 …]` 标记），状态栏显示"消息太长"。
- 大小没问题时生成 `requestId`，消息进入待发列表：
  - 已连接：发出 `submit`，状态为"未确认"；
  - 未连接：状态为"等待发送"。
- 逐条发送：前一条收到回应后才发下一条，保证对话里的顺序和输入顺序一致。所以前面还有消息没收到回应时，新输入的消息先是"等待发送"。
- 收到 `ok`：从待发列表移除，之后显示视图里的正式内容。对话忙时，消息先出现在收件箱（`pi.inbox`）里，再成为正式条目。
- 收到错误：从待发列表移除，在状态栏显示原因。例外是 `unavailable`（后端正在关闭）：消息保持"未确认"，重连后重发。
- 断线："未确认"的消息保持原状，重连后重发。
- 退出 CLI：待发列表直接丢弃，不提示。

### 6.5 界面

- 用 pi-tui 的主屏模式，保留终端原有的滚动记录。启动时显示 watch 窗口里的最近消息。
- 从上到下依次是：对话内容、正在生成的回答、排队和待发的消息、状态栏、输入框，各块之间空一行。缺口和"更早的历史"不显示。
- 颜色只用终端调色板里的 16 色，跟着终端的深色或浅色主题走。各种内容的显示：

| 内容 | 显示 |
|---|---|
| `pi.user` | 用户的消息：第一行前面是彩色的"›"，换行和折行后对齐缩进；原样显示，不按 Markdown 渲染；图片显示成"[图片]" |
| `pi.assistant` | 用 Markdown 渲染回答；思考内容用灰色斜体显示在回答上方，中间空一行；`stopReason` 是 `aborted`、`error` 或 `length` 时，末尾加一句灰色说明（已中断、出错原因、被截断） |
| `pi.compaction` | 一行"已压缩较早的内容" |
| `pi.system`、`pi.reset` | 一行灰色提示："系统提示已更新""开始了新的上下文" |
| 其他种类 | 一行灰色的种类名（没有工具，正常不会出现） |
| `pi.live` 里正在生成的回答 | 和正式的回答显示方式相同，跟着更新；回答完成后换成正式条目 |
| `pi.inbox` 里的消息 | 灰色，标"排队中"；直接写入条目的提交（`write`）不是用户消息，不显示 |
| 待发列表里的消息 | 灰色，标"等待发送" |

- 状态栏：
  - 第一行灰色，依次是：
    - 连接状态：已连接、连接中、重连中、连接被拒绝；
    - 忙闲：`pi.live` 里有正在进行的 run 就是"回答中"，否则"空闲"；
    - 排队数：来自 `pi.inbox`，只算用户消息，没有排队时不显示；
    - 当前模型：来自 `pi.agent`。
  - 有失败原因时另起一行，用红色显示。依次取：连接层的失败（令牌被拒，订阅、发送、中止失败，消息太长）；`pi.live` 里正在等待重试的模型请求；`runFailure`，用户自己中止的不算。
- 按键：
  - 回车发送，空输入不发；
  - Ctrl+J 换行，终端支持的话 Shift+回车也可以；
  - 输入框为空时，↑↓ 翻看发过的消息；
  - Esc 发 `abort`；
  - Ctrl+C 退出 CLI，后端不受影响，没答完的回答照常答完。

  支持 Kitty 键盘协议的终端会报告按键松开，这类事件跳过，一次按键只算一次。
- 退出：先读掉还没处理的输入、恢复终端，再关闭连接（最多等 1 秒），然后直接结束进程。

## 7. 关键流程

1. **发消息到看到回答**：
   1. 回车，CLI 发 `submit`；后端把消息存进 tga.db（对话空闲时开始一次 run），回 `result`。
   2. 模型流式返回，pi-durable 最多每 100 毫秒把新内容提交到 `pi.live`；后端推送 `watch.ops`，CLI 更新正在生成的回答。
   3. 回答完成，pi-durable 写入 `pi.assistant` 条目；CLI 把正在生成的回答换成正式消息。
2. **忙时再发一条**：`submit`（`whenBusy: "steer"`）→ 消息进入 `pi.inbox`，界面显示"排队中" → 当前这段回答生成完后，模型紧接着回答它，中间对话不空闲。没有工具时，回答结束是唯一的衔接点：pi-durable 在这里先结算当前 run 的输入，再用排队的消息开始下一个 run，两件事在同一次提交里完成。所以这条消息不是并入当前 run，而是开始下一个 run。
3. **中止**：Esc → `abort` → 后端撤回排队的消息、中止当前工作、等对话空闲 → `result` → 状态栏回到空闲。已生成的部分保留为一条被中断的回答。
4. **断线重连**：见 6.3。
5. **后端重启或崩溃**：
   1. 后端停下，CLI 断线后按间隔重试。
   2. 后端重新启动，pi-durable 接着做没做完的工作：
      - 崩溃：中断的模型请求算一次失败，等重试间隔后重新请求模型；已生成的部分保留为被中断的条目（崩溃发生在开始后约 1 秒内时，可能没有这一条）。
      - 正常关闭：已生成的部分保留为一条被中断的回答，重启后直接重新发送这个请求。
   3. CLI 重连成功，看到回答接着出来。重新生成的内容可能和中断前不同。
6. **更换令牌**：删掉 `server/token` → 重启后端 → CLI 重连时被拒 → 提示删掉 config.json 里的 token → 重新打开 CLI，自动复制新令牌。

## 8. 边界与已接受的风险

| 项 | 说明 |
|---|---|
| 只在本机 | 只监听 127.0.0.1，连接不加密（`ws://`）；上云时改用 `wss://` |
| 令牌 | 明文存在两个文件里，只靠文件权限保护 |
| 密钥 | 没有工具，模型读不到 models.json；有了读文件和 bash 工具之后才有这个风险（STATUS 等待决定第 3 条） |
| 平台 | 只在 Windows 上验证过，Linux 上的完整验证放到上云前 |
| 断电 | SQLite 用 WAL 和 `synchronous=NORMAL`，断电可能丢失最新一两次提交 |
| 进程崩溃 | 已提交的不丢；流式输出最多丢最后约 1 秒 |
| 未发出的消息 | 只在 CLI 内存里，退出时直接丢弃 |
| 断线期间的流式输出 | 不重放，重连后直接看到当前状态 |
| 崩溃后重新生成 | 重新生成的回答可能和中断前不同 |
| 协议版本 | 不做协商，CLI 和后端必须出自同一份代码 |
| 更早的历史 | 界面不提供往上翻看 |
| 长时间开着的 CLI | 显示过的条目都留在内存和界面里，开得越久越多；重开 CLI 回到最近一段 |
| 模型 | 根对话的模型建好后改不了；models.json 只支持第 4 节的字段，自定义厂商只支持 `openai-completions` |
