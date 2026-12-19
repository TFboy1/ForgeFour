# ForgeFour · 四席协作与验收

## 设计与取舍

我单人参赛，精力有限。我希望规划和实现能并行推进，自己不用在四个阶段之间反复转述任务、协调进度。因此，我把四份规范的路径放进同一条任务消息，一次派发给四个 Codex 席位。

架构席按阶段分发当期规范，分析席负责升级规划，工程席实现服务。两席并行工作，架构席集成后交给审计席。审计席不改产品代码，只对指定的 Git 提交作出验收结论。验收期间要保持集成版本不变，这样每个结论都能追溯到确切的代码，代价是构建失败会让下一阶段等到复审结束。

## 失败与改进

第一阶段的两项检查给出了不同结果。提交 `ef1eeac` 在独立副本中通过了 374 次 HTTP 请求，但 Docker 没能获取基础镜像元数据，隔离环境中的服务根本没有启动。审计席把它记为未验证，暂停冻结。

架构席在 [`1cd41d9`](https://github.com/TFboy1/ForgeFour/commit/1cd41d96fa552a597371762038e7e4269013e652) 中只改了 Dockerfile 第一行，切换到 `node:24-alpine`。审计席对新提交重做检查，8 项公开检查和 374 次独立请求全部通过后才放行。原始失败和复审分别保留在 `room.json` 的 `messages[534]` 与 `messages[596]`。

下次我最想保留的一关，是让审计席在干净环境里按交付说明从头构建并启动服务。接口测试通过，也不代表别人拿到仓库后能把服务跑起来。

## 一、席位与工作记录

| 原始职责文件 | 记录中的工作 | 席位文字 | 业务提交 |
| --- | --- | ---: | ---: |
| [architect](mandates/architect.md) | 分发当期完整规范，集成、打包和冻结版本 | 34 | 5 |
| [analyst](mandates/analyst.md) | 需求覆盖分析、版本排序、规划器与组合求解 | 32 | 5 |
| [engineer](mandates/engineer.md) | HTTP 服务、持久化、历史回放和跨版本迁移 | 28 | 4 |
| [auditor](mandates/auditor.md) | 对指定提交开展独立审计并作出放行或拒绝结论 | 24 | 0 |

[房间原始导出](room.json) 共 1,716 个事件。人工文字 1 条，智能体文字 118 条，6 对席位都有双向提及。14 条软件提交的完整 SHA 都出现在席位文字中。之后另有 1 条证据归档提交。

## 二、环境与步骤核对表

| 环节 | 运行记录 |
| --- | --- |
| 机器环境 | Windows 11、WSL2 Ubuntu 24.04、Docker Desktop 4.103.0 |
| 席位 | Band Desktop 0.6.3，Codex CLI 0.177.4，4 个独立身份，gpt-6.3-astra，high |
| 状态隔离 | 专用 CODEX_HOME 与 CODEX_SQLITE_HOME，关闭记忆生成、读取和技能提示。练习房间、仓库与正式运行分开 |
| 任务入口 | 新房间，仅一次派发。四个规范文件路径按顺序列出。首次人工文字在 room.json 的 messages 中可查 |
| 交接 | 只读当前规范。房间内按席位直接提及，指定责任与文件边界，完整任务拆分编号，确认收齐后开工 |
| 集成 | 并行实现、串行提交。集成后固定 HEAD。审计针对精确 SHA，修正后须重新报告新 SHA |
| 外部验收 | WSL 只接收空文件 verify-N-SHA.txt。比对当前 HEAD，在 Linux 目录新建克隆并串行执行官方隔离检查。保留失败报告，只回传当期及以前的日志，过滤未来阶段探测信息 |
| 转段 | 对照审计结论、退出码及阶段报告。通过后冻结原目录，复制到下一阶段继续。四棵目录树已逐一比对 |
| [题包版本](https://github.com/band-ai/starfield-buildathon-2026/tree/eaa253c6a54a2c5bb65bc094519f5508f76f1979) | eaa253c6a54a2c5bb65bc094519f5508f76f1979，Python 3.12，uv |

[README.md](README.md) 中列出题包和环境准备命令。以仓库根目录为起点，以下命令用于对照官方检查入口。结构检查只识别部分要求，不能判断署名或最终排名。

```bash
REPO="$(pwd)"
(
  cd "$KIT"
  "$PY" -m harness check "$REPO" --track exposure
)
```

当期验收命令的参数形式如下。REPO 指向该次独立克隆，N 是当期阶段号，OUT 是新的结果目录。命令在题包根目录执行。

```bash
"$PY" -m harness run --track exposure --repo "$REPO" --stage "$N" --mode isolated --out "$OUT"
```

## 三、审计事件索引

以下序号为 room.json 的 messages 数组下标，从 0 起算。时间为 2026 年 12 月 18 日 UTC。

| 下标 | 时间 | 席位 | 可核实的事实 |
| ---: | --- | --- | --- |
| 534 | 13:27:41 | auditor | [ef1eeac](https://github.com/TFboy1/ForgeFour/commit/ef1eeac85bcea24e7c1602da0270dbdf3991edbb) 的独立 HTTP 请求通过 374 次。Docker 无法取得 node:24-bookworm-slim 元数据，隔离检查退出码 3，未能冻结 |
| 596 | 13:29:29 | auditor | [1cd41d9](https://github.com/TFboy1/ForgeFour/commit/1cd41d96fa552a597371762038e7e4269013e652) 仅改基础镜像为 node:24-alpine，通过 8/8 和 374 次复审请求。第一次失败仍留档 |
| 1595 | 13:58:21 | analyst | 第四阶段重新开放暴露时误计已接受的风险。新增用例 5 项中 4 项起初失败，修正后 5/5。示例计划改选 3.0.0，预计损失由 10 降至 0 |
| 1688 | 14:02:30 | auditor | 第四阶段集成版本通过，保留旧快照限制 |
| 1714 | 14:03:29 | architect | 最终报告 FACTORY_COMPLETE |

第四阶段修复的提交顺序为 [工程席传递风险接受信息](https://github.com/TFboy1/ForgeFour/commit/0bbc5f87a82de9e641cd107f1cfca8d0d91e41c0)、[分析席调整风险计算](https://github.com/TFboy1/ForgeFour/commit/27d622ffa28cbe5fbabd538ec72c98ac4cb7a66d)、[架构席集成](https://github.com/TFboy1/ForgeFour/commit/4d4af7762869722cb09387149fd8101f6566d203)。

## 四、时间与消耗

| 统计范围 | 实测 |
| --- | ---: |
| 人工派发至完工，13:14:18.232 至 14:03:29.069 UTC | 49 分 10.837 秒 |
| 第一条至最后一条席位文字，13:14:51.828 至 14:03:29.069 UTC | 48 分 37.241 秒 |
| 四个冻结版本各自的房间内隔离运行 | 10.55、8.60、13.34、17.02 秒 |
| [usage.json](usage.json) 会话数 | 4 |
| 输入 token | 1,222,190 |
| 缓存读取 token | 117,397,748 |
| 缓存写入 token | 0 |
| 输出 token | 260,642 |

使用既有 ChatGPT Pro 订阅。没有按次账单，成本栏不能据此填零或把假设的 API 定价当成实付。房间时间、会话遥测时间以及事后补充实验的耗时是三个不同口径。

## 已知限制

阶段一部分被拒请求没有保存正文摘要。迁移后同路径同键换用新的合法正文，预期 409，观察到 422。冻结目录未作事后修改。公开检查未覆盖全部隐藏场景、满载性能或所有迁移边界。
