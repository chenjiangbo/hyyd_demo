import { useEffect, useRef, useState } from 'react'
import { PetAvatar } from '../../../tray-app/src/pet/PetAvatar'
import { PetChat } from '../../../tray-app/src/pet/PetChat'
import './KnowledgePet.css'

export default function KnowledgePage(): React.JSX.Element {
  const [menu, setMenu] = useState(false)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [maximized, setMaximized] = useState(false)
  const menuTimer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(menuTimer.current), [])
  async function ask(query: string): Promise<string> {
    const response = await fetch('/api/v1/admin/knowledge/agent', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query }) })
    const data = await response.json()
    if (response.status === 401) window.dispatchEvent(new CustomEvent('admin-unauthorized'))
    if (!response.ok) throw new Error(data.error || '查询失败')
    return data.data.answer
  }
  function showMenu() { window.clearTimeout(menuTimer.current); setMenu(true) }
  function hideMenu() { menuTimer.current = window.setTimeout(() => setMenu(false), 350) }
  return <div className="knowledge-pet-page">
    <h1>浮动精灵</h1>
    <div className="knowledge-pet-stage">
      {<div className="knowledge-pet-area">
        {open && <div className={`knowledge-pet-chat-position${maximized ? " knowledge-pet-chat-position--maximized" : ""}`}><PetChat onClose={() => { setOpen(false); setMaximized(false) }} ask={ask} onBusyChange={setBusy} maximized={maximized} onToggleMaximize={() => setMaximized(value => !value)} /></div>}
        <div className="knowledge-pet-character" onMouseEnter={showMenu} onMouseLeave={hideMenu}><PetAvatar state={busy ? 'working' : 'idle'} /></div>
        {menu && <nav className="knowledge-pet-menu" aria-label="精灵菜单" onMouseEnter={showMenu} onMouseLeave={hideMenu}><button type="button" aria-label="对话" title="对话" onClick={() => { setOpen(true); setMenu(false) }}>✎</button><button type="button" aria-label="暂未开放" title="暂未开放" disabled>···</button></nav>}
      </div>}
    </div>
  </div>
}
