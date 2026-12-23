import { t, message, itemType, getLocale, useLanguage, setLanguage } from '@/lib/i18n'
import { useEffect, useRef, useState } from 'react'
import {
  Activity, ArrowLeft, GripVertical, Check, ChevronRight, ChevronsUpDown, Columns3,
  Database, ListTree, MoreHorizontal, Pencil, Trash2, Plus, Search, Settings2, StickyNote, X,
} from 'lucide-react'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Input } from '@/components/ui/input'
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from '@/components/ui/dropdown-menu'
import { Label } from '@/components/ui/label'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from '@/components/ui/select'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { BackupPanel } from '@/components/BackupPanel'
import { Notices, useNotices } from '@/components/Notices'

const newId = () => globalThis.crypto.randomUUID()
const APP_VERSION = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : 'dev'
const emptyDatasource = { name: '', type: 'postgres', host: '127.0.0.1', port: 5432, database: '', user: '', password: '', ssl: false }

export function App() {
  useLanguage()
  const { notices, notify } = useNotices()
  const [config, setConfig] = useState(null)
  const [identity, setIdentity] = useState(null)
  const [error, setError] = useState('')
  const [users, setUsers] = useState([])
  const [busy, setBusy] = useState(false)
  async function open(userId) {
    setBusy(true); setError('')
    try {
      const current = await requestApi('/config'); setConfig(current)
      const result = await requestApi('/local/open', { method: 'POST', headers: { 'X-Datasource-Id': current.localDatasourceId }, body: { userId } })
      if (result.user) { setConfig(result.config); setIdentity({ ...result.user, sourceId: current.localDatasourceId }) }
      else setUsers(result.users)
    } catch (error) { setError(error.message); notify(error.message, true) } finally { setBusy(false) }
  }
  useEffect(() => { open() }, [])
  const content = identity ? <Workspace initialConfig={config} identity={identity} notify={notify} /> : <main className="space-y-4 p-8"><p>{(error ? t("加载失败，请重试或退出后检查数据源。") : '') || (users.length ? t("旧库有多个工作空间，请选择要保留的一个。选择后固定使用，不再切换。") : t("正在打开本地看板…"))}</p>{users.map((user) => <Button key={user.id} disabled={busy} onClick={() => open(user.id)}>{user.username}</Button>)}{error && <Button disabled={busy} onClick={() => open()}>{t("重试")}</Button>}</main>
  return <>{content}<Notices items={notices} /></>
}

function LanguageSwitcher() {
  const language = useLanguage()
  return <label className="flex items-center gap-2 text-sm">{t('语言')}<select aria-label={t('语言')} className="rounded-md border bg-background px-2 py-1" value={language} onChange={(event) => setLanguage(event.target.value)}><option value="zh">简体中文</option><option value="en">English</option></select></label>
}

