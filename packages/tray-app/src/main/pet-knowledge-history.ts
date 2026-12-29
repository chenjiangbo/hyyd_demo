import Database from 'better-sqlite3'
import { randomUUID } from 'crypto'

export type KnowledgeMessage = { role: 'user' | 'assistant'; text: string; status: 'complete' | 'pending' | 'failed' }
export type KnowledgeSession = { id: string; title: string; agentSessionId: string | null; messages: KnowledgeMessage[]; updatedAt: number }

/** 对话仅保存在本机；员工与服务器共同构成命名空间。 */
export class PetKnowledgeHistory {
  private db: Database.Database
  constructor(path: string) {
    this.db = new Database(path)
    this.db.pragma('journal_mode = WAL')
    this.db.exec(`CREATE TABLE IF NOT EXISTS knowledge_sessions (
      id TEXT PRIMARY KEY, employee TEXT NOT NULL, server TEXT NOT NULL, title TEXT NOT NULL,
      agent_session_id TEXT, messages TEXT NOT NULL, updated_at INTEGER NOT NULL
    ); CREATE INDEX IF NOT EXISTS knowledge_sessions_owner ON knowledge_sessions(employee, server, updated_at);`)
  }
  list(employee: string, server: string): KnowledgeSession[] {
    if (!employee || !server) throw new Error('请先登录')
    const rows = this.db.prepare('SELECT id,title,agent_session_id,messages,updated_at FROM knowledge_sessions WHERE employee=? AND server=? ORDER BY updated_at DESC').all(employee, server) as Array<{id:string;title:string;agent_session_id:string|null;messages:string;updated_at:number}>
    return rows.map(row => {
      const messages: unknown = JSON.parse(row.messages)
      if (!Array.isArray(messages) || messages.some(m => !m || !['user','assistant'].includes(m.role) || typeof m.text !== 'string' || !['complete','pending','failed'].includes(m.status))) throw new Error('本地对话记录损坏')
      return { id: row.id, title: row.title, agentSessionId: row.agent_session_id, messages: messages as KnowledgeMessage[], updatedAt: row.updated_at }
    })
  }
  create(employee: string, server: string): KnowledgeSession {
    if (!employee || !server) throw new Error('请先登录')
    const session: KnowledgeSession = { id: randomUUID(), title: '新对话', agentSessionId: null, messages: [], updatedAt: Date.now() }
    this.db.prepare('INSERT INTO knowledge_sessions VALUES (?,?,?,?,?,?,?)').run(session.id, employee, server, session.title, null, '[]', session.updatedAt)
    return session
  }
  save(employee: string, server: string, session: KnowledgeSession): void {
    if (!employee || !server) throw new Error('请先登录')
    const result = this.db.prepare('UPDATE knowledge_sessions SET title=?,agent_session_id=?,messages=?,updated_at=? WHERE id=? AND employee=? AND server=?').run(session.title, session.agentSessionId, JSON.stringify(session.messages), Date.now(), session.id, employee, server)
    if (result.changes !== 1) throw new Error('对话不存在')
  }
  delete(employee: string, server: string, id: string): void {
    if (!employee || !server) throw new Error('请先登录')
    if (this.db.prepare('DELETE FROM knowledge_sessions WHERE id=? AND employee=? AND server=?').run(id, employee, server).changes !== 1) throw new Error('对话不存在')
  }
  close(): void { this.db.close() }
}
