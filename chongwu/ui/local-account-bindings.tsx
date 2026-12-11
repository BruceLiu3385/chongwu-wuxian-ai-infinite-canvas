import { useCallback, useEffect, useState } from 'react'
import { Button } from '@infinite-canvas/plugin-sdk/ui/button'
import { useAgentStore } from '@workbench/stores/use-agent-store'
import { useConfigStore } from '@workbench/stores/use-config-store'
import { readLocalCodex, readLocalConnections, syncLocalCodexImages, syncLocalMuse, type LocalConnections, type LocalCodex } from './local-bindings'
import { MuseAccountActions } from './muse-account-actions'

export function LocalAccountBindings({signal}: {signal: AbortSignal}) {
    const [services, setServices] = useState<LocalConnections>()
    const [codex, setCodex] = useState<LocalCodex>()
    const [status, setStatus] = useState('')
    const [checking, setChecking] = useState(true)
    const onCanvas = useAgentStore(state => Boolean(state.canvasContext))

    const refresh = useCallback(async () => {
        setChecking(true)
        setStatus('')
        const [muse, cli] = await Promise.allSettled([readLocalConnections(), readLocalCodex()])
        if (signal.aborted) return
        setCodex(cli.status === 'fulfilled' ? cli.value : undefined)
        setServices(muse.status === 'fulfilled' ? muse.value : undefined)
        const messages: string[] = []
        if (muse.status === 'fulfilled') {
            try {
                const count = await syncLocalMuse(muse.value)
                if (count) {
                    messages.push('本机 Muse 模型已同步。')
                    const museGroup = useConfigStore.getState().config.channels
                        .find(channel => channel.id === 'cw-muse')?.groups.find(group => group.id === 'cw-muse-native')
                    if (museGroup?.models.some(model => model.name === 'muse-image' && model.capability === 'image')) {
                        messages.push('「生成分镜图」可选择 muse-image。')
                    }
                }
            } catch (error) {
                messages.push(error instanceof Error ? error.message : 'Muse 模型同步失败。')
            }
        }
        if (signal.aborted) return
        if (cli.status === 'fulfilled') {
            try {
                if (await syncLocalCodexImages(cli.value)) messages.push('图片节点可选择「本机 Codex 生图」，使用登录账号的生图额度。')
            } catch (error) {
                messages.push(error instanceof Error ? error.message : '本机 Codex 生图模型同步失败。')
            }
        }
        if (signal.aborted) return
        setStatus(messages.join(' '))
        setChecking(false)
    }, [signal])

    useEffect(() => { void refresh() }, [refresh])
    const account = services?.museAccounts?.accounts?.find(item => item.id === services.museAccounts.defaultId)
    const museText = !services ? '等待本机网关响应'
        : !services.museAccounts?.accounts?.length ? '请添加并授权 Muse 账号'
        : !account ? '请在账号管理中选择默认账号'
        : services.museAccounts.online ? `已授权 · ${account.label}` : `待授权或检查 · ${account.label}`
    const codexText = codex?.state === 'ready' ? (codex.method === 'chatgpt' ? '已使用本机 ChatGPT 登录' : '本机授权已就绪')
        : codex?.state === 'not_installed' ? '未找到本机 Codex CLI'
        : codex?.state === 'login_required' ? '需要通过 Codex CLI 登录'
        : codex?.state === 'external_auth' ? '由外部提供方管理授权' : '本机登录状态待核实'
    return <section aria-label="本机授权" className="shrink-0 border-b border-border px-4 py-3 text-xs">
        <div className="mb-1 flex items-center justify-between gap-2"><h2 className="font-semibold">本机授权</h2>
            <Button type="button" variant="outline" size="xs" disabled={checking} onClick={() => void refresh()}>{checking ? '正在检测…' : '重新检测并同步'}</Button>
        </div>
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <strong>本机 Muse 账号</strong><span>{checking && !services ? '检测中…' : museText}</span>
            <MuseAccountActions onAuthorized={() => void refresh()} />
        </div>
        <div className="mt-1 flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <strong>Codex 画布助手</strong><span>{checking && !codex ? '检测中…' : codexText}</span>
            {onCanvas && <button type="button" className="cursor-pointer underline" onClick={() => {
                useConfigStore.getState().setConfigDialogOpen(false)
                const agent = useAgentStore.getState()
                agent.setAgentState({activeTab: 'mcp'})
                agent.openPanel()
            }}>打开本机助手</button>}
        </div>
        <span role="status" className="text-muted-foreground">{status}</span>
    </section>
}
