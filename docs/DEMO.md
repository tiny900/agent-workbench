# 演示与验证记录

运行环境：Windows 11 + Docker Desktop，`docker compose up -d --build`，浏览器打开 `http://localhost:8080`。
Agent 是 Codex CLI 0.175.0，模型是 `linext-5.3-luna`（考试平台网关）。下表里的数字都来自真实运行，从 `/api/sessions/:id` 导出，没有估算。

## 运行汇总

| 会话 | 轮次 | 状态 | 耗时 | tokens in / out |
|---|---|---|---|---|
| A. 代码开发：`wordfreq.py` | 1. 写工具和测试 | done | 176.6s | 144,478 / 9,693 |
| | 2. 后续修改：加 `--json`、`--stopwords` | done | 187.2s | 441,443 / 19,877 |
| B. 日常工作：Q3 数据分析报告（上传 CSV 和会议纪要） | 1. 分析并写中文报告 | done | 242.0s | 162,687 / 15,614 |
| | 2. 后续修改（运行中途重启了容器） | **interrupted** | - | - |
| | 3. 重新发送后续修改：Q4 行动计划和英文版 | done | 176.5s | 456,348 / 26,725 |
| C. 异常场景：运行中手动停止 | 1 | **cancelled** | - | - |

A 和 B 的第 1 轮是**同时运行**的（开始时间分别是 07:22:25Z 和 07:23:25Z，执行时间有重叠）。
完整的时间线（每条命令的输入和输出）见 [`evidence/`](evidence/)，Agent 产出的文件见 [`evidence/artifacts/`](evidence/artifacts/)。

## 演示 1：代码开发任务（会话 A）

1. 新建会话，发送：*帮我写一个命令行小工具 outputs/wordfreq.py：读取一个文本文件，统计出现最多的 N 个单词（忽略大小写和标点），支持 --top 参数。再写一个用 unittest 的测试文件并运行通过。*
2. 时间线实时显示 Agent 的每一步：查看环境、写代码、运行测试、修复问题（截图 [01](screenshots/01-code-task-running.jpg)）。右侧文件栏会出现 `outputs/wordfreq.py`、`outputs/test_wordfreq.py`、`outputs/README.md`（截图 [04](screenshots/04-code-task-done.jpg)）。
3. **后续交流**：在同一会话里发送"再加 `--json` 和 `--stopwords <文件>`，补测试，更新 README"。后端用 `codex exec resume <thread>` 接续之前的上下文，Agent 在原来的文件上修改。

**独立核验**（我自己在容器里运行，不依赖 Agent 的自述）：

```
$ python3 -m unittest discover -s outputs
Ran 46 tests in 0.145s
OK
$ python3 outputs/wordfreq.py /tmp/t.txt --top 2 --json --stopwords /tmp/sw.txt   # t.txt: "The cat and the hat. The CAT sat!"
[ {"word": "cat", "count": 2}, {"word": "hat", "count": 1} ]
```

## 演示 2：日常工作任务（会话 B）

1. 新建会话，点"📎 上传材料"，上传 `q3_sales.csv` 和 `会议纪要.md`（演示数据是人工编写的合成数据，见仓库里的 [`demo/`](../demo/)）。中文文件名能正确保留（截图 [02](screenshots/02-two-sessions-running-upload.jpg)）。
2. 发送：*请分析数据（按地区和产品的销售额、退货率、月度趋势），结合会议纪要，写一份中文的一页 Q3 总结报告 outputs/q3_report.md，包含关键数字表格和 Q4 建议。*
3. Agent 写了 `outputs/analyze.py` 来计算，脚本出错后自己修好，并用 awk 独立复核数字（截图 [03](screenshots/03-report-task-progress.jpg)）。最后产出 [`q3_report.md`](evidence/artifacts/report-task-q3/outputs/q3_report.md)。
4. **后续交流**：要求"补 Q4 行动计划表，并生成英文版"。Agent 产出了 [`q3_report_en.md`](evidence/artifacts/report-task-q3/outputs/q3_report_en.md)（截图 [07](screenshots/07-report-followup-done.jpg)）。

**独立核验**：我用 Python 直接从 CSV 重新计算，结果和报告完全一致。

| 指标 | 报告中的数字 | 独立计算 |
|---|---|---|
| 总销售额 | 9,680.5 | 9680.5 |
| 总销量 / 退货 / 退货率 | 2,461 / 62 / 2.52% | 2461 / 62 / 0.0252 |
| East 销售额 / 退货率 | 4,136.0 / 2.66% | 4136.0 / 0.0266 |
| North 销售额 / 退货率 | 3,183.5 / 3.71% | 3183.5 / 0.0371 |
| South 销售额 / 退货率 | 2,361.0 / 1.19% | 2361.0 / 0.0119 |

