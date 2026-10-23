import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Check, X } from 'lucide-react'
import { message } from '@/lib/i18n'

export function useNotices() {
  const [notices, setNotices] = useState([])
  const timers = useRef(new Set())
  useEffect(() => () => { timers.current.forEach(clearTimeout); timers.current.clear() }, [])
  const notify = useCallback((text, error = false) => {
    const id = crypto.randomUUID()
    setNotices((items) => [...items, { id, text, error }])
    const timer = setTimeout(() => { setNotices((items) => items.filter((item) => item.id !== id)); timers.current.delete(timer) }, 3000)
    timers.current.add(timer)
  }, [])
  return { notices, notify }
}

export function Notices({ items }) {
  return items.length > 0 && createPortal(<div aria-live="polite" aria-relevant="additions" className="pointer-events-none fixed inset-x-0 top-5 z-[100] flex flex-col items-center gap-2 px-4">{items.map((item) => <div key={item.id} className="flex max-w-lg items-center gap-2 rounded-lg border bg-background px-4 py-3 text-sm shadow-lg">{item.error ? <X className="size-4 shrink-0 text-destructive" /> : <Check className="size-4 shrink-0 text-emerald-600" />}<span>{message(item.text)}</span></div>)}</div>, document.body)
}
