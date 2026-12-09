# Agent Workbench：云端 Agent 助手工作台

在浏览器里使用 **Codex CLI**（`@openai/codex`）。可以新建多个会话，把任务交给助手，实时查看它的执行过程，查看和下载它产出的文件，再提出修改意见让它在同一上下文里继续。关掉页面、甚至重启容器后再回来，会话、过程记录和文件都还在。

```
Browser (vanilla JS)  ──REST + SSE──►  Node/Express server  ──spawn──►  codex exec --json  ──►  Model API (Responses)
   sessions / timeline / files            /data/sessions/<id>/          (cwd = session workspace)
```

## 快速开始

需要 Docker（含 compose）。

```bash
cp .env.example .env      # 填入平台提供的 MODEL_API_BASE_URL / MODEL_API_KEY / MODEL_NAME
docker compose up -d --build
# 浏览器打开 http://localhost:8080
```

| 变量 | 说明 |
|---|---|
| `MODEL_API_BASE_URL` | OpenAI Responses 兼容的地址，带 `/v1`，例如 `https://…/api/model/v1` |
| `MODEL_API_KEY` | API key。只通过环境变量传入，不写进镜像，也不写进任何配置文件 |
| `MODEL_NAME` | 模型名，默认 `linext-5.3-luna` |
| `PORT` | 宿主机端口，默认 8080，只绑定到 `127.0.0.1` |
| `TURN_TIMEOUT_MS` / `MAX_CONCURRENT` | 可选：单轮超时（默认 20 分钟）、同时运行的任务数上限（默认 3） |

健康检查：`curl localhost:8080/api/health`，会返回 CLI 版本、模型名、API 是否已配置。

## 使用方式

1. **新建会话**，描述任务，比如"写一个命令行小工具并带测试"或"分析我上传的数据写报告"。按 Ctrl+Enter 发送。
2. **查看进展**：时间线实时显示助手的说明、执行的每条命令（可以展开看输入和输出，✓/✗ 表示成功或失败）、计划、错误，以及每轮的耗时和 token 用量。
3. **查看和获取成果**：右侧是会话工作区的文件树，本轮新增或修改的文件会高亮。点文件名可以预览，也可以单独下载，或者把整个工作区打包成 `.zip` 下载。
4. **继续交流**：在同一会话里继续发消息，后端用 `codex exec resume <thread_id>` 接着之前的上下文工作。
5. **上传材料**：点"📎 上传材料"，文件会放进 `uploads/`（中文文件名也能保留），然后在消息里告诉助手怎么处理。
6. **多会话**：左侧可以随时切换会话，多个会话能同时运行（数量受 `MAX_CONCURRENT` 限制），每个会话的状态点实时更新。
7. **停止任务**：任务运行时可以点"停止任务"，已经写出的文件会保留。

## 设计与取舍

- **为什么选 Codex CLI**：考试网关只开放 OpenAI 格式的 `/v1/chat/completions` 和 `/v1/responses`，`/v1/messages` 返回 404，所以 Claude Code 不能直接接，得先写一层协议转换。Codex 原生走 Responses API，配一个自定义 `model_provider` 就能直接用，风险最小。
- **网关兼容适配**：网关只接受由客户端执行的 `function`/`custom` 工具，Codex 默认带的 `namespace:multi_agent_v1`（子 Agent）等工具会被拒绝（报错"仅支持客户端执行的 function/custom 工具"）。我用一个本地日志代理抓到了 Codex 实际发出的工具列表，然后在生成的 `config.toml` 里关掉了 `agents`、`goals`、`image_generation` 和 `web_search`。见 [`docker-entrypoint.sh`](docker-entrypoint.sh)。
- **调用方式**：每一轮都单独起一个 `codex exec --json` 子进程，cwd 设为该会话的工作区。stdout 是 JSONL，由 [`server/runner.js`](server/runner.js) 转成统一的事件（文本、工具调用、工具结果、计划、错误、结果），通过 SSE 推给浏览器。之所以每轮一个进程、而不是常驻进程，是因为这样崩溃、超时、取消都只影响这一轮，状态也更简单。多轮上下文靠 Codex 自己的 thread（`exec resume`）来接续。
- **持久化**：没有用数据库。每个会话一个目录：`session.json` 存元数据和每轮状态（原子写），`events.jsonl` 是只追加的事件日志，`workspace/` 是 Agent 的工作目录。Codex 自己的会话记录（`CODEX_HOME`）也放在同一个 volume `/data` 里，所以重启后 `resume` 照样可用。单用户场景下这样足够，排查问题时也可以直接打开文件看。
- **刷新页面后恢复，断线补发**：每条事件都有递增的 `seq`（即它在 `events.jsonl` 中的行号），SSE 以它作为 `id:` 发送。打开会话时，先取历史事件，再用 `?after=<最后一个 seq>` 订阅；浏览器自动重连时还会带上 `Last-Event-ID`。服务端先订阅、再回放日志里比这个 seq 新的事件、然后继续推实时事件，并按 seq 去重。所以"取完历史到订阅之间"和"断线期间"产生的事件都会补发，且只出现一次（`scripts/sse-test.js`）。状态类消息不回放，重连后前端会重新读一次当前状态。
- **异常处理**：
  - 同一会话已有任务在跑时再发消息，返回 409；全局并发超过上限返回 429，前端会提示原因。
  - **停止和超时会清理整棵进程树**：Agent 执行的命令可能比 Codex 活得更久（后台任务、`setsid`、双重 fork）。每一轮启动时，Codex 都带一个环境变量 `WORKBENCH_TURN=<turnId>`，所有子孙进程都会继承它。停止时扫描 `/proc`，按这个标记加上父子关系找出这一轮的全部进程，先 TERM 再 KILL，**确认全部退出后**才把状态记为 `cancelled`。正常结束时也会清理这一轮遗留的后台进程。完成判定改用 `exit` 事件，因为遗留子进程如果继承了 stdout 管道，`close` 事件会一直不触发，任务会永远停在"执行中"。容器用 `init: true`（tini）回收孤儿和僵尸进程（`scripts/cancel-test.sh`）。
  - CLI 非正常退出时，把 stderr 的最后几行显示给用户；模型或 API 报错（`turn.failed` / `error` 事件）原样展示。
  - 服务重启时，仍标记为 `running` 的轮次会改成 `interrupted` 并提示用户，用户可以直接发消息继续。
  - 如果 `resume` 找不到之前的 thread（比如数据卷被清空），自动退回到新的上下文，工作区文件保留。
  - 文件接口的路径处理：先按字面拦截 `../` 和绝对路径；工作区根目录必须是真实目录，并且解析后正好是启动时确定的位置；实际读写时**先 open（不跟随最后一级链接），再通过 `/proc/self/fd` 核对这个 fd 真正指向的位置**，之后只用这个 fd 读写，避免"检查完再按路径打开"之间被换掉。上传不截断地打开，核对 fd 之后才截断和写入。回归测试 `scripts/symlink-test.sh` 覆盖了符号链接、悬空链接、上传目标被替换成链接、工作区根目录被替换、目录反复切换的竞态。预览一律按纯文本返回，并带 `sandbox` CSP。
