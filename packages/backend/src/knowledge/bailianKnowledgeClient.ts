export type Scope = 'docs' | 'bd'
export type Node = { text: string; metadata?: Record<string, unknown>; score?: number; [key: string]: unknown }

function required(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`知识库未配置 ${name}`)
  return value
}
export function knowledgeConfig(scope: Scope) {
  const workspace = required('BAILIAN_KB_WORKSPACE_ID')
  const url = required('BAILIAN_KB_BASE_URL').replace(/\/+$/, '')
  const parsed = new URL(url)
  if (parsed.protocol !== 'https:' || parsed.hostname !== `${workspace}.cn-beijing.maas.aliyuncs.com` || parsed.pathname !== '/') throw new Error('知识库地址与北京地域业务空间不匹配')
  return { baseUrl: url, apiKey: required('BAILIAN_KB_API_KEY'), indexId: required(scope === 'docs' ? 'BAILIAN_KB_DOCS_INDEX_ID' : 'BAILIAN_KB_BD_INDEX_ID') }
}
export async function knowledgeRequest(config: ReturnType<typeof knowledgeConfig>, path: string, body?: unknown): Promise<any> {
  let response: Response
  try {
    response = await fetch(`${config.baseUrl}${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { Authorization: `Bearer ${config.apiKey}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30000) })
  } catch { throw new Error('百炼知识库连接失败或请求超时') }
  let json: any
  try { json = await response.json() } catch { throw new Error(`百炼知识库响应格式错误（HTTP ${response.status}）`) }
  if (!response.ok || json.success === false || (json.code && String(json.code).toLowerCase() !== 'success') || (typeof json.status === 'number' && json.status >= 400) || json.status === 'FAILED') {
    const code = typeof json.code === 'string' && /^[\w.-]+$/.test(json.code) ? json.code : '未知错误'
    const requestId = typeof (json.request_id ?? json.requestId) === 'string' && /^[\w-]+$/.test(json.request_id ?? json.requestId) ? (json.request_id ?? json.requestId) : '无'
    throw new Error(`百炼知识库请求失败（HTTP ${response.status}，错误码 ${code}，请求 ID ${requestId}）`)
  }
  return json
}
export async function retrieve(scope: Scope, query: string, topK: number): Promise<Node[]> {
  const config = knowledgeConfig(scope)
  const json = await knowledgeRequest(config, '/api/v1/indices/rag/index/retrieve', { index_id: config.indexId, query, top_k: topK })
  if (!Array.isArray(json.data?.nodes) || json.data.nodes.some((node: any) => !node || typeof node.text !== 'string')) throw new Error('百炼知识库检索响应缺少有效切片')
  return json.data.nodes
}