async function requestApi(path, options = {}) {
  const response = await fetch(`/api${path}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  })
  const payload = await response.json().catch(() => ({}))
  if (!response.ok) throw Object.assign(new Error(payload.error || t('请求失败（{status}）', { status: response.status })), { code: payload.code })
  return payload
}

const date = (value) => value ? new Intl.DateTimeFormat(getLocale(), { month: 'short', day: 'numeric', timeZone: 'Asia/Shanghai' }).format(new Date(value)) : t("No date")
const dateTime = (value) => value ? new Intl.DateTimeFormat(getLocale(), { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Shanghai' }).format(new Date(value)) : '—'
const inputDate = (value) => (value ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date(value)) : '')
const toDate = (value) => (value ? new Date(value).toISOString() : null)

function DateHintInput({ hint, value, onChange }) {
  const [focused, setFocused] = useState(false)
  const ref = useRef(null)
  useEffect(() => { if (focused) ref.current?.focus() }, [focused])
  return <Input ref={ref} type={focused || value ? 'date' : 'text'} placeholder={hint} value={value} onFocus={() => setFocused(true)} onBlur={() => setFocused(false)} onChange={onChange} />
}

function Priority({ item }) {
  return <span className="invisible text-[11px] font-medium group-hover:visible" style={{ color: item?.color || '#777' }}>{item?.name || t("None")}</span>
}

function ColumnStatus({ item, board, onMove, onSuppress }) {
  const [open, setOpen] = useState(false)
  const openTimer = useRef(null)
  const closeTimer = useRef(null)
  const scheduleOpen = () => {
    clearTimeout(closeTimer.current)
    clearTimeout(openTimer.current)
    openTimer.current = setTimeout(() => setOpen(true), 500)
  }
  const scheduleClose = () => {
    clearTimeout(openTimer.current)
    closeTimer.current = setTimeout(() => setOpen(false), 150)
  }
  return (
    <Select open={open} onOpenChange={setOpen} value={item.column_id || undefined} onValueChange={(columnId) => onMove(item.id, columnId)}>
      <SelectTrigger onMouseEnter={() => { onSuppress(); scheduleOpen() }} onMouseLeave={scheduleClose} className={cn('invisible h-auto w-auto gap-1 border-0 px-0 py-0 text-[10px] font-medium text-muted-foreground shadow-none group-hover:visible data-[size=default]:h-auto dark:bg-transparent dark:hover:bg-transparent', open && 'visible')}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent onMouseEnter={() => clearTimeout(closeTimer.current)} onMouseLeave={scheduleClose}>
        {board.columns.map((column) => <SelectItem key={column.id} value={column.id}>{column.name}</SelectItem>)}
      </SelectContent>
    </Select>
  )
}

function TaskCard({ item, board, view, columnIndex, onEdit, onMove, onNewSubtask, onHoverEnter, onHoverLeave, onSuppressPreview }) {
  const rank = board.priorities.find((entry) => entry.id === item.priority_id)
  const children = board.tasks.filter((entry) => entry.parent_id === item.id)
  const project = board.projects.find((entry) => entry.id === item.project_id)
  const parentProject = project && board.projects.find((entry) => entry.id === project.parent_id)
  const path = project ? `${parentProject ? `${parentProject.name} / ` : ''}${project.name}` : t("Unassigned")
  const expected = item.expected_finish ? new Date(item.expected_finish) : null
  const soon = expected && expected.getTime() < Date.now() + 2 * 86400000
  const tint = rank?.color && /^#[0-9a-fA-F]{6}$/.test(rank.color) ? rank.color : null

  return (
    <article className={cn('group relative border-t px-3 py-4 transition-colors last:border-b', tint ? 'bg-[linear-gradient(to_bottom,var(--card-tint),transparent)] hover:bg-[linear-gradient(to_bottom,var(--card-tint-hover),transparent)]' : 'hover:bg-muted/35')} style={tint ? { '--card-tint': `${tint}26`, '--card-tint-hover': `${tint}40` } : undefined} onMouseEnter={(event) => onHoverEnter(item, columnIndex, event.currentTarget.getBoundingClientRect())} onMouseLeave={onHoverLeave}>
      <div className="mb-2 flex items-center gap-2 text-[10px] text-muted-foreground">
        <span className="min-w-0 truncate">{path}</span>
        <span className="min-w-0 truncate">{item.requester}</span>
        {item.expected_finish && <span className={cn('shrink-0', soon && 'text-destructive')}>{date(item.expected_finish)}</span>}
        <span className="ml-auto flex shrink-0 items-center gap-2"><ColumnStatus item={item} board={board} onMove={onMove} onSuppress={onSuppressPreview} /><Priority item={rank} /></span>
      </div>
      <h3 className="pr-8 text-[13px] leading-5 font-semibold cursor-pointer hover:underline" onClick={() => onEdit(item)}>{item.title}</h3>
      {view === 'main' && children.length > 0 && (
        <div className="mt-3 space-y-2 border-t pt-3">
          {children.map((child) => {
            const status = board.columns.find((entry) => entry.id === child.column_id)
            return <div key={child.id} className="flex items-center justify-between gap-3 text-[10px]"><span className="min-w-0 truncate"><span className="text-muted-foreground">└ </span><span className="cursor-pointer font-medium hover:underline" onClick={() => onEdit(child)}>{child.title}</span></span><span className="shrink-0 font-medium" style={{ color: status?.color }}>{status?.name}</span></div>
          })}
        </div>
      )}
      <div className="absolute top-10 right-2 hidden items-center gap-1 group-hover:flex" onClick={(event) => event.stopPropagation()}>
        {!item.parent_id && <Tooltip><TooltipTrigger asChild><Button size="icon-xs" variant="outline" onClick={() => onNewSubtask(item)} aria-label={t("Add sub-task")}><Plus /></Button></TooltipTrigger><TooltipContent side="left">{t("Add sub-task")}</TooltipContent></Tooltip>}
      </div>
    </article>
  )
}

function PageToolbar({ children, actions, onNavigate, settings = false }) {
  return <header className="mb-5 flex h-9 shrink-0 items-center justify-between gap-6">
    <div className="min-w-0">{children}</div>
    <div className="flex shrink-0 items-center gap-2">{actions}<Button variant="outline" className="w-36 px-3" onClick={onNavigate}>{settings ? <ArrowLeft /> : <Settings2 />}{t(settings ? 'Board' : 'Configuration')}</Button></div>
  </header>
}

function BoardPage({ board, onNew, onNewSubtask, onEdit, onMove, onHistory, onConfig }) {
  const [view, setView] = useState('main')
  const [search, setSearch] = useState('')
  const [projectFilter, setProjectFilter] = useState('')
  const mainTasks = board.tasks.filter((item) => !item.parent_id)
  const matchesProject = (item) => !projectFilter || item.project_id === projectFilter || board.projects.find((entry) => entry.id === item.project_id)?.parent_id === projectFilter
  const visible = (view === 'main' ? mainTasks : board.tasks).filter((item) => `${item.title} ${item.content} ${item.requester}`.toLowerCase().includes(search.toLowerCase()) && matchesProject(item))
  const columns = [...board.columns].sort((a, b) => Number(a.position) - Number(b.position))

  const [preview, setPreview] = useState(null)
  const previewTimer = useRef(null)
  const previewShown = useRef(false)
  const showPreview = (task, columnIndex, rect) => { previewShown.current = true; setPreview({ task, columnIndex, top: rect.top, left: rect.left, right: rect.right }) }
  const hidePreview = () => { previewShown.current = false; clearTimeout(previewTimer.current); setPreview(null) }
  const handleCardEnter = (task, columnIndex, rect) => {
    clearTimeout(previewTimer.current)
    if (previewShown.current) showPreview(task, columnIndex, rect)
    else previewTimer.current = setTimeout(() => showPreview(task, columnIndex, rect), 1000)
  }
  const handleCardLeave = () => clearTimeout(previewTimer.current)
  const previewSoon = preview?.task.expected_finish && new Date(preview.task.expected_finish).getTime() < Date.now() + 2 * 86400000
  const previewStyle = preview
    ? preview.columnIndex >= columns.length - 1
      ? { top: preview.top, left: preview.left - 8, transform: 'translateX(-100%)' }
      : { top: preview.top, left: preview.right + 8 }
    : null

  return (
    <main className="flex h-full min-w-0 flex-1 flex-col overflow-hidden p-6">
      <PageToolbar onNavigate={onConfig} actions={<Button variant="outline" onClick={onHistory}><Activity />{t("History")}</Button>}>
        <div className="flex items-center gap-2">
          <Tabs value={view} onValueChange={setView}><TabsList><TabsTrigger value="main">{t("Main tasks")}</TabsTrigger><TabsTrigger value="all">{t("All tasks")}</TabsTrigger></TabsList></Tabs>
          <div className="w-52"><ProjectTreeSelect projects={board.projects} value={projectFilter} onChange={setProjectFilter} placeholder={t("All projects")} allowAll /></div>
          <div className="relative"><Search className="absolute top-2.5 left-2.5 size-4 text-muted-foreground" /><Input className="h-9 w-52 pl-8" placeholder={t("Search tasks")} value={search} onChange={(event) => setSearch(event.target.value)} /></div>
        </div>
      </PageToolbar>
      <div className="grid min-h-0 flex-1 auto-cols-[minmax(260px,1fr)] grid-flow-col overflow-x-auto border-y">
        {columns.map((column, index) => {
          const items = visible.filter((item) => item.column_id === column.id)
          return (
            <section key={column.id} className="min-w-0 border-r first:border-l" onMouseLeave={hidePreview}>
              <div className="flex h-14 items-center justify-between px-4">
                <div className="flex items-center gap-2 text-[11px] font-semibold tracking-wide uppercase"><span className="size-1.5 rounded-full" style={{ background: column.color }} />{column.name}<span className="font-normal text-muted-foreground">{items.length}</span></div>
                {Number(column.is_todo) ? <Tooltip><TooltipTrigger asChild><Button size="icon-sm" variant="outline" onClick={() => onNew(projectFilter)} aria-label={t("Create task")}><Plus /></Button></TooltipTrigger><TooltipContent>{t("Create task in To do")}</TooltipContent></Tooltip> : null}
              </div>
              <div className="px-2">{items.length ? items.sort((a, b) => new Date(b.updated_at || 0) - new Date(a.updated_at || 0)).map((item) => <TaskCard key={item.id} item={item} board={{ ...board, columns }} view={view} columnIndex={index} onEdit={onEdit} onMove={onMove} onNewSubtask={onNewSubtask} onHoverEnter={handleCardEnter} onHoverLeave={handleCardLeave} onSuppressPreview={hidePreview} />) : <div className="border-t px-3 py-8 text-[11px] text-muted-foreground">{t("No tasks in this column")}</div>}</div>
            </section>
          )
        })}
      </div>
      {preview && (
        <div className="pointer-events-none fixed z-[70] w-80 rounded-lg border bg-background p-4 shadow-lg" style={previewStyle}>
          <div className="text-sm font-semibold">{preview.task.title}</div>
          {preview.task.content && <p className="mt-2 text-[12px] leading-5 whitespace-pre-wrap text-muted-foreground">{preview.task.content}</p>}
          <div className="mt-3 flex items-center justify-between border-t pt-2 text-[11px] text-muted-foreground">
            <span>{preview.task.requester || t("No requester")}</span>
            {preview.task.expected_finish && <span className={cn('flex items-center gap-1', previewSoon && 'text-destructive')}>{date(preview.task.expected_finish)}</span>}
          </div>
        </div>
      )}
    </main>
  )
}

function Field({ label, children, className }) {
  return <div className={cn('grid gap-2', className)}><Label>{label}</Label>{children}</div>
}

function ProjectTreeSelect({ projects, value, onChange, placeholder = t("Select project or branch"), allowAll = false, disabled = false }) {
  const [open, setOpen] = useState(false)
  const roots = projects.filter((item) => !item.parent_id)
  const selected = projects.find((item) => item.id === value)
  const selectedParent = selected && projects.find((item) => item.id === selected.parent_id)
  const selectedPath = selected ? `${selectedParent ? `${selectedParent.name} / ` : ''}${selected.name}` : placeholder
  const choose = (id) => { onChange(id); setOpen(false) }

  if (disabled) return <Button type="button" variant="outline" disabled className="w-full justify-between font-normal"><span className="truncate">{selectedPath}</span><ChevronsUpDown className="ml-2 size-4 shrink-0 opacity-50" /></Button>
  return <Popover modal open={open} onOpenChange={setOpen}>
    <PopoverTrigger asChild><Button type="button" variant="outline" role="combobox" aria-expanded={open} className="w-full justify-between font-normal"><span className={cn('truncate', !selected && 'text-muted-foreground')}>{selectedPath}</span><ChevronsUpDown className="ml-2 size-4 shrink-0 opacity-50" /></Button></PopoverTrigger>
    <PopoverContent align="start" className="w-[max(280px,var(--radix-popover-trigger-width))] max-w-[calc(100vw-2rem)] p-2">
      <div className="max-h-80 touch-pan-y overflow-y-auto overscroll-contain [scrollbar-gutter:stable]" onWheel={(event) => event.stopPropagation()}>
        {allowAll && <div className="mb-1 border-b border-border/40 pb-1"><Button type="button" variant="ghost" aria-pressed={!value} className={cn('h-10 w-full justify-between px-3 font-medium', !value && 'bg-muted/60')} onClick={() => choose('')}>{t('All projects')}{!value && <Check className="size-3.5 shrink-0" />}</Button></div>}
        {roots.map((root) => {
          const branches = projects.filter((item) => item.parent_id === root.id)
          return <Collapsible key={root.id} defaultOpen className="border-b border-border/40 last:border-0">
            <div className={cn('my-0.5 flex min-h-10 items-center gap-1 rounded-md px-1 transition-colors hover:bg-muted/50', value === root.id && 'bg-muted/60')}>
              {branches.length > 0 ? <CollapsibleTrigger asChild><Button type="button" variant="ghost" size="icon-xs" aria-label={t('展开或收起分支')} className="shrink-0 text-muted-foreground data-[state=open]:[&_svg]:rotate-90"><ChevronRight className="size-3.5 transition-transform" /></Button></CollapsibleTrigger> : <span className="size-6 shrink-0" aria-hidden="true" />}
              <button type="button" aria-pressed={value === root.id} className="flex min-w-0 flex-1 items-center gap-2 rounded py-2 pr-2 text-left text-sm font-medium focus-visible:outline-2 focus-visible:outline-ring" onClick={() => choose(root.id)}>
                <span className="min-w-0 truncate">{root.name}</span>
                {branches.length > 0 && <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-normal tabular-nums text-muted-foreground" aria-label={t('{count} 个分支', { count: branches.length })}>{branches.length}</span>}
                {value === root.id && <Check className="ml-auto size-3.5 shrink-0" />}
              </button>
            </div>
            {branches.length > 0 && <CollapsibleContent><div className="relative mb-2 ml-4 space-y-0.5 pl-3 before:pointer-events-none before:absolute before:inset-y-0 before:left-0 before:w-px before:bg-gradient-to-b before:from-border before:to-transparent">
              {branches.map((branch) => <Button key={branch.id} type="button" variant="ghost" aria-pressed={value === branch.id} className={cn('h-9 w-full justify-between gap-2 px-2 text-left font-normal text-foreground/80', value === branch.id && 'bg-muted/60 text-foreground')} onClick={() => choose(branch.id)}><span className="min-w-0 truncate">{branch.name}</span>{value === branch.id && <Check className="size-3.5 shrink-0" />}</Button>)}
            </div></CollapsibleContent>}
          </Collapsible>
        })}
        {!roots.length && <div className="px-3 py-6 text-center text-sm text-muted-foreground">{t('No projects configured')}</div>}
      </div>
    </PopoverContent>
  </Popover>
}

function TaskDialog({ open, onOpenChange, value, setValue, board, onSave, onDelete, onOpenTask, onMove, onNewSubtask, lockedCreate }) {
  const savingRef = useRef(false)
  const [saving, setSaving] = useState(false)
  if (!value) return null
  const submit = async (event) => {
    event.preventDefault()
    if (!open || savingRef.current) return
    savingRef.current = true
    setSaving(true)
    try {
      await onSave(event.currentTarget.elements.namedItem('title').value)
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }
  const editing = Boolean(value.id)
  const locked = Boolean(lockedCreate) || (editing && Boolean(value.parent_id))
  const parents = board.tasks.filter((item) => !item.parent_id && item.id !== value.id)
  const parentTask = value.parent_id ? board.tasks.find((item) => item.id === value.parent_id) : null
  const subtasks = editing ? board.tasks.filter((item) => item.parent_id === value.id) : []
  const showSubtasks = editing && !value.parent_id
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!savingRef.current) onOpenChange(next) }}>
      <DialogContent aria-describedby={undefined} className={cn('max-h-[90vh] overflow-y-auto', showSubtasks ? 'sm:max-w-4xl' : 'sm:max-w-2xl')} onPointerDownOutside={(event) => event.preventDefault()} onInteractOutside={(event) => event.preventDefault()}>
        <DialogHeader><DialogTitle>{editing ? t("Edit task") : t("Create task")}</DialogTitle></DialogHeader>
        <div className="flex gap-6" inert={saving}>
          <form className="grid flex-1 gap-3" onSubmit={submit} aria-busy={saving}>
            {/* Keep keystrokes local; reset the draft when switching tasks or reopening. */}
            <Input key={open ? value.id ?? 'new' : 'closed'} name="title" required maxLength={240} placeholder={t("Title")} defaultValue={value.title || ''} />
            <Textarea placeholder={t("Content")} value={value.content || ''} onChange={(event) => setValue({ ...value, content: event.target.value })} />
            <div className="grid grid-cols-2 gap-3">
              <DateHintInput hint={t("Request time")} value={inputDate(value.requested_at)} onChange={(event) => setValue({ ...value, requested_at: event.target.value })} />
              <DateHintInput hint={t("Expected finish")} value={inputDate(value.expected_finish)} onChange={(event) => setValue({ ...value, expected_finish: event.target.value })} />
              <ProjectTreeSelect projects={board.projects} value={value.project_id} onChange={(project_id) => setValue({ ...value, project_id })} disabled={locked} />
              <Select value={value.priority_id || undefined} onValueChange={(priority_id) => setValue({ ...value, priority_id })}><SelectTrigger className="w-full"><SelectValue placeholder={t("Priority")} /></SelectTrigger><SelectContent>{board.priorities.map((item) => <SelectItem key={item.id} value={item.id}>{item.name}</SelectItem>)}</SelectContent></Select>
              <Input required placeholder={t("Requester")} value={value.requester || ''} onChange={(event) => setValue({ ...value, requester: event.target.value })} />
              <Select value={value.column_id || undefined} onValueChange={(column_id) => setValue({ ...value, column_id })}><SelectTrigger className="w-full"><SelectValue placeholder={t("Status")} /></SelectTrigger><SelectContent>{board.columns.map((item) => <SelectItem key={item.id} value={item.id}>{item.name}</SelectItem>)}</SelectContent></Select>
            </div>
            {locked && value.parent_id ? <button type="button" onClick={() => parentTask && onOpenTask(parentTask)} className="flex h-9 w-full items-center gap-2 rounded-md border border-input bg-muted/40 px-3 text-left text-sm text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground"><ArrowLeft className="size-3.5 shrink-0" /><span className="truncate">{parentTask?.title || t("Parent task")}</span></button> : <Select value={value.parent_id || '__main'} onValueChange={(parent_id) => setValue({ ...value, parent_id: parent_id === '__main' ? '' : parent_id })}><SelectTrigger className="w-full"><SelectValue placeholder={t("Parent task")} /></SelectTrigger><SelectContent><SelectItem value="__main">{t("This is a main task")}</SelectItem>{parents.map((item) => <SelectItem key={item.id} value={item.id}>{item.title}</SelectItem>)}</SelectContent></Select>}
            {editing && <div className="flex gap-6 border-t pt-3 text-[10px] text-muted-foreground"><span>{t("Created")} {dateTime(value.created_at)}</span><span>{t("Edited")} {dateTime(value.updated_at)}</span></div>}
            <DialogFooter className="items-center sm:justify-between">{editing ? <Button type="button" variant="link" className="text-destructive hover:text-destructive" onClick={onDelete}>{t("Delete")}</Button> : <span />}<Button type="submit" disabled={saving}>{editing ? t("Save changes") : t("Create task")}</Button></DialogFooter>
          </form>
          {showSubtasks && (
            <aside className="hidden w-80 shrink-0 border-l pl-5 sm:block">
              <div className="flex items-center justify-between">
                <h4 className="text-[11px] font-semibold tracking-wide uppercase text-muted-foreground">{t('子任务（{count}）', { count: subtasks.length })}</h4>
                {onNewSubtask && <Tooltip><TooltipTrigger asChild><Button size="icon-sm" variant="outline" onClick={() => onNewSubtask(value)} aria-label={t("Add sub-task")}><Plus /></Button></TooltipTrigger><TooltipContent>{t("Add sub-task")}</TooltipContent></Tooltip>}
              </div>
              <div className="mt-3 max-h-[52vh] overflow-y-auto">
                {subtasks.length ? subtasks.map((child) => <TaskCard key={child.id} item={child} board={board} view="all" columnIndex={0} onEdit={onOpenTask} onMove={onMove} onNewSubtask={() => {}} onHoverEnter={() => {}} onHoverLeave={() => {}} onSuppressPreview={() => {}} />) : <p className="py-6 text-xs text-muted-foreground">{t("No sub tasks yet.")}</p>}
              </div>
            </aside>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}

function DatasourceConfig({ config, draft, setDraft, testingSource, onTest, onConnect, onNew, onEdit, backupProps }) {
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const savedSource = config.datasources.find((source) => source.id === draft.id)
  const connectionChanged = !savedSource || ['name', 'type', 'host', 'database', 'user', 'password'].some((key) => String(draft[key] ?? '') !== String(savedSource[key] ?? '')) || Number(draft.port) !== Number(savedSource.port) || Boolean(draft.ssl) !== Boolean(savedSource.ssl)
  return <section className="space-y-6 py-6">

    <div className="flex items-center justify-between"><h2 className="font-semibold">{t("云数据库")}</h2><Button size="sm" onClick={() => { onNew(); setOpen(true) }}><Plus />{t("数据库")}</Button></div>
    {config.datasources.filter((source) => source.type !== 'sqlite').map((source) => <div key={source.id} className="flex items-center justify-between border-b py-3"><span>{source.name} · {source.type}</span><Button variant="outline" onClick={() => { onEdit(source); setOpen(true) }}>{t("编辑")}</Button></div>)}
    <Dialog open={open} onOpenChange={(value) => { if (!saving) setOpen(value) }}><DialogContent className="max-h-[90vh] gap-0 overflow-y-auto p-0 sm:max-w-[680px]" aria-describedby={undefined} onInteractOutside={(event) => event.preventDefault()}><DialogTitle className="sr-only">{t("数据源")}</DialogTitle>
      <form className="space-y-4 px-6 pb-5 pt-8" onSubmit={async (event) => { event.preventDefault(); setSaving(true); try { await onConnect() } finally { setSaving(false) } }}>
        <fieldset disabled={saving} className="grid grid-cols-12 gap-x-4 gap-y-4">
          <Field className="col-span-8" label={t("名称")}><Input required value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} /></Field>
          <Field className="col-span-4" label={t("数据库类型")}><Select disabled={saving} value={draft.type} onValueChange={(type) => setDraft({ ...draft, type, port: type === 'postgres' ? 5432 : 3306 })}><SelectTrigger className="w-full"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="postgres">PostgreSQL</SelectItem><SelectItem value="mysql">MySQL</SelectItem></SelectContent></Select></Field>
          <Field className="col-span-9" label={t("主机")}><Input required spellCheck={false} value={draft.host} onChange={(event) => setDraft({ ...draft, host: event.target.value })} /></Field>
          <Field className="col-span-3" label={t("端口")}><Input required type="number" min="1" max="65535" value={draft.port} onChange={(event) => setDraft({ ...draft, port: event.target.value })} /></Field>
          <Field className="col-span-12" label={t("数据库")}><Input required value={draft.database} onChange={(event) => setDraft({ ...draft, database: event.target.value })} /></Field>
          <Field className="col-span-6" label={t("连接用户名")}><Input required autoComplete="off" value={draft.user} onChange={(event) => setDraft({ ...draft, user: event.target.value })} /></Field>
          <Field className="col-span-6" label={t("连接密码")}><Input required type="password" autoComplete="off" value={draft.password} onChange={(event) => setDraft({ ...draft, password: event.target.value })} /></Field>
        </fieldset>
        <div className="flex items-center justify-between gap-3 pt-1"><label className="flex items-center gap-2 text-xs text-muted-foreground"><Checkbox disabled={saving} checked={draft.ssl} onCheckedChange={(ssl) => setDraft({ ...draft, ssl: Boolean(ssl) })} />{t("使用 SSL")}</label><div className="flex gap-2"><Button size="sm" disabled={saving || testingSource} type="button" variant="ghost" onClick={onTest}>{t(testingSource ? "正在测试…" : "测试连接")}</Button><Button size="sm" disabled={saving} type="submit">{t(saving ? '正在保存…' : '保存')}</Button></div></div>
      </form>
      <div className="border-t bg-muted/25 px-6 py-5">{connectionChanged || saving ? <p className="text-sm text-muted-foreground">{t('请先保存连接配置。')}</p> : <BackupPanel key={draft.id} {...backupProps} sourceId={draft.id} />}</div>
    </DialogContent></Dialog>

  </section>
}

function ConfigHeader({ title, description, action }) {
  return <header className="flex min-h-20 items-center justify-between border-b"><div><h2 className="text-base font-semibold">{title}</h2>{description && <p className="mt-1 text-xs text-muted-foreground">{description}</p>}</div>{action}</header>
}

function ItemActions({ name, onAddBranch, onEdit, onDelete }) {
  return <DropdownMenu modal={false}><DropdownMenuTrigger asChild><Button variant="ghost" size="icon-sm" className="shrink-0 text-muted-foreground hover:text-foreground" aria-label={`${name} · ${t('更多操作')}`}><MoreHorizontal /></Button></DropdownMenuTrigger><DropdownMenuContent align="end">
    {onAddBranch && <DropdownMenuItem onSelect={onAddBranch}><Plus />{t('添加分支')}</DropdownMenuItem>}
    <DropdownMenuItem onSelect={onEdit}><Pencil />{t('Edit')}</DropdownMenuItem>
    <DropdownMenuItem variant="destructive" onSelect={onDelete}><Trash2 />{t('Remove')}</DropdownMenuItem>
  </DropdownMenuContent></DropdownMenu>
}

function ProjectTree({ projects, onAddProject, onAddBranch, onEdit, onDelete }) {
  const roots = projects.filter((item) => !item.parent_id)
  return <section>
    <ConfigHeader title={t('Projects & branches')} action={<Button size="sm" onClick={onAddProject}><Plus />{t('Project')}</Button>} />
    <div className="py-3">
      {roots.map((root) => {
        const branches = projects.filter((item) => item.parent_id === root.id)
        return <Collapsible key={root.id} defaultOpen className="border-b border-border/40 last:border-0">
          <div className="group my-1 flex min-h-12 items-center gap-2 rounded-md px-2 transition-colors hover:bg-muted/50">
            {branches.length > 0 ? <CollapsibleTrigger asChild><Button variant="ghost" size="icon-sm" aria-label={t('展开或收起分支')} className="shrink-0 text-muted-foreground data-[state=open]:[&_svg]:rotate-90"><ChevronRight className="size-3.5 transition-transform" /></Button></CollapsibleTrigger> : <span className="size-8 shrink-0" aria-hidden="true" />}
            <span className="min-w-0 truncate text-sm font-medium">{root.name}</span>
            {branches.length > 0 && <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] tabular-nums text-muted-foreground" title={t('{count} 个分支', { count: branches.length })} aria-label={t('{count} 个分支', { count: branches.length })}>{branches.length}</span>}
            <div className="flex-1" />
            <ItemActions name={root.name} onAddBranch={() => onAddBranch(root.id)} onEdit={() => onEdit(root.id)} onDelete={() => onDelete(root.id)} />
          </div>
          {branches.length > 0 && <CollapsibleContent>
            <div className="relative mb-3 ml-6 mr-2 space-y-0.5 pl-5 before:pointer-events-none before:absolute before:inset-y-0 before:left-0 before:w-px before:bg-gradient-to-b before:from-border before:to-transparent">
              {branches.map((branch) => <div key={branch.id} className="flex min-h-10 items-center gap-3 rounded-md py-1 pl-2 pr-0 transition-colors hover:bg-muted/50">
                <span className="min-w-0 flex-1 truncate text-sm text-foreground/80">{branch.name}</span>
                <ItemActions name={branch.name} onEdit={() => onEdit(branch.id)} onDelete={() => onDelete(branch.id)} />
              </div>)}
            </div>
          </CollapsibleContent>}
        </Collapsible>
      })}
      {!roots.length && <div className="py-10 text-center text-sm text-muted-foreground">{t('No projects configured.')}</div>}
    </div>
  </section>
}

function SimpleConfig({ type, items, onAdd, onEdit, onDelete, onReorder, onSetDefault }) {
  const columnMode = type === 'column'
  const [dragged, setDragged] = useState(null)
  const [target, setTarget] = useState(null)
  const [savingOrder, setSavingOrder] = useState(false)
  const dragGeometry = useRef({ width: 0, offset: 0 })
  const ordered = columnMode ? [...items].sort((a, b) => Number(a.position) - Number(b.position)) : items
  const preview = [...ordered]
  const origin = preview.findIndex((item) => item.id === dragged)
  if (origin >= 0 && target !== null) {
    const [moving] = preview.splice(origin, 1)
    preview.splice(target, 0, moving)
  }
  const resetDrag = () => { setDragged(null); setTarget(null) }
  async function reorder(id, targetId, before) {
    resetDrag()
    if (savingOrder || id === targetId) return
    setSavingOrder(true)
    try { await onReorder(id, targetId, before) } finally { setSavingOrder(false) }
  }
  return <section><ConfigHeader title={columnMode ? t('Board columns') : t('Priorities')} description={columnMode ? undefined : t('Use a small set of clear urgency levels.')} action={<Button size="sm" disabled={savingOrder} onClick={onAdd}><Plus />{columnMode ? t('Column') : t('Priority')}</Button>} />
    <div className="py-6"><div className={cn("grid auto-cols-[minmax(220px,1fr)] grid-flow-col overflow-x-auto", columnMode ? "border-t" : "border-y")} aria-busy={savingOrder}
      onDragOver={(event) => {
        if (!columnMode || !dragged || savingOrder) return
        event.preventDefault(); event.dataTransfer.dropEffect = 'move'
        const container = event.currentTarget
        const rect = container.getBoundingClientRect()
        if (event.clientX < rect.left + 28) container.scrollLeft -= 20
        else if (event.clientX > rect.right - 28) container.scrollLeft += 20
        const { width, offset } = dragGeometry.current
        const center = event.clientX - rect.left + container.scrollLeft - offset + width / 2
        setTarget(Math.max(0, Math.min(ordered.length - 1, Math.floor(center / width))))
      }}
      onDrop={(event) => {
        if (!columnMode || !dragged || savingOrder || target === null) return
        event.preventDefault()
        const remaining = ordered.filter((item) => item.id !== dragged)
        if (!remaining.length || target === origin) { resetDrag(); return }
        const before = target < remaining.length
        reorder(dragged, remaining[before ? target : remaining.length - 1].id, before)
      }}>
      {ordered.map((item, index) => <div key={item.id} data-column-id={item.id}
        style={dragged ? { transform: `translateX(${(preview.findIndex((entry) => entry.id === item.id) - index) * dragGeometry.current.width}px)` } : undefined}
        className={cn('relative flex min-h-36 flex-col p-4 transition-transform duration-150 motion-reduce:transition-none', columnMode ? 'after:pointer-events-none after:absolute after:inset-y-0 after:right-0 after:w-px after:bg-gradient-to-b after:from-border after:to-transparent' : 'border-r first:border-l', columnMode && preview[0]?.id === item.id && 'before:pointer-events-none before:absolute before:inset-y-0 before:left-0 before:w-px before:bg-gradient-to-b before:from-border before:to-transparent', dragged === item.id && 'z-10 bg-primary/5 outline-2 -outline-offset-2 outline-dashed outline-primary/50 opacity-50')}>
        <div className="flex items-center gap-2">{columnMode && <button type="button" draggable={!savingOrder} disabled={savingOrder} className="-ml-1 cursor-grab rounded p-1 text-muted-foreground hover:bg-muted active:cursor-grabbing focus-visible:outline-2 focus-visible:outline-ring" title={t('拖拽调整顺序')} aria-label={t('拖拽调整顺序')} onDragStart={(event) => {
          const card = event.currentTarget.closest('[data-column-id]')
          const rect = card.getBoundingClientRect()
          dragGeometry.current = { width: rect.width, offset: event.clientX - rect.left }
          setDragged(item.id); setTarget(index)
          event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', item.id)
          event.dataTransfer.setDragImage(card, event.clientX - rect.left, event.clientY - rect.top)
        }} onDragEnd={resetDrag} onKeyDown={(event) => {
          const offset = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0
          if (!offset) return
          event.preventDefault()
          if (ordered[index + offset]) reorder(item.id, ordered[index + offset].id, offset < 0)
        }}><GripVertical className="size-4" /></button>}<span className="size-2 rounded-full" style={{ background: item.color }} /><span className="min-w-0 flex-1 truncate text-sm font-medium">{item.name}</span><DropdownMenu modal={false}><DropdownMenuTrigger asChild><Button disabled={savingOrder || Boolean(dragged)} variant="ghost" size="icon-sm" className="shrink-0 text-muted-foreground" aria-label={t('更多操作')}><MoreHorizontal /></Button></DropdownMenuTrigger><DropdownMenuContent align="end">{columnMode && !Number(item.is_todo) && <DropdownMenuItem onSelect={async () => { setSavingOrder(true); try { await onSetDefault(item.id) } finally { setSavingOrder(false) } }}><Check />{t('设为默认待办列')}</DropdownMenuItem>}<DropdownMenuItem onSelect={() => onEdit(item.id)}><Pencil />{t('Edit')}</DropdownMenuItem><DropdownMenuItem variant="destructive" onSelect={() => onDelete(item.id)}><Trash2 />{t('Remove')}</DropdownMenuItem></DropdownMenuContent></DropdownMenu></div>
        {Number(item.is_todo) ? <Badge variant="secondary" className="mt-3 w-fit">{t('Default To do')}</Badge> : <div className="flex-1" />}
      </div>)}
    </div></div>
  </section>
}

function PriorityConfig({ items, onAdd, onEdit, onDelete }) {
  const ordered = [...items].sort((a, b) => Number(a.position) - Number(b.position))
  return <section>
    <ConfigHeader title={t('Priorities')} action={<Button size="sm" onClick={onAdd}><Plus />{t('Priority')}</Button>} />
    <div className="py-3">
      {ordered.map((item, index) => {
        return <div key={item.id} className="border-b border-border/40 last:border-0">
          <div className="my-1 flex min-h-14 items-center gap-4 rounded-md px-3 transition-colors hover:bg-muted/50">
            <span className="w-5 shrink-0 text-[11px] tabular-nums text-muted-foreground/60">{String(index + 1).padStart(2, '0')}</span>
            <button type="button" title={t('Edit')} aria-label={`${t('Edit')} · ${item.name}`} onClick={() => onEdit(item.id)} className="flex min-w-0 items-center gap-3 rounded-md py-1 text-left focus-visible:outline-2 focus-visible:outline-ring">
              <span className="size-3 shrink-0 rounded-full" style={{ backgroundColor: item.color }} />
              <span className="truncate text-sm font-medium">{item.name}</span>
            </button>
            <div className="flex-1" />
            <ItemActions name={item.name} onEdit={() => onEdit(item.id)} onDelete={() => onDelete(item.id)} />
          </div>
        </div>
      })}
      {!ordered.length && <div className="py-10 text-center text-sm text-muted-foreground">{t('暂无紧急度')}</div>}
    </div>
  </section>
}

function ConfigPage({ onBoard, ...props }) {
  const [tab, setTab] = useState('datasources')
  const tabs = [
    ['datasources', Database, t('数据源')], ['columns', Columns3, t("Board columns")],
    ['projects', ListTree, t("Projects & branches")], ['priorities', Activity, t("Priorities")], ['other', Settings2, t('其他')],
  ]
  return <main className="flex h-full min-w-0 flex-col overflow-hidden p-6">
    <PageToolbar settings onNavigate={onBoard} actions={<span className="mr-2 text-xs text-muted-foreground">v{APP_VERSION}</span>}>
      <Tabs value={tab} onValueChange={setTab}><TabsList>{tabs.map(([id, Icon, label]) => <TabsTrigger key={id} value={id}><Icon />{label}</TabsTrigger>)}</TabsList></Tabs>
    </PageToolbar>
    <div className="min-h-0 flex-1 overflow-y-auto border-t [scrollbar-gutter:stable]"><div className="mx-auto max-w-7xl">
    {tab === 'datasources' && <DatasourceConfig {...props.datasourceProps} backupProps={props.backupProps} />}
    {tab === 'columns' && <SimpleConfig type="column" items={props.board.columns} {...props.columnProps} />}
    {tab === 'projects' && <ProjectTree projects={props.board.projects} {...props.projectProps} />}
    {tab === 'priorities' && <PriorityConfig items={props.board.priorities} {...props.priorityProps} />}
    {tab === 'other' && <section><ConfigHeader title={t('其他')} /><div className="py-6"><LanguageSwitcher /></div></section>}
  </div></div></main>
}

const colorPalette = ['#6d5dfc', '#3685e5', '#2f9d65', '#d99425', '#d45d40', '#bb3e5d', '#64748b', '#202020']

function ConfigItemDialog({ value, setValue, onSave, onOpenChange }) {
  if (!value) return null
  const hasColor = value.type === 'column' || value.type === 'priority'
  return <Dialog open={Boolean(value)} onOpenChange={onOpenChange}><DialogContent><DialogHeader><DialogTitle>{t(value.id ? '编辑{type}' : '新增{type}', { type: itemType(value.type) })}</DialogTitle><DialogDescription>{hasColor ? t("Set the name and color together.") : t("Enter a clear, concise name.")}</DialogDescription></DialogHeader><div className="grid gap-5"><Field label={t("Name")}><Input autoFocus value={value.name} onChange={(event) => setValue({ ...value, name: event.target.value })} /></Field>{hasColor && <Field label={t("Color palette")}><div className="flex flex-wrap gap-2">{colorPalette.map((color) => <button key={color} type="button" className={cn('size-9 rounded-md border-2 transition-transform hover:scale-105', value.color === color ? 'border-foreground' : 'border-transparent')} style={{ background: color }} onClick={() => setValue({ ...value, color })} aria-label={t('选择颜色 {color}', { color })} />)}</div></Field>}</div><DialogFooter><Button variant="outline" onClick={() => onOpenChange(false)}>{t("Cancel")}</Button><Button disabled={!value.name.trim()} onClick={onSave}>{t("Save")}</Button></DialogFooter></DialogContent></Dialog>
}

function ConfirmDeleteDialog({ target, onOpenChange, onConfirm }) {
  return <AlertDialog open={Boolean(target)} onOpenChange={onOpenChange}><AlertDialogContent><AlertDialogHeader><AlertDialogTitle>{t('确定移除{type}？', { type: itemType(target?.type) })}</AlertDialogTitle><AlertDialogDescription>{target?.type === 'task' ? t("The task and its subtasks will be soft deleted and hidden from the board.") : t("This change is applied immediately and cannot be undone from the interface.")}</AlertDialogDescription></AlertDialogHeader><AlertDialogFooter><AlertDialogCancel>{t("Cancel")}</AlertDialogCancel><AlertDialogAction variant="destructive" onClick={onConfirm}>{t("Remove")}</AlertDialogAction></AlertDialogFooter></AlertDialogContent></AlertDialog>
}

function FloatingNote({ open, setOpen, content, contentKey, setContent, status, disabled }) {
  const triggerRef = useRef(null)
  const close = () => { setOpen(false); triggerRef.current?.focus() }
  return <>
    <Tooltip><TooltipTrigger asChild><Button ref={triggerRef} className={cn('fixed right-6 bottom-6 z-40 size-11 rounded-xl border shadow-sm transition-colors', open && 'bg-muted text-foreground hover:bg-muted/80')} size="icon" variant={open ? 'outline' : 'default'} onClick={() => setOpen(!open)} aria-label={t(open ? 'Close note' : 'Open note')} aria-expanded={open} aria-controls="workspace-note"><StickyNote className="size-5" /></Button></TooltipTrigger><TooltipContent side="left">{t('便签')}</TooltipContent></Tooltip>
    {open && <section id="workspace-note" aria-labelledby="workspace-note-title" className="fixed right-6 bottom-20 z-40 flex h-[420px] max-h-[calc(100dvh-7rem)] w-[400px] max-w-[calc(100vw-3rem)] flex-col overflow-hidden rounded-2xl border border-border/80 bg-background shadow-[0_12px_48px_-16px_rgba(0,0,0,0.22)] animate-in fade-in-0 slide-in-from-bottom-2 duration-150 motion-reduce:animate-none" onKeyDown={(event) => { if (event.key === 'Escape' && !event.defaultPrevented) { event.stopPropagation(); close() } }}>
      <header className="flex shrink-0 items-center justify-between px-5 pt-4 pb-3">
        <div className="flex items-center gap-2.5"><StickyNote className="size-4 text-muted-foreground" /><h2 id="workspace-note-title" className="text-sm font-semibold">{t('便签')}</h2></div>
        <div className="flex items-center gap-0.5">
          <Button variant="ghost" size="icon-sm" className="text-muted-foreground" onClick={close} aria-label={t('Close note')}><X /></Button>
        </div>
      </header>
      <div className="mx-5 h-px shrink-0 bg-border/60" />
      <Textarea key={contentKey} autoFocus readOnly={disabled} aria-label={t('便签内容')} className="min-h-0 flex-1 resize-none rounded-none border-0 px-5 py-4 text-sm leading-7 shadow-none [field-sizing:fixed] placeholder:text-muted-foreground/60 focus-visible:border-transparent focus-visible:ring-0 dark:bg-transparent" placeholder={t('Write a note…')} defaultValue={content} onChange={(event) => setContent(event.target.value)} />
      <footer className="flex shrink-0 items-start gap-2 border-t border-border/40 bg-muted/25 px-5 py-3 text-[11px] leading-5 text-muted-foreground"><span className="mt-2 size-1 shrink-0 rounded-full bg-current opacity-50" /><span role="status" className="min-w-0 break-words">{message(status)}</span></footer>
    </section>}
  </>
}

function HistorySheet({ open, onOpenChange, board }) {
  const events = board.movements.map((event) => {
    let details = null
    try { details = event.details ? JSON.parse(event.details) : null } catch { /* legacy entry */ }
    return { ...event, details, action: event.event_type || (event.from_column_id ? 'move' : 'create') }
  }).sort((a, b) => new Date(b.details?.recordedAt || b.moved_at) - new Date(a.details?.recordedAt || a.moved_at))
  const labels = { title: 'Title', content: 'Content', requester: 'Requester', requested_at: 'Request time', expected_finish: 'Expected finish', project_id: 'Project', priority_id: 'Priority', column_id: 'Status', parent_id: 'Parent task' }
  const display = (field, value) => {
    if (value == null || value === '') return '—'
    if (typeof value === 'object') return value.name || value.id
    if (['requested_at', 'expected_finish'].includes(field)) return date(value)
    return String(value)
  }
  return <Sheet open={open} onOpenChange={onOpenChange}><SheetContent className="sm:max-w-lg" aria-describedby={undefined}><SheetHeader><SheetTitle>{t('History')}</SheetTitle></SheetHeader>
    <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-6 [scrollbar-gutter:stable]">
      {events.map((event) => {
        const title = event.task_title || board.tasks.find((task) => task.id === event.task_id)?.title || t('Deleted task')
        const before = event.details?.before, after = event.details?.after
        const changed = Object.keys(labels).filter((field) => JSON.stringify(before?.[field] ?? null) !== JSON.stringify(after?.[field] ?? null))
        const from = before?.column_id?.name || board.columns.find((column) => column.id === event.from_column_id)?.name
        const to = after?.column_id?.name || board.columns.find((column) => column.id === event.to_column_id)?.name
        return <article key={event.id} className="border-b border-border/50 py-4 last:border-0">
          <div className="flex items-start gap-2"><Badge variant="secondary" className={cn('shrink-0', event.action === 'delete' && 'text-destructive')}>{t(({ create: '创建', edit: '修改', move: '移动', delete: '删除' })[event.action] || '修改')}</Badge><span className="min-w-0 break-words text-sm font-medium">{title}</span></div>
          {event.action === 'move' && <p className="mt-2 break-words text-xs text-muted-foreground">{from || t('Unknown')} → {to || t('Unknown')}</p>}
          {event.details?.causeTaskId && <p className="mt-2 text-xs text-muted-foreground">{t('随主任务操作')}</p>}
          {changed.length > 0 && <details className="mt-2 text-xs"><summary className="cursor-pointer text-muted-foreground">{t('变更详情')}</summary><div className="mt-2 space-y-3 rounded-md bg-muted/40 p-3">{changed.map((field) => <div key={field}><p className="mb-1 font-medium">{t(labels[field])}</p><div className="grid grid-cols-[1fr_auto_1fr] items-start gap-2"><span className="max-h-48 overflow-auto whitespace-pre-wrap break-words text-muted-foreground">{display(field, before?.[field])}</span><span className="text-muted-foreground">→</span><span className="max-h-48 overflow-auto whitespace-pre-wrap break-words">{display(field, after?.[field])}</span></div></div>)}</div></details>}
          <time className="mt-2 block text-[11px] text-muted-foreground">{new Intl.DateTimeFormat(getLocale(), { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone: 'Asia/Shanghai' }).format(new Date(event.details?.recordedAt || event.moved_at))}</time>
        </article>
      })}
      {!events.length && <p className="py-8 text-center text-sm text-muted-foreground">{t('暂无操作记录')}</p>}
    </div>
  </SheetContent></Sheet>
}

function Workspace({ initialConfig, identity, notify }) {
  const [page, setPage] = useState('board')
  const [board, setBoard] = useState(null)
  const [loadError, setLoadError] = useState('')
  const [legacy, setLegacy] = useState(() => {
    try {
      if (localStorage.getItem('scrum-canvas-legacy-imported')) return null
      const board = JSON.parse(localStorage.getItem('scrum-canvas-demo') || 'null')
      const note = localStorage.getItem('scrum-canvas-note') || ''
      return board || note ? { board, note } : null
    } catch { return null }
  })
  const [importing, setImporting] = useState(false)
  const api = (path, options = {}) => requestApi(path, { ...options, headers: { ...options.headers, 'X-User-Id': identity.id, 'X-Datasource-Id': identity.sourceId } })
  const [config, setConfig] = useState(initialConfig)
  const [taskValue, setTaskValue] = useState(null)
  const [taskOpen, setTaskOpen] = useState(false)
  const [lockedCreate, setLockedCreate] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [configEditor, setConfigEditor] = useState(null)
  const [deleteTarget, setDeleteTarget] = useState(null)
  const [noteOpen, setNoteOpen] = useState(false)
  const [desktopClosing, setDesktopClosing] = useState(false)
  const desktopCloseSent = useRef(false)
  const [noteContentKey, setNoteContentKey] = useState(0)
  const [noteEditRevision, setNoteEditRevision] = useState(0)
  const noteSaveTimer = useRef(null)
  const [noteLoaded, setNoteLoaded] = useState(false)
  const [noteStatus, setNoteStatus] = useState(t("正在加载…"))
  const [noteVersion, setNoteVersion] = useState(0)
  const [noteDirty, setNoteDirty] = useState(false)
  const [noteSaving, setNoteSaving] = useState(false)
  const [noteConflict, setNoteConflict] = useState(false)
  const latestNote = useRef('')
  const [testingSource, setTestingSource] = useState(false)
  const [draft, setDraft] = useState({ name: '', type: 'postgres', host: '127.0.0.1', port: 5432, database: '', user: '', password: '', ssl: false })


  const reloadBoard = async () => {
    try { setBoard(await api('/board')); setLoadError(''); setTaskOpen(false); setTaskValue(null); setConfigEditor(null); setDeleteTarget(null) }
    catch (error) { setLoadError(error.message); notify(error.message, true) }
  }
  const reloadNote = async () => {
    try {
      const note = await api('/note')
      clearTimeout(noteSaveTimer.current); noteSaveTimer.current = null
      latestNote.current = note.content; setNoteContentKey((key) => key + 1)
      setNoteVersion(note.version); setNoteDirty(false); setNoteConflict(false); setNoteLoaded(true); setNoteStatus(t("已保存"))
    } catch (error) { setNoteStatus(t("加载失败")); setNoteLoaded(false); notify(error.message, true) }
  }
  const importBrowserData = async () => {
    setImporting(true)
    try {
      const next = await api('/import-legacy', { method: 'POST', body: { ...legacy, version: board.version } })
      setBoard(next); setLegacy(null); await reloadNote()
      localStorage.setItem('scrum-canvas-legacy-imported', JSON.stringify({ userId: identity.id, sourceId: identity.sourceId }))
      notify(t("浏览器旧数据已导入，原浏览器副本仍保留。"))
    } catch (error) { setLoadError(error.message); notify(error.message, true) }
    finally { setImporting(false) }
  }
  useEffect(() => { reloadBoard(); reloadNote() }, [])
  const editNote = (content) => {
    latestNote.current = content
    clearTimeout(noteSaveTimer.current)
    noteSaveTimer.current = setTimeout(() => {
      noteSaveTimer.current = null
      setNoteEditRevision((revision) => revision + 1)
    }, 650)
    setNoteDirty(true); setNoteStatus(t("待保存"))
  }
  useEffect(() => () => clearTimeout(noteSaveTimer.current), [])
  useEffect(() => {
    if (!noteLoaded || !noteDirty || noteSaving || noteConflict || noteSaveTimer.current !== null) return
    const content = latestNote.current
    setNoteSaving(true); setNoteStatus(t("正在保存…"))
    ;(async () => {
      try {
        const note = await api('/note', { method: 'PUT', body: { content, version: noteVersion } })
        setNoteVersion(note.version)
        if (latestNote.current === content) { setNoteDirty(false); setNoteStatus(t("已保存")) }
      } catch (error) { setNoteConflict(true); setNoteStatus(t("保存失败")); notify(error.message, true) }
      finally { setNoteSaving(false) }
    })()
  }, [noteEditRevision, noteLoaded, noteDirty, noteSaving, noteConflict, noteVersion])

  useEffect(() => {
    window.__SCRUM_DESKTOP_READY__ = true
    const close = () => {
      if (taskOpen || configEditor) { notify(t('请先保存或关闭编辑窗口。'), true); return }
      if (noteConflict && noteDirty) { setNoteOpen(true); notify(t('便签未保存，请保留草稿后重试。'), true); return }
      clearTimeout(noteSaveTimer.current); noteSaveTimer.current = null
      setNoteEditRevision((revision) => revision + 1)
      setDesktopClosing(true)
    }
    window.addEventListener('scrum-desktop-close', close)
    return () => { window.__SCRUM_DESKTOP_READY__ = false; window.removeEventListener('scrum-desktop-close', close) }
  }, [taskOpen, configEditor, noteConflict, noteDirty])
  useEffect(() => {
    if (!desktopClosing) return
    if (noteConflict) { setDesktopClosing(false); setNoteOpen(true); return }
    if (noteDirty || noteSaving || desktopCloseSent.current) return
    desktopCloseSent.current = true
    notify(t('正在关闭…'))
    requestApi('/desktop/close', { method: 'POST', headers: { 'X-Scrum-Desktop': '1' } }).catch((error) => {
      desktopCloseSent.current = false; setDesktopClosing(false); notify(error.message, true)
    })
  }, [desktopClosing, noteConflict, noteDirty, noteSaving])

  useEffect(() => {
    const closing = () => { fetch('/api/backup/closing', { method: 'POST', keepalive: true }).catch(() => {}) }
    window.addEventListener('pagehide', closing)
    return () => window.removeEventListener('pagehide', closing)
  }, [])
  useEffect(() => {
    const protectDraft = (event) => { if (noteDirty || noteSaving || taskOpen || configEditor) { event.preventDefault(); event.returnValue = '' } }
    window.addEventListener('beforeunload', protectDraft)
    return () => window.removeEventListener('beforeunload', protectDraft)
  }, [noteDirty, noteSaving, taskOpen, configEditor])
  const newTask = (projectId = '') => {
    const todo = board.columns.find((item) => Number(item.is_todo)) || board.columns[0]
    setTaskValue({ title: '', content: '', requester: '', requested_at: inputDate(new Date().toISOString()), expected_finish: '', project_id: projectId || '', priority_id: board.priorities[1]?.id || board.priorities[0]?.id, column_id: todo?.id, parent_id: '' })
    setLockedCreate(false)
    setTaskOpen(true)
  }
  const editTask = (item) => { setTaskValue({ ...item }); setLockedCreate(false); setTaskOpen(true) }
  const newSubtask = (parent) => {
    const todo = board.columns.find((item) => Number(item.is_todo)) || board.columns[0]
    setTaskValue({ title: '', content: '', requester: '', requested_at: inputDate(new Date().toISOString()), expected_finish: '', project_id: parent.project_id || '', priority_id: board.priorities[1]?.id || board.priorities[0]?.id, column_id: todo?.id, parent_id: parent.id })
    setLockedCreate(true)
    setTaskOpen(true)
  }

  const saveTask = async (title) => {
    try {
      const payload = { ...taskValue, title, expected_finish: toDate(taskValue.expected_finish), requested_at: toDate(taskValue.requested_at), parent_id: taskValue.parent_id || null, boardVersion: board.version }
      setBoard(await api(taskValue.id ? '/tasks/' + taskValue.id : '/tasks', { method: taskValue.id ? 'PUT' : 'POST', body: payload }))
      setTaskOpen(false); notify(t("任务已保存"))
    } catch (error) { notify(error.message, true); setLoadError(error.message) }
  }
  const moveTask = async (id, target) => {
    try { setBoard(await api('/tasks/' + id + '/move', { method: 'POST', body: { columnId: target, boardVersion: board.version } })) }
    catch (error) { notify(error.message, true); setLoadError(error.message) }
  }
  const deleteTask = async (id) => {
    try { setBoard(await api('/tasks/' + id, { method: 'DELETE', body: { boardVersion: board.version } })); setTaskOpen(false); notify(t("任务已删除")) }
    catch (error) { notify(error.message, true); setLoadError(error.message) }
  }

  const testSource = async () => {
    if (testingSource) return
    setTestingSource(true)
    try {
      await api('/datasources/test', { method: 'POST', body: { ...draft, port: Number(draft.port) } })
      notify('连接成功')
    } catch (error) { notify(error.message, true) }
    finally { setTestingSource(false) }
  }

  const canLeave = () => { if (noteDirty || noteSaving) { setNoteOpen(true); notify(t("便签尚未保存，请先保留草稿。"), true); return false } return true }
  const connectSource = async () => { if (!canLeave()) return; try { const result = await api('/datasources', { method: 'POST', body: { ...draft, port: Number(draft.port) } }); setConfig(result.config); setDraft((current) => ({ ...current, id: result.sourceId })); notify(t("云数据库配置已保存")) } catch (error) { notify(error.message, true) } }


  const saveConfigImmediately = async (next) => {
    try {
      setBoard(await api('/board-config', { method: 'PUT', body: { version: board.version, columns: next.columns, projects: next.projects, priorities: next.priorities } }))
      setConfigEditor(null); notify(t("Configuration updated"))
    } catch (error) { notify(error.message, true); setLoadError(error.message) }
  }

  const openAddConfig = (type, parentId = null) => setConfigEditor({ type, id: null, name: '', color: '#6d5dfc', parentId })
  const openEditConfig = (type, id) => {
    const list = type === 'column' ? board.columns : type === 'priority' ? board.priorities : board.projects
    const item = list.find((entry) => entry.id === id)
    setConfigEditor({ type, id, name: item.name, color: item.color || '#6d5dfc', parentId: item.parent_id || null })
  }
  const saveConfigEditor = async () => {
    const next = structuredClone(board)
    const listName = configEditor.type === 'column' ? 'columns' : configEditor.type === 'priority' ? 'priorities' : 'projects'
    if (configEditor.id) {
      const item = next[listName].find((entry) => entry.id === configEditor.id)
      item.name = configEditor.name.trim()
      if (configEditor.type !== 'project') item.color = configEditor.color
    } else if (configEditor.type === 'column') next.columns.push({ id: newId(), name: configEditor.name.trim(), color: configEditor.color, position: next.columns.length, is_todo: 0, created_at: new Date().toISOString() })
    else if (configEditor.type === 'priority') next.priorities.push({ id: newId(), name: configEditor.name.trim(), color: configEditor.color, position: next.priorities.length, created_at: new Date().toISOString() })
    else next.projects.push({ id: newId(), name: configEditor.name.trim(), parent_id: configEditor.parentId, created_at: new Date().toISOString() })
    await saveConfigImmediately(next)
  }
  const requestDeleteConfig = (type, id) => {
    const used = type === 'column' ? board.tasks.some((item) => item.column_id === id) : type === 'priority' ? board.tasks.some((item) => item.priority_id === id) : board.tasks.some((item) => item.project_id === id)
    if (used) return notify(t('此{type}仍被任务使用', { type: itemType(type) }), true)
    if (type === 'column' && board.columns.find((item) => item.id === id)?.is_todo) return notify(t("The default To do column cannot be removed"), true)
    setDeleteTarget({ type, id, label: type })
  }
  const confirmDelete = async () => {
    const target = deleteTarget
    setDeleteTarget(null)
    if (target.type === 'task') return deleteTask(target.id)
    const next = structuredClone(board)
    if (target.type === 'column') next.columns = next.columns.filter((item) => item.id !== target.id)
    if (target.type === 'priority') next.priorities = next.priorities.filter((item) => item.id !== target.id)
    if (target.type === 'project') next.projects = next.projects.filter((item) => item.id !== target.id && item.parent_id !== target.id)
    await saveConfigImmediately(next)
  }
  const setDefaultColumn = async (id) => {
    if (!board.columns.some((item) => item.id === id) || board.columns.some((item) => item.id === id && Number(item.is_todo))) return
    const next = structuredClone(board)
    next.columns.forEach((item) => { item.is_todo = item.id === id ? 1 : 0 })
    await saveConfigImmediately(next)
  }
  const reorderColumn = async (id, targetId, before) => {
    const next = structuredClone(board)
    next.columns.sort((a, b) => Number(a.position) - Number(b.position))
    const oldOrder = next.columns.map((item) => item.id).join(',')
    const from = next.columns.findIndex((item) => item.id === id)
    if (from < 0 || id === targetId || !next.columns.some((item) => item.id === targetId)) return
    const [moved] = next.columns.splice(from, 1)
    const targetIndex = next.columns.findIndex((item) => item.id === targetId)
    next.columns.splice(targetIndex + (before ? 0 : 1), 0, moved)
    if (oldOrder === next.columns.map((item) => item.id).join(',')) return
    next.columns.forEach((item, position) => { item.position = position })
    await saveConfigImmediately(next)
  }

  const configProps = {
    backupProps: { api, config, notify: notify, local: config.datasources.find((source) => source.id === identity.sourceId)?.type === 'sqlite', beforeSync: async () => { if (!canLeave()) throw new Error(t("请先保存或处理便签草稿。")); setNoteOpen(false) }, onComplete: async () => { await reloadBoard(); await reloadNote() } },
    datasourceProps: { config, draft, setDraft, testingSource, onTest: testSource, onConnect: connectSource, onNew: () => { setDraft(emptyDatasource) }, onEdit: (source) => { const { hasSavedPassword: _saved, ...editable } = source; setDraft({ ...emptyDatasource, ...editable, ssl: Boolean(editable.ssl) }) } },
    columnProps: { onAdd: () => openAddConfig('column'), onEdit: (id) => openEditConfig('column', id), onDelete: (id) => requestDeleteConfig('column', id), onReorder: reorderColumn, onSetDefault: setDefaultColumn },
    projectProps: { onAddProject: () => openAddConfig('project'), onAddBranch: (id) => openAddConfig('project', id), onEdit: (id) => openEditConfig('project', id), onDelete: (id) => requestDeleteConfig('project', id) },
    priorityProps: { onAdd: () => openAddConfig('priority'), onEdit: (id) => openEditConfig('priority', id), onDelete: (id) => requestDeleteConfig('priority', id) },
  }

  return <TooltipProvider><div className="flex h-full min-w-[1024px] flex-col bg-background">{legacy && board && <div className="flex shrink-0 items-center justify-between gap-3 border-b bg-muted/40 px-8 py-3 text-sm"><span>{t("检测到浏览器旧数据。可导入当前账号的空工作空间，替换其看板配置；原浏览器副本保留。")}</span><Button size="sm" disabled={importing || noteSaving || noteDirty} onClick={importBrowserData}>{importing ? t("正在导入…") : t("导入浏览器旧数据")}</Button><Button size="sm" variant="ghost" onClick={() => setLegacy(null)}>{t("暂不导入")}</Button></div>}<div className="min-h-0 flex-1">{!board ? <div className="p-8 text-sm text-muted-foreground">{loadError ? t("加载失败，请重试或退出后检查数据源。") : t("正在加载个人工作空间…")}</div> : page === 'board' ? <BoardPage board={board} onNew={newTask} onNewSubtask={newSubtask} onEdit={editTask} onMove={moveTask} onHistory={() => setHistoryOpen(true)} onConfig={() => setPage('config')} /> : <ConfigPage board={board} onBoard={() => setPage('board')} {...configProps} />}</div>{board && <><TaskDialog open={taskOpen} onOpenChange={setTaskOpen} value={taskValue} setValue={setTaskValue} board={board} onSave={saveTask} onDelete={() => setDeleteTarget({ type: 'task', id: taskValue.id, label: 'task' })} onOpenTask={editTask} onMove={moveTask} onNewSubtask={newSubtask} lockedCreate={lockedCreate} /><ConfigItemDialog value={configEditor} setValue={setConfigEditor} onSave={saveConfigEditor} onOpenChange={(open) => { if (!open) setConfigEditor(null) }} /><ConfirmDeleteDialog target={deleteTarget} onOpenChange={(open) => { if (!open) setDeleteTarget(null) }} onConfirm={confirmDelete} /><HistorySheet open={historyOpen} onOpenChange={setHistoryOpen} board={board} /></>}<FloatingNote open={noteOpen} setOpen={setNoteOpen} content={latestNote.current} contentKey={noteContentKey} setContent={editNote} status={noteStatus} disabled={!noteLoaded || noteConflict || desktopClosing} /></div></TooltipProvider>
}
