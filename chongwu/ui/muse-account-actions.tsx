import { useEffect, useRef, useState } from 'react'
import { Button } from '@infinite-canvas/plugin-sdk/ui/button'
import { CanvasDialog } from '@workbench/components/canvas/canvas-dialog'
import type { MuseAccount, MuseAccounts } from './local-bindings'

const base = '/cw/muse/accounts'
const stateLabel = { ready: '已授权', login_required: '需要登录', unverified: '待检测', unavailable: '暂不可用' }
const field = 'rounded-md border border-border bg-background px-3 py-2 text-foreground'

async function request<T>(path: string, options?: RequestInit): Promise<T> {
    const res = await fetch(base + path, { cache: 'no-store', signal: AbortSignal.timeout(8000), ...options })
    const data = await res.json().catch(() => null)
    if (!res.ok || !data) throw Error(data?.error?.message || '崇伍 Muse 账号服务未响应。')
    return data as T
}

export function MuseAccountActions({ onAuthorized }: { onAuthorized: () => void }) {
    const [open, setOpen] = useState(false)
    const [summary, setSummary] = useState<MuseAccounts>()
    const [selectedId, setSelectedId] = useState('')
    const [label, setLabel] = useState('')
    const [message, setMessage] = useState('')
    const [busy, setBusy] = useState(false)
    const locked = useRef(false)
    const addInput = useRef<HTMLInputElement>(null)
    const focusAdd = useRef(false)
    const account = summary?.accounts.find(item => item.id === selectedId)

    function apply(next: MuseAccounts, selected?: string) {
        setSummary(next)
        setSelectedId(id => selected || (next.accounts.some(item => item.id === id) ? id : next.defaultId || next.accounts[0]?.id || ''))
    }

    useEffect(() => {
        if (!open) return
        const controller = new AbortController()
        void request<MuseAccounts>('', { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]) })
            .then(next => { if (!controller.signal.aborted) apply(next) })
            .catch(error => { if (!controller.signal.aborted) setMessage(error.message) })
        return () => controller.abort()
    }, [open])

    useEffect(() => {
        if (!open || !focusAdd.current) return
        focusAdd.current = false
        addInput.current?.focus()
    }, [open])

    function show(add: boolean) {
        focusAdd.current = add
        setMessage('')
        setSummary(undefined)
        setOpen(true)
    }

    async function run(action: () => Promise<void>) {
        if (locked.current) return
        locked.current = true
        setBusy(true)
        setMessage('')
        try { await action() }
        catch (error) { setMessage(error instanceof Error ? error.message : '崇伍 Muse 账号操作失败。') }
        finally { locked.current = false; setBusy(false) }
    }

    async function add() {
        const { account: added, accounts, defaultId, online } = await request<{ account: MuseAccount } & Partial<MuseAccounts>>('', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ label: label.trim() }),
        })
        setLabel('')
        if (accounts) apply({ accounts, defaultId, online: online ?? false }, added.id)
        else {
            setSummary(current => ({ accounts: [...(current?.accounts ?? []), added], defaultId: current?.defaultId, online: current?.online ?? false }))
            setSelectedId(added.id)
        }
        setMessage('账号资料已创建。请打开授权窗口，在 Muse 官网登录。')
        onAuthorized()
    }

    async function update(id: string, action: 'open' | 'check' | 'default') {
        const next = await request<MuseAccounts>(`/${encodeURIComponent(id)}/${action}`, { method: 'POST', signal: null })
        apply(next, id)
        const updated = next.accounts.find(item => item.id === id)
        setMessage(action === 'open' && updated?.state !== 'unavailable' ? '已打开 Muse 授权窗口。登录后可返回检测授权。'
            : action === 'default' ? '默认 Muse 账号已更新。' : updated?.message || (updated ? stateLabel[updated.state] : '已更新账号状态。'))
        onAuthorized()
    }

    return <>
        <Button type="button" variant="outline" size="xs" onClick={() => show(false)}>管理 Muse 账号</Button>
        <Button type="button" variant="outline" size="xs" onClick={() => show(true)}>添加 Muse 账号</Button>
        <CanvasDialog title="Muse 账号" open={open} onClose={() => setOpen(false)} width={500}>
            <div className="mt-3 grid gap-4 text-sm">
                <form className="grid gap-2" onSubmit={event => { event.preventDefault(); void run(add) }}>
                    <label htmlFor="cw-muse-account-name">账号备注</label>
                    <div className="flex flex-wrap items-center gap-2">
                        <input id="cw-muse-account-name" ref={addInput} className={`${field} min-w-40 flex-1`} value={label}
                            maxLength={80} placeholder="例如：工作账号" onChange={event => setLabel(event.target.value)} />
                        <Button type="submit" size="sm" disabled={busy || !summary || !label.trim()}>添加账号</Button>
                    </div>
                </form>
                {summary?.accounts.length ? <div className="grid gap-2">
                    <label htmlFor="cw-muse-account">账号</label>
                    <select id="cw-muse-account" className={field} value={selectedId} disabled={busy} onChange={event => setSelectedId(event.target.value)}>
                        {summary.accounts.map(item => <option key={item.id} value={item.id}>
                            {item.label} · {stateLabel[item.state]}{item.id === summary.defaultId ? ' · 默认' : ''}
                        </option>)}
                    </select>
                    {account && <>
                        <p className="text-muted-foreground">{account.message || stateLabel[account.state]}</p>
                        <div className="flex flex-wrap gap-2">
                            <Button type="button" size="sm" disabled={busy} onClick={() => void run(() => update(account.id, 'open'))}>打开授权窗口</Button>
                            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void run(() => update(account.id, 'check'))}>检测授权</Button>
                            <Button type="button" size="sm" variant="outline" disabled={busy || account.id === summary.defaultId}
                                onClick={() => void run(() => update(account.id, 'default'))}>设为默认</Button>
                        </div>
                    </>}
                </div> : <p className="text-muted-foreground">{summary ? '添加账号后可打开独立的 Muse 授权窗口。' : '正在读取账号状态…'}</p>}
                <p role="status" className="text-muted-foreground">{busy ? '正在处理…' : message}</p>
            </div>
        </CanvasDialog>
    </>
}
