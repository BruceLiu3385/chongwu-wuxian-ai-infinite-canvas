import { createModelChannel, createModelGroup, updateChannels, useConfigStore } from '@workbench/stores/use-config-store'
import { nativeCodexImageBasePath, nativeCodexImageGroup, nativeCodexImageModel } from '@workbench/services/api/codex-image'
import { nativeMuseImageModel } from '@workbench/services/api/muse-image'

export type MuseAccount = {
  id: string
  label: string
  state: 'ready' | 'login_required' | 'unverified' | 'unavailable'
  message?: string
}
export type MuseAccounts = { accounts: MuseAccount[]; defaultId?: string; online: boolean }
export type LocalConnections = {
  services: Record<string, { online: boolean }>
  systemVoice: boolean
  museAccounts: MuseAccounts
}
export type LocalCodex = { state: string; method?: string }

async function readLocal<T>(path: string): Promise<T> {
  const res = await fetch(path, {cache: 'no-store', signal: AbortSignal.timeout(8000)})
  if (!res.ok || !res.headers.get('content-type')?.includes('application/json')) throw Error('本机服务未响应，请重新检测。')
  return res.json() as Promise<T>
}

export const readLocalConnections = () => readLocal<LocalConnections>('/cw/services')
export const readLocalCodex = async () => (await readLocal<{engines: {codex: LocalCodex}}>('/cw/agent/status')).engines.codex

export async function syncLocalCodexImages(status: LocalCodex) {
  if (status.state !== 'ready' || status.method !== 'chatgpt') return false
  const baseUrl = location.origin + nativeCodexImageBasePath
  const current = useConfigStore.getState().config.channels
  const previous = current.find(channel => channel.id === 'cw-codex')
  const groups = previous?.groups ?? []
  const existing = groups.find(group => group.id === nativeCodexImageGroup)
  const group = createModelGroup({ id: nativeCodexImageGroup, name: '本机 ChatGPT 登录', apiKey: 'local-session',
    models: [{ name: nativeCodexImageModel, capability: 'image' }] })
  if (previous?.baseUrl === baseUrl && existing?.apiKey === group.apiKey && JSON.stringify(existing.models) === JSON.stringify(group.models)) return true
  const channel = createModelChannel({ id: 'cw-codex', name: previous?.name ?? '本机 Codex', baseUrl,
    groups: existing ? groups.map(item => item.id === group.id ? group : item) : [...groups, group] })
  await updateChannels(previous ? current.map(item => item === previous ? channel : item) : [...current, channel])
  return true
}

export async function syncLocalMuse(state: LocalConnections) {
  if (!state.services.muse) return 0
  const origin = location.origin
  const baseUrl = origin + '/cw/muse/v1'
  const { data } = await readLocal<{ data?: { id: string; capability?: string }[] }>(baseUrl + '/models')
  if (!data?.some(model => model.id === 'muse-video')) throw Error('崇伍 Muse 模型目录暂不可用。')

  const current = useConfigStore.getState().config.channels
  const retained = current.flatMap(channel => {
    const route = channel.id === 'cw-old' ? 'old' : channel.id === 'cw-new' ? 'new' : undefined
    if (!route || channel.baseUrl !== `${origin}/cw/bridge/${route}/v1`) return [channel]
    const groups = channel.groups.filter(group => group.id !== `${channel.id}-native`)
    if (groups.length === channel.groups.length) return [channel]
    return groups.length ? [{ ...channel, groups }] : []
  })
  const previous = retained.find(channel => channel.id === 'cw-muse')
  const existing = previous?.groups.find(group => group.id === 'cw-muse-native')
  const hasText = data.some(model => model.id === 'muse-spark' && model.capability === 'text')
  const hasImage = data.some(model => model.id === nativeMuseImageModel && model.capability === 'image')
  const group = createModelGroup({ id: 'cw-muse-native', name: '本机 Muse 账号', apiKey: 'local-session',
    models: [
      { name: 'muse-video', capability: 'video', scriptId: 'chongwu-muse-video' },
      ...(hasImage ? [{ name: nativeMuseImageModel, capability: 'image' as const }] : []),
      ...(hasText ? [{ name: 'muse-spark', capability: 'text' as const }] : []),
    ] })
  if (previous?.baseUrl === baseUrl && existing?.apiKey === group.apiKey && JSON.stringify(existing.models) === JSON.stringify(group.models)) {
    if (retained.some((channel, index) => channel !== current[index]) || retained.length !== current.length) await updateChannels(retained)
    return group.models.length
  }
  const groups = previous?.groups ?? []
  const native = createModelChannel({ id: 'cw-muse', name: previous?.name === 'Muse 视频' ? '本机 Muse' : previous?.name ?? '本机 Muse', baseUrl,
    groups: existing ? groups.map(item => item.id === group.id ? group : item) : [...groups, group] })
  await updateChannels(previous ? retained.map(channel => channel === previous ? native : channel) : [...retained, native])
  return group.models.length
}