## 多会话、离开后回来、异常处理

- **多会话并行和切换**：A 和 B 同时运行，左侧状态点实时显示"运行中"。切换会话时，先回放事件日志，再订阅 SSE，并从最后一个 seq 补发；断线重连同理（见下文"SSE 断线补发"）。
- **关闭页面后回来**：所有状态都在服务端的 `/data` volume 里。刷新页面或重新打开后，会话列表、完整时间线和文件都还在。
- **服务重启**（截图 [05](screenshots/05-restart-interrupted-then-resume.jpg)）：B 的第 2 轮运行中执行了 `docker compose up -d --build`。重启后这一轮被标为 `interrupted`，并提示"Server restarted while this task was running. Send a message to continue."。再次发送消息后，Agent 接上**同一个 Codex thread**（`01a259af…`）完成了任务。说明 thread 存在 volume 里，重启后照样能 resume。
  - 备注：被中断的那一轮 prompt 显示为乱码。原因是我在 Windows Git Bash 里用 curl 直接发了中文，curl 按本地代码页编码了文本。这是测试客户端的问题，通过浏览器发送的消息都正常。
- **手动停止**（截图 [06](screenshots/06-cancel-task.jpg)）：会话 C 发出一个大任务后点"停止任务"。进程被终止，状态变为"已停止"，已写出的文件保留。
- **API 冒烟测试**（`scripts/smoke.sh`，不消耗模型 token），覆盖健康检查、参数校验、上传和下载、路径穿越拦截、zip 打包、重命名和删除：

```
$ bash scripts/smoke.sh
PASS  health endpoint ok
PASS  create session
PASS  empty message rejected
PASS  invalid session id rejected
PASS  unknown session 404
PASS  upload file
PASS  uploaded file listed
PASS  download uploaded file
PASS  path traversal blocked
PASS  path traversal blocked (abs)
PASS  zip archive
PASS  cancel when idle
PASS  rename session
PASS  delete session
PASS  deleted session gone
---- 15 passed, 0 failed
```

## 接入过程中的发现（协议兼容）

| 探测 | 结果 |
|---|---|
| `POST /v1/messages`（Anthropic） | 404"此接口未开放"，所以 Claude Code 不能直接接 |
| `POST /v1/chat/completions` | 200 |
| `POST /v1/responses`（包括 `stream: true`） | 200，因此选用 Codex |
| Codex 默认配置 | 报错"仅支持客户端执行的 function/custom 工具" |
| 用本地代理抓 Codex 发出的 `tools` | `function:exec_command, …, namespace:multi_agent_v1, function:get_goal…`，其中 `namespace` 类型的工具被网关拒绝 |
| 关闭 `agents`、`goals`、`image_generation`、`web_search` 之后 | 正常运行，`exec resume` 也能接续上下文 |

## 符号链接与竞态（两轮复盘后修复）

最初的路径校验只检查规范化后的路径前缀。Agent 能在工作区里创建符号链接，也能替换目录，所以文件接口可能被带出工作区。修复分两轮，每轮都先用回归测试在旧版本上复现问题，再修改代码。

`scripts/symlink-test.sh` 在容器里模拟 Agent 能做的操作：
- 放置指向外部文件或外部目录的链接，以及悬空链接；
- 把 `uploads/` 替换成链接，或在上传目标文件名处预先放一个链接；
- 上传名为 `..` 的文件；
- 把**工作区根目录本身**替换成链接；
- 在后台反复把一个子目录在"真实目录"和"指向外部的链接"之间切换，同时连续下载这个目录下的文件 150 次（竞态测试）。

| 版本 | symlink-test 结果 |
|---|---|
| `52dce44`（初版） | 前 12 项中 7 项失败：外部文件可读，上传写到工作区外，外部文件被覆盖 |
| `ff6826d`（第一轮：realpath 校验） | 前 12 项通过；新增项中 6 项失败：**竞态下 150 次下载里有 3 次返回了外部内容**，根目录被替换后下载、列表、上传都被带到外部 |
| 当前版本（第二轮：校验 fd） | **19 passed, 0 failed**（竞态下 0 次泄露）；`smoke.sh` 仍是 15 passed |

