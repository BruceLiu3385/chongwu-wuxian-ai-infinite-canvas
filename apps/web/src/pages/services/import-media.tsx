import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { jsonPost, request } from './api'

type Media = { id: string; name: string; type: string; url: string; duration?: number }
type SearchResult = { url: string; title: string; author: string }
type Health = { available: boolean; publicImport: boolean; platforms: { id: string; name: string }[] }

const field = 'min-w-0 rounded-md border border-border bg-background px-3 py-2 text-sm'
const button = 'rounded-md border border-border px-3 py-2 text-sm hover:bg-accent disabled:opacity-50'
const maxMediaBytes = 512 * 1024 ** 2

function directMediaUrl(value: string) {
  let url: URL
  try { url = new URL(value.trim()) }
  catch { throw new Error('请输入完整的 HTTPS 媒体链接。') }
  const publicHost = /^[a-z\d-]+(?:\.[a-z\d-]+)*\.[a-z]{2,63}$/i.test(url.hostname) && !/\.(localhost|local|internal|test|invalid)$/i.test(url.hostname)
  if (url.protocol !== 'https:' || url.port || url.username || url.password || !publicHost || !/\.(mp4|mov|webm|mkv|mp3|wav|m4a|flac|ogg|png|jpe?g|webp)$/i.test(url.pathname)) {
    throw new Error('请输入公开 HTTPS 直链，地址应指向视频、图片或音频文件。')
  }
  return url
}

