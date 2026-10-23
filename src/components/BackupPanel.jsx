import { RefreshCw, CloudUpload, History, UserRound, Check, LoaderCircle } from 'lucide-react'
import { t, message, getLocale } from '@/lib/i18n'
import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { RestoreDialog } from '@/components/RestoreDialog'

export function BackupPanel({ api, beforeSync, sourceId, onComplete, notify }) {
  const [state, setState] = useState(null)
  const [links, setLinks] = useState([])
  const [savedPolicy, setSavedPolicy] = useState(null)
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [create, setCreate] = useState(false)
  const [signingIn, setSigningIn] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [restoreSelection, setRestoreSelection] = useState(null)
  const [snapshots, setSnapshots] = useState(null)
  async function load() {
    const [settings, accounts] = await Promise.all([api('/backup'), api('/sync/links')])
    setState(settings); setSavedPolicy(settings); setLinks(accounts)
  }
  useEffect(() => { load().catch((error) => setError(error.message)) }, [sourceId])
  const active = links.find((link) => link.id === state?.linkId)
  const ready = Boolean(sourceId && active?.cloudSourceId === sourceId)
  async function activate(linkId) {
    const current = await api('/backup')
    await api('/backup', { method: 'PUT', body: { mode: current.linkId === linkId ? current.mode : 'manual', minutes: current.minutes || 5, linkId } })
    setSnapshots(null); setRestoreSelection(null)
    await load()
  }
  async function action(callback) {
    setBusy(true); setError('')
    try { await callback() } catch (error) { setError(error.message) } finally { setBusy(false) }
  }
  const policyDirty = state && savedPolicy && (state.mode !== savedPolicy.mode || Number(state.minutes) !== Number(savedPolicy.minutes))
  const modes = [['manual', '手动'], ['change', '修改后'], ['interval', '定时'], ['close', '关闭时']]
  return <section className="space-y-4">
    {!sourceId ? <p className="text-sm text-muted-foreground">{t('请先保存连接配置。')}</p> : !state ? <p className="text-sm text-muted-foreground">{t('正在加载…')}</p> : ready && !signingIn ? <div className="flex items-center justify-between gap-3"><button type="button" className="flex min-w-0 items-center gap-2 text-sm font-medium hover:opacity-70" title={t('切换账号')} onClick={() => { setUsername(active.username); setSigningIn(true) }}><span className="flex size-7 shrink-0 items-center justify-center rounded-full border bg-background"><UserRound className="size-3.5" /></span><span className="truncate">{active.username}</span></button><span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground"><span className={`size-1.5 rounded-full ${state.error ? 'bg-destructive' : state.pending ? 'bg-amber-500' : 'bg-emerald-500'}`} />{t(state.running ? '正在备份…' : state.error ? '备份失败' : state.pending ? '待备份' : '已备份')}</span></div> : <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); action(async () => {
      const link = await api('/sync/links', { method: 'POST', body: { cloudSourceId: sourceId, credentials: { username, password }, createAccount: create, allowCloudPreparation: true } })
      await activate(link.id); setPassword(''); setSigningIn(false)
    }) }}>
      <fieldset disabled={busy} className="grid grid-cols-2 gap-3">
        <div className="space-y-2"><Label htmlFor="backup-user">{t('用户名')}</Label><Input id="backup-user" required autoComplete="username" maxLength={80} value={username} onChange={(event) => setUsername(event.target.value)} /></div>
        <div className="space-y-2"><Label htmlFor="backup-password">{t('密码')}</Label><Input id="backup-password" required autoComplete={create ? 'new-password' : 'current-password'} type="password" maxLength={200} value={password} onChange={(event) => setPassword(event.target.value)} /></div>
      </fieldset>
      <div className="flex items-center justify-between"><label className="flex items-center gap-2 text-sm"><input type="checkbox" disabled={busy} checked={create} onChange={(event) => setCreate(event.target.checked)} />{t('注册新账号')}</label><Button disabled={busy}>{t(create ? '创建并登录' : '登录')}</Button></div>
    </form>}

    {error && <Alert variant="destructive"><AlertDescription>{message(error)}</AlertDescription></Alert>}
    {ready && !signingIn && state && <>
      <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); action(async () => { const result = await api('/backup', { method: 'PUT', body: { mode: state.mode, minutes: Number(state.minutes), linkId: state.linkId || '' } }); setState(result); setSavedPolicy(result) }) }}>
        <Label className="text-xs text-muted-foreground">{t('自动备份策略')}</Label>
        <div className="grid grid-cols-4 gap-1 rounded-lg border bg-background p-1" role="group" aria-label={t('自动备份策略')}>{modes.map(([mode, label]) => <button key={mode} type="button" disabled={busy} aria-pressed={state.mode === mode} onClick={() => setState({ ...state, mode })} className={`flex min-h-8 items-center justify-center gap-1 rounded-md px-2 py-1 text-xs transition-colors focus-visible:outline-2 focus-visible:outline-ring ${state.mode === mode ? 'bg-foreground font-medium text-background shadow-sm' : 'text-muted-foreground hover:bg-muted hover:text-foreground'}`}>{state.mode === mode && <Check className="size-3 shrink-0" />}{t(label)}</button>)}</div>
        {(state.mode === 'interval' || policyDirty) && <div className="flex items-center justify-between gap-3">{state.mode === 'interval' ? <div className="flex items-center gap-2"><Input aria-label={t('间隔（分钟）')} className="h-8 w-20 bg-background" required type="number" min="1" max="1440" disabled={busy} value={state.minutes} onChange={(event) => setState({ ...state, minutes: event.target.value })} /><span className="text-xs text-muted-foreground">{t('分钟')}</span></div> : <span />}{policyDirty && <Button size="sm" disabled={busy} type="submit">{t('保存策略')}</Button>}</div>}
      </form>
      <div className="flex items-center justify-between gap-3 border-t pt-4"><div className="min-w-0 text-xs text-muted-foreground"><span className="block">{t('最近备份')}</span><time className="mt-1 block truncate">{state.lastSuccess ? new Date(state.lastSuccess).toLocaleString(getLocale()) : t('尚无')}</time></div><div className="flex shrink-0 items-center gap-1"><Button size="icon-sm" variant="ghost" disabled={busy} title={t('刷新状态')} aria-label={t('刷新状态')} onClick={() => action(load)}><RefreshCw className={busy ? 'animate-spin' : ''} /></Button><Button size="icon-sm" variant="ghost" disabled={busy} title={t('查看云端备份')} aria-label={t('查看云端备份')} onClick={() => action(async () => setSnapshots(snapshots ? null : await api('/backup/snapshots')))}><History /></Button><Button size="sm" variant="outline" className="ml-1 bg-background" disabled={busy} onClick={() => action(async () => { await beforeSync(); await api('/backup/run', { method: 'POST' }); await load(); notify('云端备份完成。') })}>{busy ? <LoaderCircle className="animate-spin" /> : <CloudUpload />}{t('立即备份')}</Button></div></div>
      {state.error && <p className="text-xs text-destructive">{message(state.error)}</p>}
    </>}
    {ready && snapshots && <div className="space-y-2 rounded-lg border p-4">{snapshots.length === 0 && <p className="text-sm text-muted-foreground">{t('暂无云端备份。')}</p>}{snapshots.map((item) => <div key={item.id} className="flex items-center justify-between gap-3 border-b py-2 text-xs last:border-0"><span>{new Date(item.created_at).toLocaleString(getLocale())}<span className="mt-1 block text-muted-foreground">{t('设备')} {item.device_id.slice(0, 8)}</span></span><div className="flex shrink-0 items-center gap-3"><a className="text-muted-foreground hover:text-foreground" href={`/api/backup/snapshots/${item.id}`} download>{t('下载 JSON')}</a><Button size="sm" variant="outline" disabled={busy} onClick={() => setRestoreSelection({ kind: 'snapshot', snapshotId: item.id })}>{t('恢复到本地')}</Button></div></div>)}<div className="border-t pt-3"><Button size="sm" variant="ghost" disabled={busy} onClick={() => setRestoreSelection({ kind: 'board' })}>{t('导入云端看板')}</Button></div></div>}
    {restoreSelection && <RestoreDialog selection={restoreSelection} api={api} beforeRestore={beforeSync} onClose={() => setRestoreSelection(null)} onRestored={async () => { await onComplete(); await load() }} notify={notify} />}


  </section>
}
