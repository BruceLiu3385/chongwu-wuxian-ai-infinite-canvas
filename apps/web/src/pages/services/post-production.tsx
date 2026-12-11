import { useEffect, useState } from 'react'

type Media = { id: string; url: string; name: string; type: string; duration?: number }
type Job = { id: string; status: string; outputs: Media[]; steps: { message: string }[]; error?: { message: string } }
type Clip = { key: string; video?: Media; voice?: Media; start: string; end: string; fit: 'voice' | 'video'; keepAudio: boolean }

const api = '/cw/video'
const button = 'rounded-md border border-border px-3 py-1.5 text-sm hover:bg-accent disabled:opacity-50'
const input = 'w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm'
const newClip = (): Clip => ({ key: crypto.randomUUID(), start: '', end: '', fit: 'voice', keepAudio: false })
const active = (job: Job | undefined) => job?.status === 'queued' || job?.status === 'running'

async function request<T>(route: string, init?: RequestInit): Promise<T> {
  const response = await fetch(api + route, init)
  const data = await response.json()
  if (!response.ok) throw new Error(data.error?.message || '本机合成服务暂时不可用。')
  return data as T
}

function FilePick({ label, accept, onFile }: { label: string; accept: string; onFile: (file: File) => void }) {
  return (
    <label className={`${button} cursor-pointer focus-within:ring-2 focus-within:ring-ring`}>
      {label}
      <input className="sr-only" type="file" accept={accept} onChange={(event) => {
        const file = event.currentTarget.files?.[0]
        event.currentTarget.value = ''
        if (file) onFile(file)
      }} />
    </label>
  )
}

