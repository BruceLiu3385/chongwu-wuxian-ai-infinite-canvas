const videoApi = '/cw/video'

export type VideoJobKind = 'reference' | 'split' | 'replica' | 'tail' | 'merge' | 'compose'
export type VideoWorkflowKind = Exclude<VideoJobKind, 'split' | 'compose'>
export type VideoChannel = 'muse' | 'custom' | 'old' | 'new'
export type VideoJobState = 'queued' | 'running' | 'approval' | 'unknown' | 'done' | 'failed' | 'cancelled'

export interface StudioMedia {
  id: string
  name: string
  type: string
  duration?: number
  width?: number
  height?: number
  size?: number
}

export interface StudioSource {
  id: string
  nodeId?: string
  name: string
  type: 'video' | 'image'
  load: () => Promise<Blob>
}

export interface StudioFrame {
  time: number
  media: StudioMedia
}

interface GenerationOptions {
  channel: VideoChannel
  model?: string
  ratio?: string
  resolution?: string
}

export type CanvasVideoSource = { projectId: string; nodeId: string; workflowNodeId?: string }
export type StudioInsertOptions = { sourceNodeId?: string; labels?: readonly string[]; chain?: boolean }

export type JobInput =
  | (GenerationOptions & { type: 'reference'; prompt: string; videoId?: string; imageIds?: string[]; firstFrameId?: string; seconds: number })
  | (GenerationOptions & { type: 'replica'; sourceId: string; canvasSource?: CanvasVideoSource; prompt: string; segmentSeconds: number; precise: boolean; segmentPrompts?: string[] })
  | (GenerationOptions & { type: 'tail'; sourceId: string; canvasSource?: CanvasVideoSource; prompts: string[]; imageIds?: string[]; seconds: number })
  | { type: 'split'; sourceId: string; segmentSeconds?: number; precise?: boolean }
  | { type: 'merge'; mediaIds: string[] }
  | { type: 'compose'; clips: Array<{ mediaId: string; start?: number; end?: number; voiceId?: string; fit?: 'voice' | 'video'; originalVolume?: number }>; soundtrackId?: string; soundtrackVolume?: number; replaceSoundtrack?: boolean; subtitles?: { format: 'chapters' | 'srt'; text: string } }

interface VideoJobError {
  code: string
  message: string
}

export class VideoRequestError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message)
  }
}

export interface VideoJob {
  id: string
  type: string
  status: VideoJobState
  createdAt: string | number
  updatedAt: string | number
  input: Partial<JobInput>
  steps: Array<{ id: string; kind: string; status: string; message?: string; taskId?: string; error?: VideoJobError; output?: StudioMedia }>
  outputs: StudioMedia[]
  error?: VideoJobError | null
}

export interface VideoHealth {
  ok: boolean
  ffmpeg: boolean
  provider: { configured: boolean; localConfigured?: boolean; customConfigured?: boolean; channels: VideoChannel[] }
  limits: { uploadBytes: number; segments: number; tailSegments: number }
}

export function studioMediaUrl(id: string) {
  return `${videoApi}/media/${encodeURIComponent(id)}`
}

export async function openMuseVideoTask(id: string) {
  const response = await fetch(`/cw/muse/v1/videos/${encodeURIComponent(id)}/open`, { method: 'POST', redirect: 'error' })
  if (!response.ok) {
    const data = await response.json().catch(() => undefined)
    throw new VideoRequestError(data?.error?.message ?? '暂时打不开原 Muse 对话。')
  }
}

async function fetchJson<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(`${videoApi}${path}`, { cache: 'no-store', ...options })
  const body = await response.json().catch(() => null)
  if (!response.ok || body === null) {
    const message = body?.error?.message
    const code = body?.error?.code
    throw new VideoRequestError(typeof message === 'string' ? message : `视频服务请求失败（${response.status}）`, typeof code === 'string' ? code : undefined)
  }
  return body as T
}

export function getVideoHealth(signal?: AbortSignal) {
  return fetchJson<VideoHealth>('/health', { signal })
}

export async function getVideoJobs(signal?: AbortSignal, projectId?: string, workflowNodeId?: string) {
  const filter = projectId ? '?' + new URLSearchParams({ projectId, ...(workflowNodeId && { workflowNodeId }) }) : ''
  const result = await fetchJson<VideoJob[] | { jobs: VideoJob[] }>('/jobs' + filter, { signal })
  const jobs = Array.isArray(result) ? result : result.jobs
  if (!Array.isArray(jobs)) throw new VideoRequestError('视频服务没有返回可读取的任务列表。')
  return jobs
}

export function uploadStudioMedia(file: Blob, name: string, signal?: AbortSignal) {
  return fetchJson<StudioMedia>(`/media?name=${encodeURIComponent(name)}`, {
    method: 'POST',
    headers: { 'Content-Type': file.type || 'application/octet-stream' },
    body: file,
    signal,
  })
}

export async function captureStudioFrames(videoId: string, count: number, signal: AbortSignal) {
  const result = await fetchJson<{ frames: StudioFrame[] }>(`/media/${encodeURIComponent(videoId)}/frames`, {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ count }),
  })
  return result.frames
}

export async function readStudioMedia(id: string, signal: AbortSignal) {
  const response = await fetch(studioMediaUrl(id), { signal })
  if (!response.ok) throw new Error(`无法读取视频工坊素材（${response.status}）`)
  return response.blob()
}

export function submitVideoJob(input: JobInput, requestKey: string) {
  return fetchJson<VideoJob>('/jobs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': requestKey },
    body: JSON.stringify(input),
  })
}

export function updateVideoJob(id: string, action: 'cancel' | 'retry', resubmitFailed = false) {
  return fetchJson<VideoJob>(`/jobs/${encodeURIComponent(id)}/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(resubmitFailed ? { resubmitFailed: true } : {}),
  })
}
