import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { Dialog } from 'radix-ui'
import { ChongwuFrameReview } from './chongwu-frame-review'
import { readLocalConnections, type LocalConnections } from '../../../../../chongwu/ui/local-bindings'
import {
  getVideoHealth,
  getVideoJobs,
  openMuseVideoTask,
  studioMediaUrl,
  submitVideoJob,
  updateVideoJob,
  uploadStudioMedia,
  VideoRequestError,
  type CanvasVideoSource,
  type JobInput,
  type StudioMedia,
  type StudioFrame,
  type StudioInsertOptions,
  type StudioSource,
  type VideoChannel,
  type VideoHealth,
  type VideoJob,
  type VideoJobKind,
  type VideoJobState,
  type VideoWorkflowKind,
} from '../../../../../chongwu/ui/video-api'
import '../../../../../chongwu/ui/video-studio.css'

export { readStudioMedia, type StudioFrame, type StudioInsertOptions, type StudioMedia, type StudioSource } from '../../../../../chongwu/ui/video-api'

const workflowLabels = {
  reference: { name: '参考生视频', hint: '用文字、参考图或一段视频生成新镜头。' },
  replica: { name: '分段复刻', hint: '按时长拆分源视频，用各段原片作为参考。可为每段单独填写复刻要求。' },
  tail: { name: '尾帧续接', hint: '提取上一段的尾帧作为下一段首帧。完成后可选任意片段继续续接。' },
  merge: { name: '合成导出', hint: '按列表顺序拼接视频，生成可下载的成片。' },
} satisfies Record<VideoWorkflowKind, { name: string; hint: string }>

const historyLabels = {
  reference: workflowLabels.reference.name,
  split: '原片拆分',
  replica: workflowLabels.replica.name,
  tail: workflowLabels.tail.name,
  merge: workflowLabels.merge.name,
  compose: '后期合成',
} satisfies Record<VideoJobKind, string>

const stateLabels: Record<string, string> = {
  queued: '排队中', running: '处理中', processing: '处理中', approval: '需要本人确认',
  unknown: '结果待核对', done: '已完成', succeeded: '已完成', failed: '失败', cancelled: '已取消',
  pending: '待开始', skipped: '已跳过',
}

const activeStates: VideoJobState[] = ['queued', 'running', 'approval']

function isVideo(media: StudioMedia) {
  return media.type === 'video' || media.type.startsWith('video/')
}

function formatDuration(seconds?: number) {
  return seconds && Number.isFinite(seconds) ? `${seconds.toFixed(1).replace(/\.0$/, '')} 秒` : ''
}

function formatDate(value: string | number) {
  const date = new Date(value)
  return Number.isFinite(date.getTime())
    ? new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(date)
    : ''
}

function jobTitle(job: VideoJob) {
  const input = job.input
  if (input && 'prompt' in input && typeof input.prompt === 'string' && input.prompt) return input.prompt
  if (input && 'prompts' in input && Array.isArray(input.prompts) && typeof input.prompts[0] === 'string' && input.prompts[0]) return input.prompts[0]
  return historyLabel(job.type)
}

function historyLabel(kind: string) {
  return Object.hasOwn(historyLabels, kind) ? historyLabels[kind as VideoJobKind] : '其他视频任务'
}

function stateLabel(status: string) {
  return Object.hasOwn(stateLabels, status) ? stateLabels[status] : '状态待核对'
}

function needsMuseReview(job: VideoJob) {
  if (!['reference', 'replica', 'tail'].includes(job.type)) return false
  const input = job.input
  if (!input || !('channel' in input) || !input.channel || input.channel === 'custom') return false
  if (input.model && !/^muse(?:[-_]|$)/i.test(input.model)) return false
  return job.status === 'approval' || job.status === 'unknown' ||
    (job.status === 'running' && job.steps.some((step) => step.taskId && step.status !== 'done'))
}

interface StudioProps {
  open: boolean
  projectId: string
  initialMode?: 'replica' | 'tail'
  sources: StudioSource[]
  signal: AbortSignal
  onClose: () => void
  onInsert: (media: StudioMedia[], options?: StudioInsertOptions) => Promise<string[]>
  onInsertFrames: (files: File[]) => Promise<void>
  onDescribeFrames: (frames: StudioFrame[]) => Promise<void>
}