async function directBlob(url: URL) {
  let response: Response
  try { response = await fetch(url, { mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', signal: AbortSignal.timeout(120_000) }) }
  catch { throw new Error('浏览器无法直接读取此链接。请确认来源允许跨域读取，或从本机导入文件。') }
  if (!response.ok || !response.body) throw new Error('媒体链接下的文件暂不可用。')
  const size = Number(response.headers.get('content-length'))
  if (size > maxMediaBytes) throw new Error('媒体文件超过 512 MiB。')
  const reader = response.body.getReader()
  const chunks: Uint8Array<ArrayBuffer>[] = []
  let received = 0
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      received += part.value.byteLength
      if (received > maxMediaBytes) {
        await reader.cancel()
        throw new Error('媒体文件超过 512 MiB。')
      }
      chunks.push(new Uint8Array(part.value))
    }
  } finally { reader.releaseLock() }
  return new Blob(chunks, { type: response.headers.get('Content-Type') || 'application/octet-stream' })
}

export function ImportMedia() {
  const [health, setHealth] = useState<Health>()
  const [platform, setPlatform] = useState('bilibili')
  const [query, setQuery] = useState('')
  const [text, setText] = useState('')
  const [direct, setDirect] = useState(false)
  const [busy, setBusy] = useState('')
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [page, setPage] = useState(1)
  const [publicSearch, setPublicSearch] = useState('')
  const [results, setResults] = useState<SearchResult[]>([])
  const [media, setMedia] = useState<Media[]>([])

  useEffect(() => {
    let current = true
    void request('/cw/import/health').then((response) => response.json()).then((next: Health) => { if (current) setHealth(next) }).catch(() => {})
    void request('/cw/video/media?origin=import').then((response) => response.json()).then((next: { media: Media[] }) => { if (current) setMedia(next.media) }).catch(() => {})
    return () => { current = false }
  }, [])

  async function run(action: string, perform: () => Promise<void>) {
    setBusy(action)
    setError('')
    setNotice('')
    try { await perform() }
    catch (cause) { setError(cause instanceof Error ? cause.message : '素材操作未完成。') }
    finally { setBusy('') }
  }

  const store = (items: Media[], failed = 0) => {
    setMedia((current) => [...items, ...current.filter((item) => !items.some((incoming) => incoming.id === item.id))])
    setNotice(`已导入 ${items.length} 个素材。${failed ? `有 ${failed} 个文件未能导入。` : ''}`)
  }

  function importLink(link: string, isDirect = false) {
    return run('import', async () => {
      if (isDirect) {
        const url = directMediaUrl(link)
        const blob = await directBlob(url)
        const name = url.pathname.split('/').at(-1) || '公开素材'
        const response = await request(`/cw/video/media?origin=import&name=${encodeURIComponent(name)}`, { method: 'POST', body: blob })
        store([await response.json()])
      } else {
        const response = await request('/cw/import/link', jsonPost({ text: link }))
        const received = await response.json() as { media: Media[]; failed: number }
        store(received.media, received.failed)
      }
    })
  }

  function search(usePublisherSession: boolean, currentPage = 1) {
    return run('search', async () => {
      const response = await request('/cw/import/search', jsonPost({ platform, query, page: currentPage, usePublisherSession }))
      const found = await response.json() as { searchUrl: string; results: SearchResult[] }
      setPublicSearch(found.searchUrl)
      setResults(found.results)
      setPage(usePublisherSession ? currentPage : 1)
      if (usePublisherSession && !found.results.length) setNotice('没有找到可导入的公开作品。')
    })
  }

  function resetSearch() { setPublicSearch(''); setResults([]); setPage(1) }

  return (
    <section className="space-y-5" aria-label="导入素材">
      <fieldset className="space-y-3 rounded-lg border border-border p-4">
        <legend className="px-1 text-sm font-medium">链接导入</legend>
        <div className="flex flex-wrap gap-3 text-sm">
          <label className="flex items-center gap-1.5"><input type="radio" name="cw-import-kind" checked={!direct} onChange={() => setDirect(false)} />公开作品</label>
          <label className="flex items-center gap-1.5"><input type="radio" name="cw-import-kind" checked={direct} onChange={() => setDirect(true)} />媒体文件直链</label>
        </div>
        <label className="block space-y-1 text-sm">{direct ? '文件地址' : '分享链接'}<textarea className={`${field} block w-full`} rows={2} value={text} onChange={(event) => setText(event.target.value)} placeholder={direct ? '粘贴公开 HTTPS 视频、图片或音频直链' : '粘贴公开视频或图文作品的分享链接'} /></label>
        {!direct && health && !health.publicImport && <p className="text-sm text-muted-foreground">本机发布器暂不可用于公开导入。启动后可重新打开此页。</p>}
        <button type="button" className={button} disabled={!!busy || !text.trim()} onClick={() => void importLink(text, direct)}>{busy === 'import' ? '导入中…' : '导入到素材库'}</button>
      </fieldset>

      <fieldset className="space-y-3 rounded-lg border border-border p-4">
        <legend className="px-1 text-sm font-medium">搜索公开作品</legend>
        <div className="flex flex-wrap gap-2">
          <select className={field} aria-label="搜索平台" value={platform} onChange={(event) => { setPlatform(event.target.value); resetSearch() }}>
            {(health?.platforms || [{ id: 'bilibili', name: 'B站' }, { id: 'douyin', name: '抖音' }, { id: 'kuaishou', name: '快手' }, { id: 'xhs', name: '小红书' }, { id: 'tiktok', name: 'TikTok' }, { id: 'twitter', name: 'X' }]).map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
          <input className={`${field} flex-1`} aria-label="搜索关键词" placeholder="关键词" maxLength={72} value={query} onChange={(event) => { setQuery(event.target.value); resetSearch() }} />
          <button type="button" className={button} disabled={!!busy || !query.trim()} onClick={() => void search(false)}>获取公开搜索入口</button>
          <button type="button" className={button} disabled={!!busy || !query.trim()} onClick={() => void search(true)}>用本机账号搜索</button>
        </div>
        <p className="text-sm text-muted-foreground">用本机账号搜索会使用发布器里已登录的该平台会话。</p>
        {publicSearch && <a className="text-sm text-primary underline underline-offset-4" href={publicSearch} target="_blank" rel="noreferrer">打开平台搜索页</a>}
        {results.length > 0 && <>
          <ul className="divide-y divide-border">
            {results.map((item, index) => <li key={item.url} className="flex items-center justify-between gap-3 py-2 text-sm">
              <a className="min-w-0 truncate hover:underline" href={item.url} target="_blank" rel="noreferrer" title={item.url}>{item.title || `作品 ${index + 1}`}{item.author && ` · ${item.author}`}</a>
              <button type="button" className={button} disabled={!!busy} onClick={() => void importLink(item.url)}>导入</button>
            </li>)}
          </ul>
          <div className="flex gap-2"><button type="button" className={button} disabled={!!busy || page < 2} onClick={() => void search(true, page - 1)}>上一页</button><button type="button" className={button} disabled={!!busy || page >= 20} onClick={() => void search(true, page + 1)}>下一页</button></div>
        </>}
      </fieldset>

      <div aria-live="polite" className="text-sm">
        {busy === 'search' && <p>正在搜索。</p>}
        {notice && <p>{notice}</p>}
        {error && <p className="text-destructive" role="alert">{error}</p>}
      </div>
      {media.length > 0 && <div className="grid gap-3 sm:grid-cols-2">
        {media.map((item) => <article key={item.id} className="min-w-0 space-y-2 rounded-lg border border-border p-3">
          <h3 className="truncate text-sm font-medium" title={item.name}>{item.name}</h3>
          {item.type.startsWith('video/') ? <video src={item.url} controls preload="metadata" className="max-h-52 w-full rounded-md bg-black" /> : item.type.startsWith('image/') ? <img src={item.url} alt={item.name} loading="lazy" className="max-h-52 w-full rounded-md object-contain" /> : <audio src={item.url} controls preload="metadata" className="w-full" />}
          <div className="flex flex-wrap gap-2">
            <a className={button} href={`${item.url}?download=1`}>下载</a>
            {item.type.startsWith('video/') && <Link className={button} to={`/services?tab=post&media=${item.id}`}>用于后期合成</Link>}
          </div>
        </article>)}
      </div>}
    </section>
  )
}

export default ImportMedia
