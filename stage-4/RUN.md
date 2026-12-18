# Exposure 第四阶段

在本目录运行以下命令即可构建并启动。只需 Docker，首次构建需要获取 Node.js 24 基础镜像。

```sh
docker build -t exposure:stage-4 . && docker run -d --name exposure-4 -e PORT=8080 -p 127.0.0.1:8080:8080 exposure:stage-4
curl --retry 10 --retry-connrefused --retry-delay 1 -fsS http://127.0.0.1:8080/health
```

健康接口返回 HTTP 200 后可用。按规范通过 `POST /_test/reset` 初始化团队、部署与调用方。服务以非特权用户运行，运行期间不需要外网。更换容器端口时同步修改 `PORT` 和端口映射的右侧端口。

状态目录为 `/var/lib/exposure`。运行 `docker restart exposure-4` 可保留数据。需要在删除容器后保留数据时，首次启动就在镜像名之前加上 `-v exposure-4-data:/var/lib/exposure`。每个服务实例应独占数据目录。测试接口允许重置和转移全部状态，服务仅应在可信、隔离的测试网络运行。

Docker 构建期间自动运行 `node build.mjs dist`，生成单文件运维看板。打开 [本地看板](http://127.0.0.1:8080/dashboard)，使用初始化时设置的运维令牌登录。汇总覆盖整个机群，生态筛选只影响下方前 50 条暴露。页面不加载外部资源。跨版本迁移时，请先从旧实例调用 `GET /_test/export`，将完整响应作为 JSON 送至新实例 `POST /_test/import`。请为新实例使用独立的空数据目录。

看板在包名下显示可到达该包的顶层包。通过 `/summary?as_of=3`、`/exposures?as_of=3` 和 `/deployments/{deployment_id}?as_of=3` 可查询第 3 日结束时的状态。若历史来自第二阶段快照，快照之前的历史不可查。

第四阶段可按接收时间回看过去。例如 `/exposures?as_of=8&known=12` 返回第 12 日结束时所知道的第 8 日暴露。省略 `known` 则包含后来才收到的信息。看板显示当前有效的风险接受截止日。迁入第三阶段数据后，`known` 和新扫描日期均不能早于该快照的最高已接受日。
