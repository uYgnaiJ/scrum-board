import { useEffect, useState } from 'react'
import { t, message } from '@/lib/i18n'
import { Button } from '@/components/ui/button'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog'

export function RestoreDialog({ selection, api, beforeRestore, onClose, onRestored, notify }) {
  const [preview, setPreview] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function load() {
    setBusy(true); setPreview(null); setError('')
    try { await beforeRestore(); setPreview(await api('/backup/restore/preview', { method: 'POST', body: selection })) }
    catch (error) { setError(error.message) }
    finally { setBusy(false) }
  }
  useEffect(() => { if (selection) load() }, [selection])
  async function restore() {
    setBusy(true); setError('')
    try {
      await beforeRestore()
      await api('/backup/restore/apply', { method: 'POST', body: { token: preview.token, confirm: true } })
      await onRestored()
      notify('已恢复到本地'); onClose()
    } catch (error) { setError(error.message); setPreview(null) }
    finally { setBusy(false) }
  }
  return <Dialog open={Boolean(selection)} onOpenChange={(open) => { if (!open && !busy) onClose() }}><DialogContent onInteractOutside={(event) => event.preventDefault()} onEscapeKeyDown={(event) => { if (busy) event.preventDefault() }}>
    <DialogHeader><DialogTitle>{t('恢复到本地')}</DialogTitle><DialogDescription>{t('将替换当前看板和便签，恢复前自动备份本地数据。')}</DialogDescription></DialogHeader>
    {error && <Alert variant="destructive"><AlertDescription>{message(error)}</AlertDescription></Alert>}
    {preview ? <div className="overflow-hidden rounded-lg border"><table className="w-full text-sm"><thead className="bg-muted/40 text-muted-foreground"><tr><th className="p-3 text-left" /><th className="p-3 text-right">{t('当前本地')}</th><th className="p-3 text-right">{t('恢复后')}</th></tr></thead><tbody>{[['tasks', '任务'], ['projects', '项目与分支'], ['history', '历史记录']].map(([key, label]) => <tr key={key} className="border-t"><td className="p-3">{t(label)}</td><td className="p-3 text-right tabular-nums">{preview.local[key]}</td><td className="p-3 text-right tabular-nums">{preview.cloud[key]}</td></tr>)}</tbody></table></div> : busy && <p className="py-4 text-sm text-muted-foreground">{t('正在读取云端数据…')}</p>}
    <DialogFooter><Button variant="outline" disabled={busy} onClick={onClose}>{t('取消')}</Button>{preview ? <Button disabled={busy} onClick={restore}>{t(busy ? '正在恢复…' : '确认恢复')}</Button> : <Button disabled={busy} onClick={load}>{t('重新预览')}</Button>}</DialogFooter>
  </DialogContent></Dialog>
}
