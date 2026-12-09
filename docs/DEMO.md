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

- **多会话并行和切换**：A 和 B 同时运行，左侧状态点实时显示"运行中"。切换会话时，先回放事件日志，再订阅 SSE，进度不会丢。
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

## 符号链接逃逸（复盘后修复）

原来的路径校验只检查规范化后的路径前缀，不解析符号链接。Agent 能在工作区里创建 symlink，所以存在逃逸：可以通过下载或预览读到工作区外的文件，上传还会顺着链接写到工作区外面、覆盖外部文件。

`scripts/symlink-test.sh` 会在容器里模拟 Agent 放置这些链接：指向外部文件的链接、指向外部目录的链接、悬空链接、把 `uploads/` 本身替换成链接、在上传目标文件名处预先放一个链接。

| 版本 | 结果 |
|---|---|
| 修复前 | **5 passed, 7 failed**（外部文件可读，上传写到了工作区外，外部文件被覆盖） |
| 修复后 | **12 passed, 0 failed**；`smoke.sh` 仍是 15 passed |

修复内容：
- `safeWorkspacePath` 在字面校验之后再做 `realpath` 校验。目标还不存在时，检查它最深一层已存在的上级目录；悬空链接一律拒绝。
- 如果上传目标文件名处是 symlink，先删除这个链接本身，再写入文件。
- zip 改为只打包文件列表里的普通文件，不再用 glob，也不跟随链接。

注意：这个修复只保证**文件接口**不会被带出工作区。Agent 自己在容器里仍然能读写整个 `/data`，见 README 的"已知限制"。