export function ChongwuVideoStudio({ open, projectId, initialMode, sources, signal, onClose, onInsert, onInsertFrames, onDescribeFrames }: StudioProps) {
  const fileInput = useRef<HTMLInputElement>(null)
  const submitting = useRef(false)
  const inserting = useRef(false)
  const submissionKeys = useRef(new Map<string, string>())
  const opener = useRef<HTMLElement | null>(null)
  const [mode, setMode] = useState<VideoWorkflowKind>('reference')
  const [media, setMedia] = useState<StudioMedia[]>([])
  const [jobs, setJobs] = useState<VideoJob[]>([])
  const [jobId, setJobId] = useState<string>()
  const [retryConfirmation, setRetryConfirmation] = useState<string>()
  const [health, setHealth] = useState<VideoHealth>()
  const [loadError, setLoadError] = useState('')
  const [message, setMessage] = useState('')
  const [working, setWorking] = useState('')
  const [sourceLoading, setSourceLoading] = useState(false)
  const [sourceNodes, setSourceNodes] = useState<Record<string, string>>({})
  const [connections, setConnections] = useState<LocalConnections>()
  const [channel, setChannel] = useState<VideoChannel>('muse')
  const [model, setModel] = useState('')
  const [ratio, setRatio] = useState('')
  const [resolution, setResolution] = useState('')
  const [singlePrompt, setSinglePrompt] = useState('')
  const [replicaPrompt, setReplicaPrompt] = useState('')
  const [segmentPrompts, setSegmentPrompts] = useState<string[]>([])
  const [videoId, setVideoId] = useState('')
  const [imageIds, setImageIds] = useState<string[]>([])
  const [firstFrameId, setFirstFrameId] = useState('')
  const [seconds, setSeconds] = useState<number | ''>(10)
  const [segmentSeconds, setSegmentSeconds] = useState<number | ''>(10)
  const [precise, setPrecise] = useState(false)
  const [prompts, setPrompts] = useState([''])
  const [mergeIds, setMergeIds] = useState<string[]>([])
  const canvasVideo = initialMode && sources.find(source => source.type === 'video')

  const refreshJobs = useCallback(async (signal?: AbortSignal) => {
    try {
      const result = await getVideoJobs(signal)
      if (!signal?.aborted) {
        setJobs(result)
        setLoadError('')
      }
    } catch (error) {
      if (!signal?.aborted) setLoadError(error instanceof Error ? error.message : '暂时无法读取任务')
    }
  }, [])

  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    let refreshing = false
    const poll = async () => {
      if (refreshing) return
      refreshing = true
      await refreshJobs(controller.signal)
      refreshing = false
    }
    void readLocalConnections().then((result) => {
      if (controller.signal.aborted) return
      setConnections(result)
    }).catch(() => {
      if (!controller.signal.aborted) setConnections(undefined)
    })
    void getVideoHealth(controller.signal).then((result) => {
      if (!controller.signal.aborted) setHealth(result)
    }).catch(() => {
      if (!controller.signal.aborted) setHealth(undefined)
    })
    void poll()
    const timer = window.setInterval(() => void poll(), 2200)
    return () => {
      controller.abort()
      window.clearInterval(timer)
    }
  }, [open, refreshJobs])

  useEffect(() => {
    if (!open || !initialMode) return
    setMode(initialMode)
    setVideoId('')
    setReplicaPrompt('')
    setSegmentPrompts([])
    setPrompts([''])
    setImageIds([])
    setMessage('')
    if (!canvasVideo) return
    const controller = new AbortController()
    const sourceSignal = AbortSignal.any([controller.signal, signal])
    setSourceLoading(true)
    void (async () => {
      try {
        const blob = await canvasVideo.load()
        sourceSignal.throwIfAborted()
        const imported = await uploadStudioMedia(blob, canvasVideo.name, sourceSignal)
        if (sourceSignal.aborted) return
        setMedia(previous => [...previous, imported])
        setSourceNodes(previous => ({ ...previous, [imported.id]: canvasVideo.nodeId ?? canvasVideo.id }))
        setVideoId(imported.id)
      } catch (error) {
        if (!sourceSignal.aborted) setMessage(error instanceof Error ? error.message : '无法把所选视频导入工坊。')
      } finally {
        if (!sourceSignal.aborted) setSourceLoading(false)
      }
    })()
    return () => {
      controller.abort()
      setSourceLoading(false)
    }
  }, [open, initialMode, canvasVideo, signal])

  const displayedJobs = [...jobs].sort((left, right) => new Date(right.createdAt).getTime() - new Date(left.createdAt).getTime())
  const selectedJob = displayedJobs.find((job) => job.id === jobId) ?? displayedJobs[0]
  const showMuseReview = selectedJob && needsMuseReview(selectedJob)
  const allMedia = Array.from(new Map([...media, ...jobs.flatMap((job) => job.outputs)].map((item) => [item.id, item])).values())
  const videos = allMedia.filter(isVideo)
  const images = allMedia.filter((item) => !isVideo(item))
  const selectedVideo = videos.find((item) => item.id === videoId)
  const workflow = workflowLabels[mode]
  const videoLabel = mode === 'reference' ? '参考视频（可选）' : '源视频'
  const tailLimit = health?.limits.tailSegments ?? 10
  const mergeLimit = health?.limits.segments ?? 60
  const replicaCount = mode === 'replica' && selectedVideo?.duration && segmentSeconds ? Math.ceil(selectedVideo.duration / segmentSeconds) : 0
  const plannedSeconds = mode === 'replica' ? segmentSeconds : seconds
  const routeConfigured = health && (channel === 'custom' ? health.provider.customConfigured : health.provider.localConfigured ?? health.provider.configured)
  const routeSetupRequired = mode !== 'merge' && health?.ok === true && !routeConfigured
  const routeOffline = mode !== 'merge' && channel !== 'custom' && Boolean(connections && !connections.services[channel]?.online)
  const mediaToolRequired = health?.ffmpeg === false
  const canSubmit = (
    mode === 'reference' ? Boolean(singlePrompt.trim()) :
      mode === 'replica' ? Boolean(videoId && replicaPrompt.trim()) :
        mode === 'tail' ? Boolean(videoId) && prompts.every((item) => item.trim()) :
          mergeIds.length > 0
  ) && (mode === 'merge' || plannedSeconds !== '') && replicaCount <= mergeLimit && !routeSetupRequired && !mediaToolRequired &&
    !routeOffline && !sourceLoading

  function rememberMedia(imported: StudioMedia[]) {
    setMedia((previous) => [...previous, ...imported])
    const importedVideos = imported.filter(isVideo).map((item) => item.id)
    if (mode === 'merge') setMergeIds((previous) => [...previous, ...importedVideos].slice(0, mergeLimit))
    else if (importedVideos[0]) setVideoId(importedVideos[0])
    if (mode === 'reference' || mode === 'tail') {
      const importedImages = imported.filter((item) => !isVideo(item)).map((item) => item.id)
      setImageIds((previous) => Array.from(new Set([...previous, ...importedImages])).slice(0, 4))
    }
  }

  async function importMedia(entries: Array<{ name: string; nodeId?: string; load: () => Promise<Blob> }>) {
    if (!entries.length || working || sourceLoading) return
    setWorking('正在导入素材…')
    const imported: StudioMedia[] = []
    const failures: string[] = []
    for (const entry of entries) {
      try {
        const item = await uploadStudioMedia(await entry.load(), entry.name, signal)
        imported.push(item)
        const nodeId = entry.nodeId
        if (nodeId && isVideo(item)) setSourceNodes(previous => ({ ...previous, [item.id]: nodeId }))
      } catch (error) {
        failures.push(`${entry.name}：${error instanceof Error ? error.message : '导入失败'}`)
      }
    }
    rememberMedia(imported)
    setMessage(failures.length ? failures.join('；') : `已导入 ${imported.length} 个素材`)
    setWorking('')
  }

  function toggleImage(id: string) {
    setImageIds((previous) => previous.includes(id) ? previous.filter((image) => image !== id) : [...previous, id])
  }

  function moveClip(index: number, offset: number) {
    setMergeIds((previous) => {
      const next = [...previous]
      const destination = index + offset
      next[index] = previous[destination]
      next[destination] = previous[index]
      return next
    })
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!canSubmit || working || submitting.current) return
    const options = { channel, model: model.trim() || undefined, ratio: ratio || undefined, resolution: resolution || undefined }
    const selectedImages = imageIds.length ? imageIds : undefined
    const sourceNodeId = sourceNodes[videoId]
    const canvasSource: CanvasVideoSource | undefined = sourceNodeId ? { projectId, nodeId: sourceNodeId } : undefined
    let input: JobInput
    switch (mode) {
      case 'reference':
        input = { ...options, type: mode, prompt: singlePrompt.trim(), seconds: Number(seconds), videoId: videoId || undefined, imageIds: selectedImages, firstFrameId: firstFrameId || undefined }
        break
      case 'replica':
        input = {
          ...options, type: mode, sourceId: videoId, canvasSource, prompt: replicaPrompt.trim(),
          segmentSeconds: Number(segmentSeconds), precise,
          segmentPrompts: segmentPrompts.some((prompt) => prompt.trim()) ? segmentPrompts.slice(0, replicaCount) : undefined,
        }
        break
      case 'tail':
        input = { ...options, type: mode, sourceId: videoId, canvasSource, prompts: prompts.map((item) => item.trim()), imageIds: selectedImages, seconds: Number(seconds) }
        break
      case 'merge':
        input = { type: mode, mediaIds: mergeIds }
        break
    }
    submitting.current = true
    setWorking('正在创建任务…')
    setMessage('')
    const draft = JSON.stringify(input)
    const requestKey = submissionKeys.current.get(draft) ?? crypto.randomUUID()
    submissionKeys.current.set(draft, requestKey)
    try {
      const job = await submitVideoJob(input, requestKey)
      submissionKeys.current.delete(draft)
      setJobs((previous) => [job, ...previous.filter((item) => item.id !== job.id)])
      setJobId(job.id)
      setMessage('任务已加入队列')
    } catch (error) {
      setMessage(error instanceof VideoRequestError ? error.message : '任务回执未确认。请先刷新任务，原请求重试会使用同一编号。')
      await refreshJobs()
    } finally {
      submitting.current = false
      setWorking('')
    }
  }

  async function actOnJob(job: VideoJob, action: 'cancel' | 'retry', resubmit = false) {
    if (working) return
    setWorking(action === 'cancel' ? '正在取消任务…' : '正在更新任务…')
    setMessage('')
    try {
      const updated = await updateVideoJob(job.id, action, resubmit)
      setRetryConfirmation(undefined)
      setJobs((previous) => [updated, ...previous.filter((item) => item.id !== updated.id)])
      setJobId(updated.id)
    } catch (error) {
      if (error instanceof VideoRequestError && error.code === 'resubmit_requires_intent') setRetryConfirmation(job.id)
      setMessage(error instanceof Error ? error.message : '未能更新任务')
    } finally {
      setWorking('')
    }
  }

  async function insertMedia(job: VideoJob, items: StudioMedia[], continueFrom?: StudioMedia) {
    if (!items.length || working || inserting.current) return
    const origin = job.input && 'canvasSource' in job.input ? job.input.canvasSource : undefined
    const sourceNodeId = origin?.projectId === projectId ? origin.workflowNodeId ?? origin.nodeId : undefined
    const chain = Boolean(sourceNodeId && job.type === 'tail')
    const last = items[items.length - 1]
    const prefix = chain ? job.outputs.slice(0, job.outputs.findIndex(output => output.id === last.id) + 1) : items
    const labels = job.type === 'replica' || job.type === 'tail' ? prefix.map(item => {
      const step = job.steps.find(step => step.output?.id === item.id)
      const index = step?.id.match(/-(\d+)$/)?.[1] ?? (job.outputs.indexOf(item) + 1)
      return `${historyLabel(job.type)} · 第 ${index} 段`
    }) : undefined
    inserting.current = true
    setWorking('正在把成片写入画布…')
    try {
      const nodes = await onInsert(prefix, { sourceNodeId, chain, labels })
      setSourceNodes(previous => ({
        ...previous, ...Object.fromEntries(prefix.map((item, index) => [item.id, nodes[index]]).filter(([, nodeId]) => nodeId)),
      }))
      if (continueFrom) {
        setMode('tail')
        setVideoId(continueFrom.id)
        setPrompts([''])
        setMessage('已选中此段作为续接源，请填写下一段提示词。')
      } else setMessage('已将所选片段放到画布。')
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '无法写入画布')
    } finally {
      inserting.current = false
      setWorking('')
    }
  }

  return (
    <Dialog.Root open={open} onOpenChange={(value) => { if (!value) onClose() }}>
      <Dialog.Portal>
        <Dialog.Overlay className="cw-video-studio-overlay" />
        <Dialog.Content
          className="cw-video-studio"
          data-canvas-shortcuts-ignore
          aria-describedby={undefined}
          onEscapeKeyDown={(event) => event.stopPropagation()}
          onOpenAutoFocus={() => { opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null }}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            if (opener.current?.isConnected) opener.current.focus({ preventScroll: true })
          }}
        >
      <header className="cw-studio-heading">
        <Dialog.Title>视频工坊</Dialog.Title>
        <span className={`cw-studio-health ${health?.provider.configured ? 'cw-studio-health-ready' : ''}`}>
          {health?.provider.configured ? '生成渠道已配置' : health?.ok ? '未配置生成渠道' : loadError ? '视频服务未连接' : '正在连接视频服务'}
        </span>
        <Dialog.Close className="cw-studio-dismiss" aria-label="关闭视频工坊">关闭</Dialog.Close>
      </header>

      <nav className="cw-studio-modes" aria-label="视频流程">
        {(Object.keys(workflowLabels) as VideoWorkflowKind[]).map((kind) => (
          <button type="button" key={kind} disabled={Boolean(working) || sourceLoading} aria-pressed={mode === kind} onClick={() => { setMode(kind); setMessage('') }}>
            {workflowLabels[kind].name}
          </button>
        ))}
      </nav>

      <div className="cw-studio-content">
        <form className="cw-studio-compose" onSubmit={handleSubmit}>
          <div className="cw-studio-section-title">
            <h3>{workflow.name}</h3>
            <p>{workflow.hint}</p>
          </div>

          <input
            ref={fileInput}
            type="file"
            accept={mode === 'replica' || mode === 'merge' ? 'video/*,.mkv' : 'video/*,image/png,image/jpeg,image/webp,.mkv'}
            multiple
            hidden
            onChange={(event) => {
              const files = Array.from(event.target.files ?? [])
              event.target.value = ''
              void importMedia(files.map((file) => ({ name: file.name, load: async () => file })))
            }}
          />
          <div className="cw-studio-actions">
            <button type="button" disabled={Boolean(working) || sourceLoading} onClick={() => fileInput.current?.click()}>上传素材</button>
            {sources.length > 0 && (
              <button type="button" disabled={Boolean(working) || sourceLoading} onClick={() => void importMedia(sources)}>
                导入画布选中素材（{sources.length}）
              </button>
            )}
          </div>

          {mode === 'merge' ? (
            <div className="cw-studio-merge">
              <label>
                添加待合成视频
                <select value="" disabled={mergeIds.length >= mergeLimit} onChange={(event) => setMergeIds((previous) => [...previous, event.target.value])}>
                  <option value="" disabled>{videos.length ? '选择视频' : '先上传视频或使用已生成片段'}</option>
                  {videos.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                </select>
              </label>
              {mergeIds.length > 0 && (
                <ol className="cw-studio-clips" aria-label="成片顺序">
                  {mergeIds.map((id, index) => (
                    <li key={`${id}-${index}`}>
                      <span>{videos.find((item) => item.id === id)?.name ?? '视频片段'}</span>
                      <button type="button" disabled={index === 0} onClick={() => moveClip(index, -1)} aria-label={`上移第 ${index + 1} 段`}>上移</button>
                      <button type="button" disabled={index === mergeIds.length - 1} onClick={() => moveClip(index, 1)} aria-label={`下移第 ${index + 1} 段`}>下移</button>
                      <button type="button" onClick={() => setMergeIds((previous) => previous.filter((_, position) => position !== index))} aria-label={`移除第 ${index + 1} 段`}>移除</button>
                    </li>
                  ))}
                </ol>
              )}
            </div>
          ) : (
            <>
              <label>
                {videoLabel}
                <select aria-label={videoLabel} value={videoId} disabled={sourceLoading} onChange={(event) => setVideoId(event.target.value)} required={mode !== 'reference'}>
                  <option value="">{mode === 'reference' ? '不指定' : '从已导入素材选择'}</option>
                  {videos.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                </select>
              </label>
              {selectedVideo && (
                <>
                  <div className="cw-studio-source-preview">
                    <video src={studioMediaUrl(selectedVideo.id)} controls preload="metadata" aria-label="所选源视频预览" />
                    <span>{formatDuration(selectedVideo.duration)}{selectedVideo.width && selectedVideo.height ? ` · ${selectedVideo.width} × ${selectedVideo.height}` : ''}</span>
                  </div>
                  <ChongwuFrameReview key={selectedVideo.id} videoId={selectedVideo.id} signal={signal} onInsert={onInsertFrames} onDescribe={onDescribeFrames} />
                </>
              )}

              {mode !== 'replica' && images.length > 0 && (
                <fieldset className="cw-studio-references">
                  <legend>参考图（最多 4 张）</legend>
                  {images.map((item) => (
                    <label key={item.id}>
                      <input type="checkbox" checked={imageIds.includes(item.id)} disabled={!imageIds.includes(item.id) && imageIds.length >= 4} onChange={() => toggleImage(item.id)} />
                      {item.name}
                    </label>
                  ))}
                </fieldset>
              )}
              {mode === 'reference' && images.length > 0 && (
                <label>
                  首帧图片（可选）
                  <select value={firstFrameId} onChange={(event) => setFirstFrameId(event.target.value)}>
                    <option value="">不指定</option>
                    {images.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                  </select>
                </label>
              )}

              {mode === 'tail' ? (
                <div className="cw-studio-tail">
                  {prompts.map((prompt, index) => (
                    <div className="cw-studio-tail-row" key={index}>
                      <label>
                        第 {index + 1} 段提示词
                        <textarea value={prompt} required rows={3} onChange={(event) => {
                          const value = event.target.value
                          setPrompts((previous) => previous.map((item, position) => position === index ? value : item))
                        }} placeholder="描述当前动作怎样延续下去" />
                      </label>
                      {prompts.length > 1 && <button type="button" onClick={() => setPrompts((previous) => previous.filter((_, position) => position !== index))}>移除</button>}
                    </div>
                  ))}
                  <button type="button" disabled={prompts.length >= tailLimit} onClick={() => setPrompts((previous) => [...previous, ''])}>添加一段</button>
                  <p>本批最多 {tailLimit} 段。完成后可用最后一段继续下一批。</p>
                </div>
              ) : (
                <label>
                  {mode === 'replica' ? '复刻与修改要求' : '提示词'}
                  <textarea
                    rows={4}
                    required
                    value={mode === 'replica' ? replicaPrompt : singlePrompt}
                    onChange={(event) => (mode === 'replica' ? setReplicaPrompt : setSinglePrompt)(event.target.value)}
                    placeholder={mode === 'replica' ? '说明要保留的动作、镜头和需要改动的部分' : '描述主体、动作、环境和镜头运动'}
                  />
                </label>
              )}

              {mode === 'replica' && replicaCount > 0 && replicaCount <= mergeLimit && (
                <details className="cw-studio-advanced cw-studio-segment-prompts">
                  <summary>逐段提示词{segmentPrompts.some((prompt) => prompt.trim()) ? `（填写了 ${segmentPrompts.slice(0, replicaCount).filter((prompt) => prompt.trim()).length} 段）` : '（可选）'}</summary>
                  <p>留空的片段使用上方的通用复刻要求。</p>
                  {Array.from({ length: replicaCount }, (_, index) => (
                    <label key={index}>
                      第 {index + 1} 段
                      <textarea rows={2} maxLength={12000} value={segmentPrompts[index] ?? ''} onChange={(event) => {
                        const value = event.target.value
                        setSegmentPrompts((previous) => Array.from({ length: Math.max(previous.length, index + 1) }, (_, position) => position === index ? value : previous[position] ?? ''))
                      }} />
                    </label>
                  ))}
                </details>
              )}

              <div className="cw-studio-fields">
                <label>
                  生成线路
                  <select value={channel} onChange={(event) => setChannel(event.target.value as VideoChannel)}>
                    <option value="muse">崇伍 Muse</option>
                    <option value="custom">自定义渠道</option>
                  </select>
                </label>
                <label>
                  {mode === 'reference' ? '时长（秒）' : '每段时长（秒）'}
                  <input type="number" min={4} max={10} required value={plannedSeconds} onChange={(event) => (mode === 'replica' ? setSegmentSeconds : setSeconds)(event.target.value === '' ? '' : event.target.valueAsNumber)} />
                </label>
                <label>
                  画幅
                  <select value={ratio} onChange={(event) => setRatio(event.target.value)}>
                    <option value="">按工作流默认</option>
                    <option value="16:9">16:9 横屏</option>
                    <option value="9:16">9:16 竖屏</option>
                    <option value="1:1">1:1 方形</option>
                    <option value="4:3">4:3</option>
                    <option value="3:4">3:4</option>
                    <option value="21:9">21:9</option>
                  </select>
                </label>
              </div>
              <details className="cw-studio-advanced">
                <summary>更多参数</summary>
                <div className="cw-studio-fields">
                  <label>模型 ID<input value={model} onChange={(event) => setModel(event.target.value)} placeholder="使用当前线路默认模型" /></label>
                  <label>
                    分辨率
                    <select value={resolution} onChange={(event) => setResolution(event.target.value)}>
                      <option value="">按工作流默认</option>
                      <option value="480p">480p</option>
                      <option value="720p">720p</option>
                      <option value="1080p">1080p</option>
                    </select>
                  </label>
                </div>
                {mode === 'replica' && <label className="cw-studio-check"><input type="checkbox" checked={precise} onChange={(event) => setPrecise(event.target.checked)} />精确复刻</label>}
              </details>
            </>
          )}

          <footer className="cw-studio-submit">
            <button type="submit" className="cw-studio-primary" disabled={!canSubmit || Boolean(working)}>
              {mode === 'merge' ? '开始合成' : mode === 'replica' ? '开始分段复刻' : mode === 'tail' ? '开始尾帧续接' : '提交生成任务'}
            </button>
            {routeSetupRequired && <p>请先在设置里连接生成渠道。</p>}
            {routeOffline && <p>这条 Muse 线路当前离线，请选择在线线路。</p>}
            {mediaToolRequired && <p>本地 FFmpeg 或 FFprobe 未就绪，暂时无法处理视频素材。</p>}
            {replicaCount > 0 && <p>{replicaCount > mergeLimit ? `预计拆成 ${replicaCount} 段，超过 ${mergeLimit} 段上限。` : `预计拆成 ${replicaCount} 段。`}</p>}
          </footer>
        </form>

        <aside className="cw-studio-monitor" aria-label="任务与成片">
          <div className="cw-studio-section-title">
            <div className="cw-studio-title-row">
              <h3>任务与成片</h3>
              <button type="button" onClick={() => void refreshJobs()}>刷新任务</button>
            </div>
            {loadError && <p role="status">任务列表暂不可用。{loadError}</p>}
          </div>

          {displayedJobs.length > 0 ? (
            <>
              <label>
                历史任务
                <select value={selectedJob?.id ?? ''} onChange={(event) => setJobId(event.target.value)}>
                  {displayedJobs.map((job) => <option key={job.id} value={job.id}>{formatDate(job.createdAt)} · {historyLabel(job.type)} · {stateLabel(job.status)}</option>)}
                </select>
              </label>
              {selectedJob && (
                <article className="cw-studio-job">
                  <div className="cw-studio-title-row">
                    <h4 title={jobTitle(selectedJob)}>{jobTitle(selectedJob)}</h4>
                    <span className="cw-studio-state" data-state={selectedJob.status}>{stateLabel(selectedJob.status)}</span>
                  </div>
                  {selectedJob.status === 'approval' && !showMuseReview && <p>请在原生成渠道完成确认，然后回到工坊查看本任务。</p>}
                  {selectedJob.status === 'unknown' && <p>上游回执尚未确认。使用「检查原任务」核对已有提交，避免重复生成。</p>}
                  {showMuseReview && (
                    <>
                      <p>{selectedJob.status === 'approval' ? 'Muse 已提示需要本人确认，请在原页面完成审批后回到工坊。' : '成片尚未取回。可在 Muse 核对原任务，如页面提示审批，请在该页面确认。'}</p>
                      <div className="cw-studio-actions">
                        {selectedJob.input && 'channel' in selectedJob.input && selectedJob.input.channel === 'muse' && selectedJob.steps.some(step => step.taskId && step.status !== 'done')
                          ? <button type="button" onClick={() => {
                              const step = selectedJob.steps.find(item => item.status === 'approval' && item.taskId) ?? selectedJob.steps.find(item => item.taskId && item.status !== 'done')
                              if (step?.taskId) void openMuseVideoTask(step.taskId).catch(error => setMessage(error instanceof Error ? error.message : '无法打开原 Muse 对话。'))
                            }}>打开 Muse 原对话</button>
                          : <a href="https://muse.ai/" target="_blank" rel="noreferrer">查看 Muse</a>}
                      </div>
                    </>
                  )}
                  {selectedJob.error?.message && <p className="cw-studio-error">{selectedJob.error.message}</p>}
                  {selectedJob.steps.length > 0 && (
                    <ol className="cw-studio-steps">
                      {selectedJob.steps.map((step) => (
                        <li key={step.id}>
                          <span>{step.message || step.kind}</span>
                          <span>{stateLabel(step.status)}</span>
                          {step.taskId && <div>接口任务号 <code>{step.taskId}</code></div>}
                          {step.error?.message && <small>{step.error.message}</small>}
                        </li>
                      ))}
                    </ol>
                  )}
                  <div className="cw-studio-actions">
                    {activeStates.includes(selectedJob.status) && <button type="button" disabled={Boolean(working)} onClick={() => void actOnJob(selectedJob, 'cancel')}>取消任务</button>}
                    {selectedJob.status === 'unknown' && <button type="button" disabled={Boolean(working)} onClick={() => void actOnJob(selectedJob, 'retry')}>检查原任务</button>}
                    {(selectedJob.status === 'failed' || selectedJob.status === 'cancelled') && retryConfirmation !== selectedJob.id && (
                      <button type="button" disabled={Boolean(working)} onClick={() => void actOnJob(selectedJob, 'retry')}>{selectedJob.type === 'merge' || selectedJob.type === 'compose' ? '重试合成' : '恢复任务'}</button>
                    )}
                    {retryConfirmation === selectedJob.id && (
                      <button type="button" disabled={Boolean(working)} onClick={() => void actOnJob(selectedJob, 'retry', true)}>确认重新生成失败片段</button>
                    )}
                  </div>
                </article>
              )}
            </>
          ) : <p className="cw-studio-empty">提交任务后，可以在这里跟踪进度并取回成片。</p>}

          {selectedJob && selectedJob.outputs.length > 0 && (
            <section className="cw-studio-outputs" aria-label="输出视频">
              {selectedJob.outputs.length > 1 && (
                <div className="cw-studio-actions">
                  <button type="button" disabled={Boolean(working)} onClick={() => void insertMedia(selectedJob, selectedJob.outputs)}>全部添加到画布</button>
                  <button type="button" onClick={() => { setMergeIds(selectedJob.outputs.map((item) => item.id)); setMode('merge') }}>按顺序合成</button>
                </div>
              )}
              {selectedJob.outputs.map((item) => (
                <article className="cw-studio-output" key={item.id}>
                  <video controls preload="none" src={studioMediaUrl(item.id)} aria-label={item.name} />
                  <h4>{item.name}</h4>
                  <div className="cw-studio-actions">
                    <button type="button" disabled={Boolean(working)} onClick={() => void insertMedia(selectedJob, [item])}>添加到画布</button>
                    <button type="button" disabled={Boolean(working) || sourceLoading} onClick={() => void insertMedia(selectedJob, [item], item)}>从此段继续</button>
                    <a href={`${studioMediaUrl(item.id)}?download=1`} download={item.name}>下载视频</a>
                  </div>
                </article>
              ))}
            </section>
          )}
        </aside>
      </div>

      <div className="cw-studio-feedback" role="status" aria-live="polite">{working || (sourceLoading ? '正在导入选中的画布视频…' : message)}</div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
