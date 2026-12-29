import { z } from 'zod'

const inputSchema = z.object({ query: z.string().trim().min(1).max(4000), sessionId: z.string().min(1).max(200).optional() })
export type KnowledgeStreamEvent = { type: 'session' | 'text' | 'done'; value: string }

/** RAGFlow v1 Agent SSE；只有收到完整结束标记且得到答案才视为成功。 */
export async function* streamRagflowAgent(input: unknown, signal?: AbortSignal): AsyncGenerator<KnowledgeStreamEvent> {
  const { query, sessionId } = inputSchema.parse(input)
  const base = process.env.RAGFLOW_BASE_URL?.trim()
  const agentId = process.env.RAGFLOW_AGENT_ID?.trim()
  const key = process.env.RAGFLOW_API_KEY?.trim()
  if (!base || !agentId || !key) throw new Error('知识库服务未配置')
  const url = new URL(base)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('知识库地址配置无效')
  const response = await fetch(`${base.replace(/\/+$/, '')}/api/v1/agents/chat/completions`, {
    method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ agent_id: agentId, question: query, stream: true, ...(sessionId && { session_id: sessionId }) }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(240_000)]) : AbortSignal.timeout(240_000)
  })
  if (!response.ok || !response.body) throw new Error(`知识库请求失败（HTTP ${response.status}）`)
  const reader = response.body.getReader(), decoder = new TextDecoder()
  let buffer = '', complete = false, thinking = false, answer = '', seenSession = sessionId ?? ''
  const parse = (block: string): KnowledgeStreamEvent[] => {
    const raw = block.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
    if (!raw) return []
    if (raw === '[DONE]') { complete = true; return [] }
    const event = JSON.parse(raw) as { code?: number; event?: string; session_id?: string; data?: { content?: unknown; error?: unknown; start_to_think?: unknown; end_to_think?: unknown } }
    if (event.code && event.code !== 0 || (event.event === 'node_finished' || event.event === 'workflow_finished') && event.data?.error) throw new Error('知识库执行失败')
    const events: KnowledgeStreamEvent[] = []
    if (event.session_id) {
      if (seenSession && seenSession !== event.session_id) throw new Error('知识库会话不匹配')
      if (!seenSession) { seenSession = event.session_id; events.push({ type: 'session', value: seenSession }) }
    }
    if (event.event === 'message') {
      if (typeof event.data?.content !== 'string') throw new Error('知识库回答格式错误')
      if (event.data.start_to_think === true) { if (thinking) throw new Error('知识库思考状态异常'); thinking = true }
      if (event.data.end_to_think === true) { if (!thinking) throw new Error('知识库思考状态异常'); thinking = false }
      if (!thinking && event.data.content) { answer += event.data.content; events.push({ type: 'text', value: event.data.content }) }
    }
    return events
  }
  try {
    for (;;) {
      const { value, done } = await reader.read()
      buffer += decoder.decode(value, { stream: !done })
      const blocks = buffer.split(/\r?\n\r?\n/); buffer = blocks.pop() ?? ''
      for (const block of blocks) for (const event of parse(block)) yield event
      if (done) break
    }
    if (buffer.trim()) for (const event of parse(buffer)) yield event
    if (!complete || thinking || !answer.trim() || !seenSession) throw new Error('知识库回答未完成')
    yield { type: 'done', value: '' }
  } finally { reader.releaseLock() }
}