export function PostProduction() {
  const [clips, setClips] = useState<Clip[]>(() => [newClip()])
  const [available, setAvailable] = useState<Media[]>([])
  const [soundtrack, setSoundtrack] = useState<Media>()
  const [replaceSoundtrack, setReplaceSoundtrack] = useState(false)
  const [soundtrackVolume, setSoundtrackVolume] = useState(0.2)
  const [subtitleMode, setSubtitleMode] = useState<'none' | 'chapters' | 'srt'>('none')
  const [subtitles, setSubtitles] = useState('')
  const [job, setJob] = useState<Job>()
  const [error, setError] = useState('')
  const [uploading, setUploading] = useState(0)
  const [starting, setStarting] = useState(false)

  useEffect(() => {
    let alive = true
    const selected = new URLSearchParams(window.location.search).get('media')
    request<{ media: Media[] }>('/media?kind=video').then(({ media }) => {
      if (!alive) return
      setAvailable(media)
      const video = media.find((item) => item.id === selected)
      if (video) setClips((current) => current.map((clip, index) => index === 0 && !clip.video ? { ...clip, video } : clip))
    }).catch(() => {})
    return () => { alive = false }
  }, [])

  useEffect(() => {
    if (!job || !active(job)) return
    const id = job.id
    let alive = true
    const timer = window.setTimeout(() => {
      request<Job>(`/jobs/${id}`).then((next) => { if (alive) setJob(next) }).catch((cause: Error) => {
        if (alive) { setError(cause.message); setJob((current) => current ? { ...current } : current) }
      })
    }, 1500)
    return () => { alive = false; window.clearTimeout(timer) }
  }, [job])

  function update(key: string, values: Partial<Clip>) {
    setClips((current) => current.map((clip) => clip.key === key ? { ...clip, ...values } : clip))
  }

  function move(index: number, direction: number) {
    setClips((current) => {
      const reordered = [...current]
      const other = index + direction
      const clip = reordered[index]
      reordered[index] = reordered[other]
      reordered[other] = clip
      return reordered
    })
  }

  async function upload(file: File, store: (media: Media) => void) {
    setError('')
    setUploading((count) => count + 1)
    try {
      store(await request<Media>(`/media?name=${encodeURIComponent(file.name)}`, {
        method: 'POST', body: file, headers: { 'Content-Type': file.type || 'application/octet-stream' },
      }))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '素材导入失败。')
    } finally {
      setUploading((count) => count - 1)
    }
  }

  async function compose() {
    setError('')
    setStarting(true)
    try {
      const next = await request<Job>('/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify({
          type: 'compose', clips: clips.map((clip) => ({ mediaId: clip.video?.id,
            start: clip.start ? Number(clip.start) : undefined, end: clip.end ? Number(clip.end) : undefined,
            voiceId: clip.voice?.id, fit: clip.fit, originalVolume: clip.voice ? Number(clip.keepAudio) : undefined })),
          soundtrackId: soundtrack?.id, soundtrackVolume, replaceSoundtrack,
          subtitles: subtitleMode !== 'none' && subtitles.trim() ? { format: subtitleMode, text: subtitles } : undefined,
        }),
      })
      setJob(next)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '合成任务未能启动。')
    } finally {
      setStarting(false)
    }
  }

  const output = job?.outputs[0]
  return (
    <section className="space-y-5" aria-label="后期合成">
      <div className="space-y-3">
        {clips.map((clip, index) => (
          <fieldset key={clip.key} className="min-w-0 space-y-3 rounded-lg border border-border p-4">
            <legend className="px-1 text-sm font-medium">片段 {index + 1}</legend>
            <div className="flex flex-wrap items-center gap-2">
              <FilePick label="导入视频" accept="video/*,.mkv,.mov" onFile={(file) => void upload(file, (video) => update(clip.key, { video, start: '', end: '' }))} />
              {available.length > 0 && <select aria-label="选择工作区视频" className="max-w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm" value={available.some((item) => item.id === clip.video?.id) ? clip.video?.id : ''} onChange={(event) => {
                const video = available.find((item) => item.id === event.target.value)
                if (video) update(clip.key, { video, start: '', end: '' })
              }}><option value="">选择工作区视频</option>{available.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select>}
              <button type="button" className={button} onClick={() => move(index, -1)} disabled={index < 1}>上移</button>
              <button type="button" className={button} onClick={() => move(index, 1)} disabled={index === clips.length - 1}>下移</button>
              <button type="button" className={button} onClick={() => setClips((current) => current.filter((item) => item.key !== clip.key))} disabled={clips.length === 1}>移除</button>
            </div>
            {clip.video && <p className="truncate text-sm text-muted-foreground" title={clip.video.name}>{clip.video.name}{clip.video.duration ? ` · ${clip.video.duration.toFixed(2)} 秒` : ''}</p>}
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="space-y-1 text-sm">裁切起点（秒）<input className={input} type="number" min="0" max={clip.video?.duration} step="0.01" placeholder="0" value={clip.start} onChange={(event) => update(clip.key, { start: event.target.value })} /></label>
              <label className="space-y-1 text-sm">裁切终点（秒）<input className={input} type="number" min="0" max={clip.video?.duration} step="0.01" placeholder="视频结束" value={clip.end} onChange={(event) => update(clip.key, { end: event.target.value })} /></label>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <FilePick label="导入配音" accept="audio/*,.m4a,.flac" onFile={(file) => void upload(file, (voice) => update(clip.key, { voice }))} />
              {clip.voice && <>
                <span className="text-sm" title={clip.voice.name}>{clip.voice.name}</span>
                <select aria-label="画面与配音时长" className="rounded-md border border-border bg-background px-2 py-1.5 text-sm" value={clip.fit} onChange={(event) => update(clip.key, { fit: event.target.value === 'video' ? 'video' : 'voice' })}><option value="voice">按配音对齐</option><option value="video">保留画面时长</option></select>
                <label className="flex items-center gap-1.5 text-sm"><input type="checkbox" checked={clip.keepAudio} onChange={(event) => update(clip.key, { keepAudio: event.target.checked })} />保留原声</label>
                <button type="button" className={button} onClick={() => update(clip.key, { voice: undefined })}>移除配音</button>
              </>}
            </div>
          </fieldset>
        ))}
        <button type="button" className={button} disabled={clips.length >= 60} onClick={() => setClips((current) => [...current, newClip()])}>添加片段</button>
      </div>

      <div className="space-y-3 rounded-lg border border-border p-4">
        <div className="flex flex-wrap items-center gap-3">
          <FilePick label="导入整片音轨" accept="audio/*,.m4a,.flac" onFile={(file) => void upload(file, setSoundtrack)} />
          {soundtrack && <><span className="text-sm">{soundtrack.name}</span><button type="button" className={button} onClick={() => setSoundtrack(undefined)}>移除音轨</button></>}
        </div>
        {soundtrack && <div className="flex flex-wrap items-center gap-3 text-sm">
          <label className="flex items-center gap-2"><input type="checkbox" checked={replaceSoundtrack} onChange={(event) => setReplaceSoundtrack(event.target.checked)} />替换整片原声和配音</label>
          <label className="flex items-center gap-2">音量 <input type="range" min="0" max="1" step="0.05" value={soundtrackVolume} onChange={(event) => setSoundtrackVolume(Number(event.target.value))} />{Math.round(soundtrackVolume * 100)}%</label>
        </div>}
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-sm">字幕<select className="rounded-md border border-border bg-background px-2 py-1.5" value={subtitleMode} onChange={(event) => setSubtitleMode(event.target.value as typeof subtitleMode)}><option value="none">无字幕</option><option value="chapters">按片段</option><option value="srt">SRT</option></select></label>
          <FilePick label="导入 SRT" accept=".srt,text/plain" onFile={(file) => { void file.text().then((value) => { setSubtitles(value); setSubtitleMode('srt') }).catch(() => setError('字幕文件读取失败。')) }} />
        </div>
        {subtitleMode !== 'none' && <textarea aria-label="字幕内容" className={input} rows={5} value={subtitles} onChange={(event) => setSubtitles(event.target.value)} placeholder={subtitleMode === 'chapters' ? '每个片段填写一段字幕，用独立的一行 --- 分隔。' : '粘贴带时间码的 SRT 字幕。'} />}
      </div>
      <div className="space-y-3" aria-live="polite">
        <button type="button" className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50" disabled={starting || uploading > 0 || active(job) || clips.some((clip) => !clip.video)} onClick={() => void compose()}>合成 MP4</button>
        {uploading > 0 && <p className="text-sm text-muted-foreground">正在导入素材。</p>}
        {(error || job?.error) && <p className="text-sm text-destructive" role="alert">{error || job?.error?.message}</p>}
        {active(job) && <p className="text-sm text-muted-foreground">{job?.steps[0]?.message || '等待本机合成。'}</p>}
        {output && <><video src={output.url} controls className="max-h-96 w-full rounded-lg bg-black" /><a className={button} href={`${output.url}?download=1`}>下载 MP4</a></>}
      </div>
    </section>
  )
}

export default PostProduction
