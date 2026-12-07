# Agent API 使用指南（`/api/agent/v1`）

本平台为 AI Coding Agent（Claude Code、Codex、OpenCode、Antigravity、Cursor、CI 脚本等）提供了一套高内聚、低 Token 消耗的 REST API，支持 Agent 携带个人 API 令牌替用户创建审核任务、长轮询检查状态、读取结构化问题与 Markdown 报告，以及在修复代码后发起新一轮复审。

---

## 1. 获取与携带凭据

1. 登录 Web 控制台后，点击右上角 **「API 令牌」** → **「生成令牌」**，获得形如 `crk_xxxxxxxxxxxxxxxx...` 的个人令牌（仅生成时展示一次，数据库仅存 SHA-256 哈希）。
2. 请求任一 `/api/agent/v1/*` 接口时，二选一携带 Header：
   - `Authorization: Bearer crk_YOUR_TOKEN`
   - `X-API-Key: crk_YOUR_TOKEN`
3. **安全边界**：
   - 创建的任务自动归属该令牌对应用户（记录 `creator`）。
   - API 令牌无法修改用户密码、无法生成/吊销其他 API 令牌、无法访问管理员专属的 `/api/settings` 或删除/取消任务。

---

## 2. 接口清单

> Agent 可直接请求 `GET /api/agent/v1/schema` 获取实时自描述 JSON 协议。

| 方法与路径 | 说明 |
| :--- | :--- |
| `GET /api/agent/v1/schema` | 获取接口自描述 Schema（免登录） |
| `GET /api/agent/v1/me` | 校验令牌有效性，返回当前代理的用户身份与角色 |
| `GET /api/agent/v1/repos` | 列出已配置仓库（`id / name / platform / defaultTargetBranch`），支持 `?name=` 筛选 |
| `GET /api/agent/v1/repos/:repoRef/branches` | 实时拉取远程分支列表（`:repoRef` 可直接传**仓库名**或 UUID），支持 `?q=` 模糊筛选 |
| `POST /api/agent/v1/reviews` | 发起单个或批量分支审核任务（支持 `idempotencyKey` 防重试重复创建） |
| `GET /api/agent/v1/reviews` | 查询最近审核任务列表（`?repo=&branch=&status=&verdict=&mine=true&limit=20`） |
| `GET /api/agent/v1/reviews/:taskId` | 查询任务进度、合并结论（`done / canMerge / verdict`）、问题计数、结构化问题列表与最近日志，**支持 `?waitSeconds=0..55` 长轮询** |
| `GET /api/agent/v1/reviews/:taskId/markdown` | 直接拉取 `text/markdown` 格式的完整审核报告（`review-<repo>-<branch>-r<N>.md`） |
| `POST /api/agent/v1/reviews/:taskId/rounds` | 修复代码并推送后发起下一轮复审（支持 `incrementalFromPrevious: true` 仅审增量） |

---

## 3. 典型 Agent 闭环调用示例

### Step 1：创建审核任务

```bash
curl -sS -X POST "http://localhost:3000/api/agent/v1/reviews" \
  -H "Authorization: Bearer crk_YOUR_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "repo": "my-app",
    "sourceBranch": "fix/desktop-login-saved-accounts",
    "targetBranch": "main",
    "mrDescription": "修复取消勾选记住密码时旧密码未清除的问题",
    "idempotencyKey": "fix-login-20261207-r1"
  }'
```

返回示例：
```json
{
  "createdCount": 1,
  "task": {
    "taskId": "8f2a...",
    "roundId": "3c91...",
    "roundNo": 1,
    "repo": "my-app",
    "sourceBranch": "fix/desktop-login-saved-accounts",
    "targetBranch": "main",
    "status": "queued",
    "statusUrl": "/api/agent/v1/reviews/8f2a...",
    "markdownUrl": "/api/agent/v1/reviews/8f2a.../markdown",
    "webUrl": "/tasks/8f2a..."
  },
  "tasks": [ ... ]
}
```

### Step 2：检查任务状态（推荐使用长轮询 `waitSeconds=30`）

```bash
curl -sS "http://localhost:3000/api/agent/v1/reviews/<taskId>?waitSeconds=30&includeLogs=10" \
  -H "Authorization: Bearer crk_YOUR_TOKEN"
```

返回字段说明：
- `done` (`boolean`)：是否已进入终态（`completed` / `failed` / `cancelled`）。若为 `false`，继续轮询。
- `canMerge` (`boolean`)：是否直接满足合并条件（`status === "completed" && verdict === "approve"`）。
- `verdict`：`approve`（建议合并） / `approve_with_changes`（修改后合并） / `reject`（不建议合并）。
- `counts`：`{ blocker, major, minor, info }`。
- `findings`：每条有效问题的 `file / startLine / endLine / severity / title / description / suggestion / suggestedCode`。
- 如需减少上下文占用可传 `includeFindings=false`；如需同时看误报或完整 MD 可传 `includeFalsePositives=true&includeMarkdown=true`。

### Step 3：修复并推送后发起第 2 轮复审

```bash
curl -sS -X POST "http://localhost:3000/api/agent/v1/reviews/<taskId>/rounds" \
  -H "Authorization: Bearer crk_YOUR_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "mrDescription": "已修复上一轮 OCR-7 严重问题并补充单测",
    "incrementalFromPrevious": false
  }'
```
