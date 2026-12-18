# Exposure 第一阶段

在本目录运行以下命令即可构建并启动。只需 Docker，首次构建需要获取 Node.js 24 基础镜像。

```sh
docker build -t exposure:stage-1 . && docker run -d --name exposure-1 -e PORT=8080 -p 127.0.0.1:8080:8080 exposure:stage-1
curl --retry 10 --retry-connrefused --retry-delay 1 -fsS http://127.0.0.1:8080/health
```

健康接口返回 HTTP 200 后可用。按规范通过 `POST /_test/reset` 初始化团队、部署与调用方。服务以非特权用户运行，运行期间不需要外网。更换容器端口时同步修改 `PORT` 和端口映射的右侧端口。

状态目录为 `/var/lib/exposure`。运行 `docker restart exposure-1` 可保留数据。需要在删除容器后保留数据时，首次启动就在镜像名之前加上 `-v exposure-1-data:/var/lib/exposure`。每个服务实例应独占数据目录。测试接口允许重置和转移全部状态，服务仅应在可信、隔离的测试网络运行。
