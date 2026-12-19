# ForgeFour · Exposure

[English](README.md) · **简体中文**

## 项目介绍

我希望评委先看[演示视频 01:59 的运维看板](https://youtu.be/MAsyHVhIO6w?t=119)，了解运维人员如何从 3,293 条未关闭的暴露中找出需要优先处理的问题。模拟到第 31 日时，其中 221 条已逾期，50 条已有利用记录。看板上方显示整个机群的风险概况，下方可以按软件生态筛选，查看受影响的部署和软件包。

每天能安排的升级次数有限，哪些部署该先升级，又该升到哪个版本？这是我以 ForgeFour 单人队参加 Exposure 赛道时要解决的问题。服务根据部署清单、扫描结果和风险公告生成每日升级计划。第四阶段还支持回看历史，运维人员可以区分当天已知的风险与后来补报的风险。

## 项目信息

| 项目 | 记录 |
| --- | --- |
| 队伍 | ForgeFour，单人参赛 |
| 赛道 | Dark Factory Hackathon 2026 / Exposure |
| 输入 | 部署清单、软件发布记录、风险公告、扫描结果、维护名额 |
| 输出 | 每日升级计划、风险汇总、历史查询、运维看板 |
| 参赛仓库 | [TFboy1/ForgeFour](https://github.com/TFboy1/ForgeFour) |

## 录像定位

- [00:35 · 席位交接](https://youtu.be/MAsyHVhIO6w?t=35)　工程席交出服务提交，架构席把它和分析席的规划器合并，交给审计席独立验证。
- [00:59 · 一次被拦下的发布](https://youtu.be/MAsyHVhIO6w?t=59)　独立 HTTP 请求全部通过，容器却没能启动。[这一行修改](https://github.com/TFboy1/ForgeFour/commit/1cd41d96fa552a597371762038e7e4269013e652)让新版本进入复审。
- [01:59 · 第四阶段看板](https://youtu.be/MAsyHVhIO6w?t=119)　从 3,293 条未关闭暴露中查看逾期情况和受影响的部署。下文给出同一场景的复现步骤。

## 仓库导航

每个目录均能独立构建。每行的通过数包含此前各阶段的公开检查，不能跨行相加。

| 版本与启动说明 | 新增能力 | 冻结提交 | 本地隔离检查 |
| --- | --- | --- | ---: |
| [阶段一](stage-1/RUN.md) | 跟踪部署、扫描和风险公告，按维护名额规划升级 | [1cd41d9](https://github.com/TFboy1/ForgeFour/commit/1cd41d96fa552a597371762038e7e4269013e652) | 8/8 |
| [阶段二](stage-2/RUN.md) | 四种生态的版本排序、共享名额和离线看板 | [8ef1b97](https://github.com/TFboy1/ForgeFour/commit/8ef1b970360e1b8f1e8257ffffb803527fa19a04) | 20/20 |
| [阶段三](stage-3/RUN.md) | 联合求解依赖约束，追溯依赖来源和历史状态 | [5043caa](https://github.com/TFboy1/ForgeFour/commit/5043caa6f884ee147697675bba8afeaa6f4d2a13) | 26/26 |
| [阶段四](stage-4/RUN.md) | 处理迟到扫描、公告修订、风险接受和未执行的升级 | [4d4af77](https://github.com/TFboy1/ForgeFour/commit/4d4af7762869722cb09387149fd8101f6566d203) | 32/32 |

第四阶段的 [HTTP 入口](stage-4/server.mjs) 读取[机群状态](stage-4/fleet.mjs)和[历史记录](stage-4/history.mjs)。[规划器](stage-4/planner.mjs)比较可避免的损失，[依赖求解器](stage-4/solver.mjs)检查升级组合能否共存。

[四席指令](mandates/) · [房间导出](room.json) · [模型用量](usage.json) · [FACTORY.md](FACTORY.md)

## 复现视频中的第 31 日

在仓库根目录使用 Bash、Docker 和 curl。服务含重置和导出测试数据的接口，仅绑定本机。以下操作只用于新建的临时容器。确认本机 18474 端口空闲，后续命令在同一个终端执行。

```bash
set -eu
docker build -t forgefour:review-4 ./stage-4
cid=$(docker run -d --rm -p 127.0.0.1:18474:8080 forgefour:review-4)
trap 'docker stop "$cid" >/dev/null' EXIT
curl -fsS --retry 10 --retry-all-errors --retry-delay 1 http://127.0.0.1:18474/health
```

健康接口返回 `{"ready":true}`。新实例没有视频中的历史数据。要生成相同场景，请准备 Git 和 uv，在临时目录中签出比赛当日的官方模拟器。已有相同版本题包和环境时，可直接设置 `KIT` 和 `PY` 跳过安装。

```bash
KIT="$(mktemp -d)/kit"
git clone --quiet https://github.com/band-ai/starfield-buildathon-2026.git "$KIT"
git -C "$KIT" checkout --quiet --detach eaa253c6a54a2c5bb65bc094519f5508f76f1979
uv venv --python 3.12 "$KIT/.venv"
PY="$KIT/.venv/bin/python"
uv pip install --python "$PY" -r "$KIT/harness/requirements.txt"
```

以种子 7 模拟第 0 至 31 日。下面的操作会初始化测试数据，请勿对已有实例执行。

```bash
(
  cd "$KIT/challenges/exposure/test"
  "$PY" -B -X utf8 - <<'PY'
import world_4 as sim

quarter = sim.make_quarter(7)
quarter["reset"]["ops_token"] = "ForgeFourDemoOnly"
client = sim.Http("http://127.0.0.1:18474")
try:
    world = sim.World(quarter, client, 4)
    for _ in range(32):
        world.step()
    sim.audit(world)
finally:
    client.close()
PY
)
curl -fsS -H 'Authorization: Bearer ForgeFourDemoOnly' http://127.0.0.1:18474/summary
```

预期汇总如下。

```json
{"day":31,"open_exposures":3293,"overdue":221,"exploited_open":50,"risk":854538}
```

打开[本地看板](http://127.0.0.1:18474/dashboard)，输入本次模拟专用的 `ForgeFourDemoOnly`。生态筛选只改变明细列表，顶部汇总仍覆盖整个机群。退出当前 Bash 会话会停止临时容器。也可执行 `docker stop "$cid" && trap - EXIT` 提前停止。

## 结果的适用范围

视频中的 **45.9%** 来自阶段一冻结版的独立本地实验。每组 200 个部署、90 天。对照组按规范第 14 节的起始策略选择升级，实验组采用服务返回的计划。两组使用相同种子并分别通过模拟器审计。

| 种子 | 起始策略损失 | 阶段一损失 |
| --- | ---: | ---: |
| 7 | 80,301,721 | 42,937,026 |
| 11 | 73,894,441 | 44,918,528 |
| 23 | 66,586,102 | 31,625,182 |
| **合计** | **220,782,264** | **119,480,736** |

总损失减少 101,301,528，降幅按两列总和计算。该实验独立于第四阶段看板演示。官方使用另行评测的场景，公开测试通过数和上述损失均不能预测排名。

**已知限制**　第一阶段没有为部分被拒请求保留正文摘要。迁移到后续版本后，若同一路径和幂等键配上不同的有效正文，可能仍返回 `422`，而预期为 `409`。详见[审计记录](FACTORY.md#已知限制)。