第二轮的修复内容：
- **可信根目录**：边界是启动时解析出的 `realpath(/data/sessions)/<id>/workspace`。会话目录和工作区目录都必须是真实目录，不能是链接，否则直接拒绝。
- **先 open 再核对**：读写都先用 `O_NOFOLLOW` 打开，再用 `/proc/self/fd/<fd>` 确认这个 fd 真正指向的位置在工作区内，之后只通过这个 fd 读写。下载、预览、zip 都一样；zip 逐个打开文件，避免同时占用大量 fd。
- **上传**：由服务端自己写文件，multer 只负责在内存里接收。打开时不截断，核对 fd 之后才截断和写入。删除预先放置的链接时只忽略"文件不存在"，其他删除失败直接终止上传。文件名为 `.` 或 `..`、或没有有效文件时返回 400。

结论的边界：
- 这里**只验证了回归测试覆盖的场景**。竞态下仍可能在工作区外创建一个空文件（不写内容，也不截断已有文件）。
- Agent 和服务仍然共享同一个容器、同一个 uid 和整个 `/data`，Agent 也能读到 API key。会话目录只用于组织文件，不是安全隔离。真正的隔离需要每个会话一个容器（或独立 uid），并由出口代理持有 key。

## 停止任务清理进程树（第三轮复盘后修复）

`scripts/cancel-test.sh` 在容器里另起一个服务实例，使用假 Agent [`scripts/fake-agent.sh`](../scripts/fake-agent.sh)。这个假 Agent 输出 Codex 格式的 JSONL，然后启动三个持续写文件的进程：普通后台子进程、`setsid` 新会话进程、双重 fork 出来被 PID 1 收养的孤儿进程。随后点"停止任务"，检查以下几项。

| 检查 | `152fdaa`（之前） | 当前版本 |
|---|---|---|
| 停止后状态变为 `cancelled` | ❌ 一直显示"执行中"（遗留进程占着 stdout 管道，`close` 事件不触发） | ✅ |
| 显示"已停止"时没有写文件的进程存活 | ❌ | ✅ |
| 停止后文件不再增长 | ❌（1.5 秒内从 480 行涨到 507 行） | ✅ |
| 没有僵尸进程 | ❌（Node 作为 PID 1 不回收孤儿） | ✅（`init: true`） |
| **合计** | **0 passed, 5 failed** | **5 passed, 0 failed** |

说明：修复前的那次运行里，还混有我调试时留下的进程（健康检查用 `--version` 调用假 Agent 也会启动写进程，后来已修正测试脚本），所以"进程数"一项的具体数字偏大。但"卡在执行中""文件继续增长""有僵尸进程"这三项结论与这些残留无关。

另外用真实的 Codex 跑了一轮带命令的任务：10.7 秒完成，文件正确写出，事件 seq 从 1 到 6 连续。确认改用 `exit` 事件和清理进程树之后，正常完成的流程没有被破坏。

## SSE 断线补发（第三轮复盘后修复）

`scripts/sse-test.js` 用上传事件来测试，不消耗模型 token。它先取历史，然后在没有连接 SSE 时产生事件，再分别用 `?after=` 和 `Last-Event-ID` 连接，检查补发是否完整、有序、不重复。

| 版本 | 结果 |
|---|---|
| 之前 | **1 passed, 5 failed**：未连接期间产生的事件全部丢失，只有实时事件能收到 |
| 当前 | **6 passed, 0 failed** |

## 上传流式化与 fd 核对失败即拒绝（第四轮复盘后修复）

`node scripts/upload-test.js` 覆盖以下几项：
- 一次上传 4 × 45 MB 时，测量服务进程峰值内存 `VmHWM` 的增量；
- 下载回来的内容与上传的内容 sha256 一致；
- 超过 50 MB 的文件被拒绝，且不留半截文件；超过 10 个文件被拒绝；
- 在容器内让 `/proc/self/fd` 不可读，检查读写被拒绝。

| 检查 | `7675e08`（之前） | 当前版本 |
|---|---|---|
| 上传 180 MB 时服务峰值内存增长 | ❌ **227.3 MB**（memoryStorage 把整个请求缓存在内存里） | ✅ **37.1 MB**（直接流式写入已核对的 fd） |
| 无法核对 fd 位置时 | ❌ 放行 | ✅ 拒绝（500） |
| 超大文件返回码 | 400 | 413 |
| **合计** | **5 passed, 3 failed** | **8 passed, 0 failed** |

zip 也改为逐个文件、从已核对的 fd 流式读取，不再用 `readFileSync` 把整个文件读进内存。

## 当前全部回归测试

| 脚本 | 结果 |
|---|---|
| `scripts/smoke.sh` | 15 passed |
| `scripts/symlink-test.sh` | 19 passed（竞态下 0 次泄露） |
| `scripts/cancel-test.sh` | 5 passed |
| `node scripts/sse-test.js` | 6 passed |
| `node scripts/upload-test.js` | 8 passed |
