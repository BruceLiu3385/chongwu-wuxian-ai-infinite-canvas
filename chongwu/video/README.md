# 本地视频工作流

Node.js 24、FFmpeg 和 FFprobe。服务端 `import { handleVideo, initializeVideo } from './video/index.mjs'`，监听本机回环地址，在同源路由调用 `await handleVideo(req, res, pathname)`。返回 `true` 表示已处理。可在启动时调用 `initializeVideo()` 恢复未完成作业。

Windows 安装版的数据目录为 `%LOCALAPPDATA%\ChongwuCanvas\data`，源码和解压版默认使用项目内的 `.chongwu-data`。可用 `CHONGWU_DATA_DIR` 指定根目录。工坊的素材与任务记录保存在该目录的 `video` 子目录，也可单独设置 `CHONGWU_VIDEO_DATA_DIR`。FFmpeg 和 FFprobe 先读取 `CHONGWU_FFMPEG`、`CHONGWU_FFPROBE`，再查找 `PATH` 和数据目录中的 `tools`。Windows 可运行 `chongwu/setup-media.ps1` 准备工具。

崇伍的 `muse` 渠道使用 `muse-video`，通过项目自身的 `/cw/muse/v1` 收取素材、保存任务回执和交付成片，生成在 Muse 官网完成。Meta 的公开模型目录目前未提供 Muse Video 出片接口。用户须主动打开崇伍的专用 Chrome 或 Edge 窗口，亲自登录并检测授权。若 Muse 要求审批，由用户在原对话完成。专用浏览器资料、任务回执和成片保存在数据目录的 `muse` 子目录，可用绝对路径 `CHONGWU_MUSE_DATA_DIR` 更改。[Meta 公开模型目录](https://dev.meta.ai/docs/models)

账号及视频任务接口位于 `/cw/muse`。`GET /accounts` 读取账号状态，`POST /accounts` 以 `label` 创建单独账号资料，`POST /accounts/{id}/open` 打开授权窗口，`POST /accounts/{id}/check` 核对是否登录，`POST /accounts/{id}/default` 设置默认账号。`GET /v1/models` 返回模型目录。`POST /v1/videos` 接收 multipart 生成请求并返回本机回执，`GET /v1/videos/{id}` 查询任务，`GET /v1/videos/{id}/content` 读取已完成的 MP4。

自定义渠道可同时设置 `CHONGWU_VIDEO_BASE_URL`、`CHONGWU_VIDEO_API_KEY`、`CHONGWU_VIDEO_MODEL` 后选择 `custom`。URL 必须使用 HTTPS 或本机回环 HTTP。以 API 版本目录结尾的自定义路径会保留，根 URL 默认补 `/v1`。令牌仅发送给该配置的来源。供应方需支持相应工作流使用的 multipart 视频参考字段及任务查询接口。

## HTTP 接口

所有路径以 `/cw/video` 开头。任务请求使用 `application/json`，错误返回 `{"error":{"code":"...","message":"..."}}`。

| 方法 | 路径 | 结果 |
| --- | --- | --- |
| GET | `/health` | `ok`、`ffmpeg`、`provider.configured`、`provider.localConfigured`、`provider.customConfigured`、`provider.channels` 和 `limits`。 |
| POST | `/media?name=clip.mp4` | 请求体直接发送文件，201 返回素材。单个文件上限 512 MiB。 |
| GET | `/media` | 返回 `{media:[...]}`，可按 `kind=video`、`kind=image`、`kind=audio` 或 `origin=import` 筛选。 |
| GET / HEAD | `/media/{id}` | 播放素材，支持单区间字节范围请求。`?download=1` 可下载文件。 |
| POST | `/media/{id}/frames` | `{count}` 指定 1–12 帧，默认 3，返回 `{frames:[{time,media}]}`。 |
| POST | `/jobs` | 202 返回任务。支持 `Idempotency-Key`，相同参数会返回已存在的任务。 |
| GET | `/jobs` | 返回 `{jobs:[...]}`，最多显示最近 100 项。 |
| GET | `/jobs/{id}` | 返回单个任务及其步骤、结果。 |
| POST | `/jobs/{id}/cancel` | 暂停本地推进。Muse 已受理的任务可能继续运行。 |
| POST | `/jobs/{id}/retry` | 继续读取原任务或重跑本地失败步骤。显式传入 `{"resubmitFailed":true}` 可重新生成确认已结束的失败片段。 |

素材包含 `id`、`name`、`type`、`size`、`url`、`createdAt`，视频和图片也带画面尺寸。视频支持 MP4、MOV、WebM 和 Matroska。图片支持 PNG、JPEG 和 WebP。配音和整片音轨支持 WAV、MP3、M4A、FLAC 和 OGG。视频和音频的 `duration` 以秒计。

## 任务参数

| `type` | 必填 | 可选 |
| --- | --- | --- |
| `reference` | `prompt` | `videoId`、`firstFrameId`、`imageIds`、`seconds` |
| `split` | `sourceId` | `segmentSeconds`、`precise` |
| `replica` | `sourceId`、`prompt` | `segmentSeconds`、`precise`、`segmentPrompts` |
| `tail` | `sourceId`、`prompts` | `imageIds`、`seconds` |
| `merge` | `mediaIds`，按顺序提供 1–60 个视频素材 |  |
| `compose` | `clips`，按顺序提供 1–60 个视频片段 | `soundtrackId`、`soundtrackVolume`、`replaceSoundtrack`、`subtitles` |

生成任务还可以指定 `channel`（`muse` 或 `custom`）、`model`、`ratio`、`resolution` 和 `generateAudio`。`seconds` 与 `segmentSeconds` 为 4–10 的整数，默认 10。`prompts` 数组含 1–10 项，`imageIds` 最多四张。默认 720p，分段复刻和尾帧续接会按原素材取接近的画幅。快切使用适合的已有关键帧，无合适切点时精确裁切。`split` 只输出本机切好的视频。复刻最多 60 段，原片片段作为各自视频参考。`segmentPrompts` 指定各段提示词，空项沿用 `prompt`。续接按剧情顺序生成，将上一段的尾帧作为下一段首帧。生成流程按顺序返回分段结果，可交给合并作业。

后期合成的 `clips` 每项字段为 `mediaId`、`start`、`end`、`voiceId`、`fit` 和 `originalVolume`，时间单位为秒。`fit: "voice"` 以配音时长为准，必要时缩短片段或定格最后一帧。`fit: "video"` 以裁切范围为准。`subtitles` 使用 `{format:"srt",text}` 导入转写字幕，或 `{format:"chapters",text}` 逐片段对应文本，使用单独一行 `---` 分隔。合成结果为 MP4。

任务包含 `id`、`type`、`status`、`input`、`steps`、`outputs`、`createdAt`、`updatedAt` 和可选 `error`。步骤包含 `id`、`kind`、`status`、`message` 和按需提供的 `sourceId`、`taskId`、`output`、`error`。状态为 `queued`、`running`、`approval`、`unknown`、`done`、`failed` 或 `cancelled`。`approval` 表示 Muse 接口明确报告需要审批，用户在 Muse 原页面处理。`unknown` 表示回执或交付状态未确认，需核对原任务。服务记录 Muse 任务号，在恢复时继续查询。没有回执的提交保持待核对状态。

## 公开素材导入

- `GET /cw/import/health` 返回所配置发布服务的连接状态和支持搜索的平台。
- `POST /cw/import/link` 接收 `{text}`，通过所配置服务的公开下载模式保存素材，返回 `{media,failed,sourceUrl}`。
- `POST /cw/import/search` 接收 `{platform,query,page}`，返回平台公开搜索入口。用户选择已配置的平台账号搜索时提交 `usePublisherSession: true`，发布服务使用既有会话查找作品。
- 浏览器读取的公开媒体直链可通过本机素材接口上传。导入素材可预览、下载和用于后期合成。

## 本地验证

```powershell
node --test --test-isolation=none chongwu/video/video.test.mjs
```

测试使用 FFmpeg 生成的素材和模拟服务，覆盖审批状态、恢复原任务、待核对提交、区间播放、分段复刻、尾帧续接、配音字幕合成、自定义渠道及公开素材导入。
