import { useSyncExternalStore } from 'react'
import messages from './messages.json'

const key = 'scrum-canvas-language'
const listeners = new Set()
let language = 'zh'
try { language = localStorage.getItem(key) === 'en' ? 'en' : 'zh' } catch { /* storage may be disabled */ }
const dictionary = new Map(messages.flatMap((pair) => pair.map((text) => [text, pair])))
const templates = messages.flatMap((pair) => pair.filter((text) => /\{\w+\}/.test(text)).map((text) => {
  const names = [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1])
  const pattern = text.split(/\{\w+\}/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('(.+?)')
  return { pair, names, pattern: new RegExp(`^${pattern}$`) }
}))
export const getLanguage = () => language
export const getLocale = () => language === 'zh' ? 'zh-CN' : 'en-US'
export function setLanguage(value) {
  language = value === 'en' ? 'en' : 'zh'
  try { localStorage.setItem(key, language) } catch { /* session-only preference */ }
  if (typeof document !== 'undefined') document.documentElement.lang = getLocale()
  listeners.forEach((listener) => listener())
}
if (typeof document !== 'undefined') document.documentElement.lang = getLocale()
export function useLanguage() {
  return useSyncExternalStore((listener) => { listeners.add(listener); return () => listeners.delete(listener) }, getLanguage, () => 'zh')
}
export function t(text, values = {}) {
  let pair = dictionary.get(text)
  if (!pair) {
    for (const template of templates) {
      const match = String(text ?? '').match(template.pattern)
      if (match) { pair = template.pair; values = Object.fromEntries(template.names.map((name, i) => [name, t(match[i + 1])])); break }
    }
  }
  return (pair ? pair[language === 'zh' ? 0 : 1] : String(text ?? '')).replace(/\{(\w+)\}/g, (match, name) => values[name] ?? match)
}
export function message(text) {
  const translated = t(text)
  if (dictionary.has(text) || translated !== text) return translated
  if (/ECONNREFUSED|ETIMEDOUT|ENOTFOUND|ECONNRESET|connection terminated|timeout expired/i.test(text)) return t('无法连接数据库，请检查地址、端口和网络。')
  if (/password authentication failed|access denied for user/i.test(text)) return t('数据库拒绝登录，请检查连接用户名和密码。')
  if (/Failed to fetch|NetworkError|fetch failed/i.test(text)) return t('网络连接失败，请检查本地服务是否运行。')
  if (language === 'en' && /[\u4e00-\u9fff]/.test(text)) return t('操作失败，请重试并检查连接设置。')
  if (language === 'zh' && /[A-Za-z]{3}/.test(text) && !/[\u4e00-\u9fff]/.test(text)) return t('操作失败，请重试并检查连接设置。')
  return text
}
export const itemType = (type) => t(({ column: 'Column', project: 'Project', priority: 'Priority', task: 'task' })[type] || 'item')
