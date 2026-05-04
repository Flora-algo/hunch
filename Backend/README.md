# Hunch Backend

一个最小可运行的 Node.js 后端，默认直接调用 Gemini 2.5 Flash 生成今日题目，并保留本地模拟题作为兜底。

## 启动

```bash
GEMINI_API_KEY=你的_key node server.js
```

默认地址：

```text
http://localhost:3000
```

## API

```http
GET /health
```

返回服务状态。

```http
GET /api/today
GET /api/today?date=2026-05-04
GET /api/today?mock=1
```

默认返回今日题目。字段和 iOS 里的 `HunchQuestion` 对齐。

服务会先查 `data/generated-questions.json`。如果今天已经有题，就直接返回同一题；如果今天还没有题，才调用 `gemini-2.5-flash` 生成并保存。

加 `mock=1` 时会跳过 Gemini，直接返回本地模拟题。

```http
GET /api/cache
GET /api/cache/2026-05-04
DELETE /api/cache/2026-05-04
```

本地缓存调试接口：

- `GET /api/cache`：查看已经缓存了哪些日期。
- `GET /api/cache/2026-05-04`：查看某天缓存的完整题目，包含内部字段 `source` 和 `fallbackReason`。
- `DELETE /api/cache/2026-05-04`：清掉某天缓存。下一次请求 `/api/today?date=2026-05-04` 会重新生成或兜底。

```http
GET /api/questions/2026-05-04
```

按日期返回题目。

```http
POST /api/admin/question-draft
POST /api/admin/regenerate?date=2026-05-04
```

用 Gemini 2.5 Flash 生成一条题目。`GEMINI_API_KEY` 必须放在环境变量里，不要写进 iOS 或后端源码。

`/api/admin/regenerate` 会强制调用 Gemini 重新生成指定日期，并覆盖 `data/generated-questions.json` 里的缓存。

可选环境变量：

```bash
GEMINI_MODEL=gemini-2.5-flash
GEMINI_API_KEY=你的_key
CACHE_DIR=./data
GCS_CACHE_BUCKET=你的_cloud_storage_bucket
GCS_CACHE_FILE=generated-questions.json
```

本地开发时不设置 `GCS_CACHE_BUCKET`，会读写 `data/generated-questions.json`。

Cloud Run 生产环境建议设置 `GCS_CACHE_BUCKET`，这样每日题缓存会保存到 Cloud Storage，而不是保存在 Cloud Run 临时文件系统。

## Google Cloud Run 部署

建议把这个 `Backend` 目录作为 GitHub 仓库根目录，或在 Cloud Run 连接 GitHub 时把 Source directory 设为 `Backend`。

Cloud Run 环境变量：

```text
GEMINI_API_KEY=你的 Gemini key
GEMINI_MODEL=gemini-2.5-flash
GCS_CACHE_BUCKET=你的 Cloud Storage bucket 名
GCS_CACHE_FILE=generated-questions.json
```

Cloud Run 构建设置：

```text
Build type: Dockerfile
Dockerfile path: Backend/Dockerfile
Source directory: Backend
Service name: hunch-backend
Region: asia-east1 或 us-central1
Authentication: Allow unauthenticated invocations
```

部署完成后，把 iOS 里的 Release 后端地址改成 Cloud Run 给你的 HTTPS URL。

## iOS 本地模拟器访问

iOS Simulator 可以直接请求：

```text
http://localhost:3000/api/today
```

真机调试时要换成电脑局域网 IP，例如：

```text
http://192.168.1.10:3000/api/today
```