- **安全边界**：容器以非 root 用户（`node`）运行，Agent 用 `--dangerously-bypass-approvals-and-sandbox` 执行命令。这里把**容器当作沙箱**，因为 Codex 自带的 landlock/seccomp 沙箱在多数 Docker 环境里用不了。端口只绑定 `127.0.0.1`。key 只存在于进程环境变量中，Codex 通过 `env_key` 读取，`config.toml` 里不写 key。
- **Agent 行为约定**：[`agent/AGENTS.md`](agent/AGENTS.md) 会被复制到 `CODEX_HOME`，作为全局指令。内容包括：成果放到 `outputs/`、上传的材料在 `uploads/`、不向用户提问而是写明自己的假设、每轮结束时总结改了哪些文件。

## 已知限制

- 单用户，没有登录鉴权，只适合在本机或可信网络使用，不要直接暴露到公网。
- 输出不是逐字流式的：Codex `exec --json` 在每个 item 完成时才输出，所以时间线以"一条消息、一条命令"为单位更新。
- 同一会话里，必须等上一轮结束（或手动停止）才能发下一条消息，不支持在运行中插话。
- 网关没有提供 `linext-5.3-luna` 的模型元数据，Codex 用的是 fallback 元数据（上下文窗口等估计值），超长会话的自动压缩可能不准确。
- 工作区文件列表最多显示 2000 个文件，会跳过 `node_modules` 和 `.git`；上传单个文件不超过 50 MB（超出返回 413，不留半截文件）、一次最多 10 个、单个请求不超过 200 MB。上传和 zip 都是流式处理，经由已核对的 fd 读写，服务端内存不随文件大小增长。
- **会话之间没有安全隔离。** "每个会话一个目录"只是组织方式，不是安全边界：Agent 以和服务相同的用户运行，并关闭了 Codex 自带沙箱，所以能读写整个 `/data`，包括其他会话的文件。
- **Agent 能读到模型 API key。** Codex 通过环境变量读 key，Agent 执行的命令（比如 `env`，或读服务进程的 `/proc/<pid>/environ`）都能看到它。对单用户本机场景可以接受。要做成多用户，需要每个会话一个容器（至少一个独立 uid），再由出口代理持有 key、只给 Agent 一个临时令牌。
- 文件接口依赖 Linux 的 `/proc/self/fd` 核对 fd；**无法核对时直接拒绝读写**（只有本地开发可以显式设置 `WORKBENCH_ALLOW_UNVERIFIED_FS=1` 放开）。结论也只限于回归测试覆盖的场景。竞态下仍可能在工作区外**创建一个空文件**（open 带了 O_CREAT，随后被 fd 核对拒绝），但不会写入内容，也不会截断已有文件。
- 这里的信任边界是**容器**：防的是 Agent 影响宿主机，不防 Agent 本身。能否联网取决于 Docker 网络，也没有对单个会话做 CPU 或内存配额。
- 停止任务后，Codex 可能来不及把这一轮写进它的 thread，下一轮的上下文可能缺少被中断的那部分。
- 进程树清理依赖 Linux `/proc` 和环境变量标记：如果某个命令主动清空了自己的环境变量，同时又脱离了父子关系，就可能漏掉。每一轮结束时，这一轮启动的后台服务（比如 dev server）也会被一起结束，这是有意的设计。

## 演示与验证

见 [`docs/DEMO.md`](docs/DEMO.md)：包含两个完整演示（代码开发、日常数据分析报告）、后续修改、多会话、刷新和重启后恢复，以及截图和 API 记录。

## 目录

```
server/index.js     HTTP API, SSE, upload/download/zip
server/runner.js    spawns codex, JSONL → events, cancel/timeout/recovery
server/store.js     file-based session store, safe path resolution
public/             single-page UI (no build step)
agent/AGENTS.md     global instructions given to the agent
docker-entrypoint.sh  writes Codex config.toml from env at start
```
