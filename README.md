# Review Platform 部署与使用指南（本地 Docker & Ubuntu 24.04 LTS）

本项目是一个自托管 AI 代码审核平台，采用 **Alibaba OpenCodeReview (`ocr`) 一阶段初审 + 全仓只读核验 Agent（支持内置 Agent 或 `opencode` CLI）二阶段去误报** 的双阶段高精度审查引擎，兼容 **DeepSeek 官方 API / 内网 OpenAI 兼容网关** 与 **GitLab / Gitee / GitHub / Gitea** 令牌认证。

---

## 一、本机 Docker 快速启动（Windows / macOS / Linux）

```bash
# 1. 复制环境变量模板（按需填入 DEEPSEEK API Key 与管理员密码）
cp .env.example .env

# 2. 构建并启动容器
docker compose up -d --build

# 3. 查看运行状态与日志
docker compose ps
docker compose logs -f
```

启动完成后浏览器访问：`http://localhost:3000`
- 默认管理员账号：`admin`
- 初始密码：若未在 `.env` 中设置 `ADMIN_PASSWORD`，首次启动会自动生成 **20 位随机强密码**并打印到容器日志（同时暂存于容器 `/data/.initial-admin-password`，管理员修改密码后自动删除）：
  ```bash
  docker compose logs review-platform | grep -A 5 "\[INIT\]"
  # 或直接查看暂存文件
  docker exec review-platform cat /data/.initial-admin-password
  ```

---

## 二、Ubuntu 24.04 LTS 生产服务器部署

### 1. 安装 Docker Engine 与 Compose 插件（如尚未安装）

```bash
sudo apt-get update
sudo apt-get install -y ca-certificates curl
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc

echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] \
  https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
  | sudo tee /etc/apt/sources.list.d/docker.list > /dev/null

sudo apt-get update
sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin
sudo usermod -aG docker $USER
```

### 2. 部署服务

```bash
# 将项目目录上传到服务器，例如 /opt/review-platform
cd /opt/review-platform

cp .env.example .env
# 生成强密钥并填入 .env
openssl rand -hex 32   # 填入 JWT_SECRET
openssl rand -hex 32   # 填入 ENCRYPTION_KEY
# 修改 ADMIN_PASSWORD、DEFAULT_LLM_BASE_URL、DEFAULT_LLM_API_KEY、DEFAULT_LLM_MODEL

docker compose up -d --build
```

> 若服务器位于无外网环境，可先在联网机器执行 `docker compose build`，再用 `docker save review-platform:latest | gzip > review-platform.tar.gz` 导出镜像包，拷贝至内网服务器后 `docker load -i review-platform.tar.gz && docker compose up -d`。

### 3. Nginx 反向代理参考配置（支持 SSE 实时日志流）

```nginx
server {
    listen 80;
    server_name review.your-company.internal;

    client_max_body_size 20M;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        # 关闭缓冲以保证 SSE 实时日志流正常推送
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 3600s;
    }
}
```

### 4. 内网自签名 CA 证书支持（可选）

如果内网 GitLab 或内网 OpenAI 兼容网关使用公司自建 CA 签发的 HTTPS 证书：
1. 将 `.crt` 根证书放到 `./certs/` 目录。
2. 取消 `docker-compose.yml` 中 `- ./certs:/certs:ro` 的注释。
3. 执行 `docker compose up -d` 重启容器，入口脚本会自动将证书注入系统信任库（同时对 Git、Node.js 和 Go 编写的 `ocr` 生效）。

---

## 三、首次使用步骤

1. **配置模型**：登录后进入顶部 **「模型与设置」**，一键选择 **DeepSeek Chat / Reasoner** 或 **内网 OpenAI 兼容网关**，填入 API Key 并点击 **「测试模型连通性」**。
   - 支持 Stage 1（OCR 初审）与 Stage 2（高精度核验 Agent）分别指定不同模型（如 Stage 1 用 `deepseek-chat`，Stage 2 用 `deepseek-reasoner`）。
2. **添加仓库**：进入 **「仓库管理」**，添加 GitLab / Gitee 仓库地址与访问令牌：
   - **GitLab**：创建具备 `read_repository` 权限的 Personal/Project Access Token，用户名留空默认 `oauth2`。
   - **Gitee**：创建具备 `projects` 权限的私人令牌，用户名填写你的 Gitee 账号名。
   - 点击 **「测试连接并预览分支」** 确认连通。
3. **发起审核**：回到 **「审核任务」**，点击 **「新建审核」**，选择仓库，搜索并勾选一个或多个源分支，指定目标分支与可选 MR 说明即可启动审查。
4. **查看与导出报告**：进入任务详情页实时观看流水线进度与日志，完成后查看分级问题列表、疑似误报与详细报告，并可一键导出标准格式的 `review-<repo>-<branch>-r<N>.md`。
5. **角色权限**：
   - **管理员（`admin`）**：拥有完整权限（成员管理、仓库管理、模型与系统设置、取消/删除任务）。
   - **普通成员（`member`）**：可发起审查/复审、查看与导出报告、标记问题状态、修改个人密码与管理个人 API 令牌。
6. **Agent 自动化接入**：任意用户点击顶部 **「API 令牌」** 生成 `crk_...` 令牌后，即可让 Claude Code / Codex / OpenCode / CI 脚本调用 `/api/agent/v1/*` 替用户创建审核任务与长轮询查询结果，详见 [docs/agent-api.md](./docs/agent-api.md)。

---

## 四、数据备份与升级

所有数据库（SQLite WAL）、裸仓库缓存与加密密钥均保存在 `review_data` Docker 卷（容器内 `/data`）：

```bash
# 使用 SQLite VACUUM INTO 执行 WAL 安全的在线一致性备份
docker exec review-platform node --no-warnings=ExperimentalWarning -e \
  "const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync('/data/review-platform.sqlite'); db.exec(\"VACUUM INTO '/data/backup-$(date +%F).sqlite'\"); db.close();"
```
