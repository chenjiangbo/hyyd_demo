import { useEffect, useRef, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import './PetChat.css'

type Message = { role: 'user' | 'assistant'; text: string; error?: boolean }
export function PetChat({ onClose, ask, onBusyChange, maximized, onToggleMaximize }: { onClose: () => void; ask: (query: string) => Promise<string>; onBusyChange: (busy: boolean) => void; maximized: boolean; onToggleMaximize: () => void }): React.JSX.Element {
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [messages, setMessages] = useState<Message[]>([])
  const [typing, setTyping] = useState(false)
  const scroll = useRef<HTMLDivElement>(null)
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  useEffect(() => { scroll.current?.scrollTo({ top: scroll.current.scrollHeight, behavior: 'smooth' }) }, [messages, busy])
  async function send() {
    const query = input.trim()
    if (!query || busy) return
    setMessages(previous => [...previous, { role: 'user', text: query }]); setInput(''); setBusy(true); onBusyChange(true)
    try {
      const answer = await ask(query)
      if (!answer.trim()) throw new Error('未收到回答')
      setTyping(true)
      const characters = Array.from(answer)
      setMessages(previous => [...previous, { role: 'assistant', text: '' }])
      for (let index = 0; index < characters.length; index += 1) {
        await new Promise<void>(resolve => window.setTimeout(resolve, 18))
        if (!mounted.current) return
        const text = characters.slice(0, index + 1).join('')
        setMessages(previous => previous.map((message, position) => position === previous.length - 1 ? { ...message, text } : message))
      }
    } catch (error) { setMessages(previous => [...previous, { role: 'assistant', text: error instanceof Error ? error.message : '查询失败，请重试', error: true }]) }
    finally { if (mounted.current) { setBusy(false); setTyping(false); onBusyChange(false) } }
  }
  return <section className="shared-pet-chat" aria-label="精灵对话">
    <header><strong>知识库问答</strong><div className="shared-pet-chat-tools"><button type="button" disabled aria-label="新建对话" title="新建对话"><svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14" /></svg></button><button type="button" disabled aria-label="历史对话" title="历史对话"><svg viewBox="0 0 24 24"><path d="M4 5h16M4 12h16M4 19h16" /></svg></button><button type="button" aria-label={maximized ? "还原" : "最大化"} title={maximized ? "还原" : "最大化"} onClick={onToggleMaximize}>{maximized ? "❐" : "□"}</button><button type="button" aria-label="关闭对话" onClick={onClose}>×</button></div></header>
    <div className="shared-pet-messages" ref={scroll} aria-live="polite">
      {messages.length === 0 && <div className="shared-pet-welcome"><strong>你好，我在这里</strong><p>输入问题，开始对话吧</p></div>}
      {messages.map((message, index) => <div key={index} className={`shared-pet-message shared-pet-message--${message.role}${message.error ? ' shared-pet-message--error' : ''}`}><div className="shared-pet-message-content">{message.role === 'assistant' ? <ReactMarkdown remarkPlugins={[remarkGfm]}>{message.text}</ReactMarkdown> : message.text}</div></div>)}
      {busy && !typing && <div className="shared-pet-message shared-pet-message--assistant"><div className="shared-pet-message-content">正在思考…</div></div>}
    </div>
    <div className="shared-pet-composer"><textarea value={input} maxLength={4000} aria-label="输入问题" placeholder="输入你想问的问题…" onChange={event => setInput(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); void send() } }} /><div><span>Enter 发送 · Shift + Enter 换行</span><button type="button" disabled={!input.trim() || busy} onClick={() => void send()} aria-label="发送"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 18V6M7.5 10.5 12 6l4.5 4.5" /></svg></button></div></div>
  </section>
}
