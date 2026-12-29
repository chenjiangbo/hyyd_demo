import { z } from 'zod'

const schema = z.object({ query: z.string().trim().min(1).max(4000) })
function required(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`知识库未配置 ${name}`)
  return value
}

export async function askRagflowAgent(input: unknown): Promise<{ answer: string; references: unknown[] }> {
  const { query } = schema.parse(input)
  const base = required('RAGFLOW_BASE_URL').replace(/\/+$/, '')
  const url = new URL(base)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('知识库地址配置无效')
  const agentId = required('RAGFLOW_AGENT_ID')
  const apiKey = required('RAGFLOW_API_KEY')
  const response = await fetch(`${base}/api/v1/agents/chat/completions`, {
    method: 'POST', headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ agent_id: agentId, question: query, stream: true, return_trace: true }),
    signal: AbortSignal.timeout(240_000),
  })
  if (!response.ok || !response.body) throw new Error(`知识库请求失败（HTTP ${response.status}）`)
  const reader = response.body.getReader(), decoder = new TextDecoder()
  let buffer = '', answer = '', finished = false
  let references: unknown[] = []
  const consume = (block: string) => {
    const data = block.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
    if (!data || data === '[DONE]') return
    const event = JSON.parse(data) as { event?: string; data?: any; code?: number; message?: string }
    if (event.code && event.code !== 0) throw new Error('知识库执行失败')
    if (event.event === 'node_finished' && event.data?.error) throw new Error('知识库执行失败')
    if (event.event === 'message_end' && Array.isArray(event.data?.reference?.chunks)) references = event.data.reference.chunks
    if (event.event === 'workflow_finished') {
      if (typeof event.data?.outputs !== 'string' || !event.data.outputs.trim()) throw new Error('知识库未返回回答')
      answer = event.data.outputs; finished = true
    }
  }
  for (;;) {
    const { value, done } = await reader.read()
    buffer += decoder.decode(value, { stream: !done })
    const blocks = buffer.split(/\r?\n\r?\n/); buffer = blocks.pop() || ''
    for (const block of blocks) consume(block)
    if (done) break
  }
  if (buffer.trim()) consume(buffer)
  if (!finished) throw new Error('知识库回答未完成')
  return { answer, references }
}
