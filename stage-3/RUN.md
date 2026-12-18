# Exposure 第三阶段

在本目录运行以下命令即可构建并启动。只需 Docker，首次构建需要获取 Node.js 24 基础镜像。

```sh
docker build -t exposure:stage-3 . && docker run -d --name exposure-3 -e PORT=8080 -p 127.0.0.1:8080:8080 exposure:stage-3
curl --retry 10 --retry-connrefused --retry-delay 1 -fsS http://127.0.0.1:8080/health
```

健康接口返回 HTTP 200 后可用。按规范通过 `POST /_test/reset` 初始化团队、部署与调用方。服务以非特权用户运行，运行期间不需要外网。更换容器端口时同步修改 `PORT` 和端口映射的右侧端口。

状态目录为 `/var/lib/exposure`。运行 `docker restart exposure-3` 可保留数据。需要在删除容器后保留数据时，首次启动就在镜像名之前加上 `-v exposure-3-data:/var/lib/exposure`。每个服务实例应独占数据目录。测试接口允许重置和转移全部状态，服务仅应在可信、隔离的测试网络运行。

Docker 构建期间自动运行 `node build.mjs dist`，生成单文件运维看板。打开 [本地看板](http://127.0.0.1:8080/dashboard)，使用初始化时设置的运维令牌登录。汇总覆盖整个机群，生态筛选只影响下方前 50 条暴露。页面不加载外部资源。跨版本迁移时，请先从旧实例调用 `GET /_test/export`，将完整响应作为 JSON 送至新实例 `POST /_test/import`。请为新实例使用独立的空数据目录。

第三阶段支持版本依赖。看板在包名下显示可到达该包的顶层包。通过 `/summary?as_of=3`、`/exposures?as_of=3` 和 `/deployments/{deployment_id}?as_of=3` 可查询第 3 日结束时的状态。从第二阶段导入后，只能查询导入时的最高日期及之后的已接受日期。
