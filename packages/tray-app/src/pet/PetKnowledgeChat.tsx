import { useEffect, useRef, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { KnowledgeSession } from '../main/pet-knowledge-history'
import './PetChat.css'

export function PetKnowledgeChat({ onClose, onBusyChange, active, maximized, onToggleMaximize }: { onClose: () => void; onBusyChange: (busy: boolean) => void; active: boolean; maximized: boolean; onToggleMaximize: () => void }): React.JSX.Element {
  const [input, setInput] = useState('')
  const [deleteId, setDeleteId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [sessions, setSessions] = useState<KnowledgeSession[]>([])
  const [selected, setSelected] = useState<string | null>(null)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [typing, setTyping] = useState<{ id: string; index: number; text: string; count: number } | null>(null)
  const awaiting = useRef<string | null>(null)
  const history = useRef<HTMLDivElement>(null)
  const historyButton = useRef<HTMLButtonElement>(null)
  const scroll = useRef<HTMLDivElement>(null)
  const session = sessions.find(item => item.id === selected)
  const reload = async (): Promise<void> => { const next = await window.api.petKnowledgeList(); setSessions(next) }
  useEffect(() => {
    const unsubscribe = window.api.onPetKnowledgeUpdate(next => {
      const index = next.messages.length - 1
      const message = next.messages[index]
      if (awaiting.current === next.id && message?.role === 'assistant' && message.status === 'complete') {
        awaiting.current = null
        setTyping({ id: next.id, index, text: message.text, count: 0 })
      }
      setSessions(previous => [next, ...previous.filter(item => item.id !== next.id)])
    })
    const reset = window.api.onPetKnowledgeReset(() => { awaiting.current = null; setTyping(null); setSessions([]); setSelected(null); setInput(''); setError(''); setHistoryOpen(false) })
    return () => { unsubscribe(); reset() }
  }, [])
  useEffect(() => { if (active) void reload().catch(e => setError(e instanceof Error ? e.message : '无法读取对话')) }, [active])
  useEffect(() => { scroll.current?.scrollTo({ top: scroll.current.scrollHeight, behavior: 'smooth' }) }, [sessions, selected, busy, typing])
  useEffect(() => {
    if (!typing) return
    const length = Array.from(typing.text).length
    if (typing.count >= length) { setTyping(null); return }
    const timer = window.setTimeout(() => setTyping(current => current ? { ...current, count: Math.min(length, current.count + 1) } : null), 20)
    return () => window.clearTimeout(timer)
  }, [typing])
  useEffect(() => { onBusyChange(busy || !!typing) }, [busy, typing, onBusyChange])
  useEffect(() => {
    if (!historyOpen) return
    const close = (event: MouseEvent): void => { if (!history.current?.contains(event.target as Node) && !historyButton.current?.contains(event.target as Node)) setHistoryOpen(false) }
    const escape = (event: KeyboardEvent): void => { if (event.key === 'Escape') setHistoryOpen(false) }
    document.addEventListener('mousedown', close); document.addEventListener('keydown', escape)
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', escape) }
  }, [historyOpen])
  async function send(): Promise<void> {
    const query = input.trim()
    if (!query || busy || typing) return
    setBusy(true); setError('')
    try {
      let id = selected
      if (!id) { const created = await window.api.petKnowledgeCreate(); id = created.id; setSelected(id); setSessions(previous => [created, ...previous]) }
      awaiting.current = id
      setInput('')
      await window.api.petKnowledgeComplete(id, query)
    } catch (e) { awaiting.current = null; setError(e instanceof Error ? e.message : '查询失败，请重试') }
    finally { setBusy(false) }
  }
  async function remove(id: string): Promise<void> {
    try { await window.api.petKnowledgeDelete(id); if (selected === id) setSelected(null); setHistoryOpen(false); await reload() }
    catch (e) { setError(e instanceof Error ? e.message : '删除失败') }
  }
  return <section className="shared-pet-chat" aria-label="知识库问答">
    <header><strong>知识库问答</strong><div className="shared-pet-chat-tools">
      <button type="button" disabled={busy || !!typing} aria-label="新建对话" title="新建对话" onClick={() => { setSelected(null); setInput(''); setHistoryOpen(false); setError('') }}><svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14" /></svg></button>
      <button ref={historyButton} type="button" disabled={busy || !!typing} aria-label="历史对话" title="历史对话" aria-expanded={historyOpen} onClick={() => setHistoryOpen(value => !value)}><svg viewBox="0 0 24 24"><path d="M4 5h16M4 12h16M4 19h16" /></svg></button>
      <button type="button" aria-label={maximized ? "还原" : "最大化"} title={maximized ? "还原" : "最大化"} onClick={onToggleMaximize}>{maximized ? "❐" : "□"}</button>
      <button type="button" aria-label="关闭对话" onClick={onClose}>×</button>
    </div></header>
    {historyOpen && <div className="shared-pet-history" ref={history}><div className="shared-pet-history-header"><strong>历史对话</strong><button type="button" aria-label="关闭历史对话" onClick={() => setHistoryOpen(false)}>×</button></div>{sessions.length === 0 && <p>暂无历史对话</p>}{sessions.map(item => <div className="shared-pet-history-row" key={item.id}><button type="button" onClick={() => { setSelected(item.id); setHistoryOpen(false); setError('') }}>{item.title}</button><button type="button" aria-label={`删除${item.title}`} onClick={() => setDeleteId(item.id)}>删除</button></div>)}</div>}
    {deleteId && <div className="shared-pet-confirm-backdrop"><div className="shared-pet-confirm" role="dialog" aria-modal="true" aria-label="删除对话"><p>确定删除这条对话吗？</p><div><button type="button" onClick={() => setDeleteId(null)}>取消</button><button type="button" onClick={() => { const id = deleteId; setDeleteId(null); void remove(id) }}>删除</button></div></div></div>}
    <div className="shared-pet-messages" ref={scroll} aria-live="polite">
      {!session?.messages.length && <div className="shared-pet-welcome"><strong>你好，我在这里</strong><p>输入问题，开始对话吧</p></div>}
      {session?.messages.map((message, index) => <div key={index} className={`shared-pet-message shared-pet-message--${message.role}${message.status === 'failed' ? ' shared-pet-message--error' : ''}`}><div className="shared-pet-message-content">{message.role === 'assistant' ? <><ReactMarkdown remarkPlugins={[remarkGfm]}>{typing?.id === session.id && typing.index === index ? Array.from(typing.text).slice(0, typing.count).join('') : message.text}</ReactMarkdown>{message.status === 'pending' && !message.text && '正在思考…'}{message.status === 'failed' && <p>回答未完成，请重新提问。</p>}</> : message.text}</div></div>)}
    </div>
    {error && <p className="shared-pet-error" role="alert">{error}</p>}
    <div className="shared-pet-composer"><textarea value={input} maxLength={4000} aria-label="输入问题" placeholder="输入你想问的问题…" onChange={event => setInput(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); void send() } }} /><div><span>Enter 发送 · Shift + Enter 换行</span><button type="button" disabled={!input.trim() || busy || !!typing} onClick={() => void send()} aria-label="发送"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 18V6M7.5 10.5 12 6l4.5 4.5" /></svg></button></div></div>
  </section>
}
