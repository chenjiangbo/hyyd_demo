import 'dotenv/config'
import { createHash } from 'node:crypto'
import { readFile, writeFile, mkdir, open } from 'node:fs/promises'
import { basename, resolve, join } from 'node:path'
import { homedir } from 'node:os'
import { knowledgeConfig, knowledgeRequest, type Scope } from '../knowledge/bailianKnowledgeClient.js'

async function main() {
  const [scopeArg, fileArg, query, resumeArg] = process.argv.slice(2)
  if ((scopeArg !== 'docs' && scopeArg !== 'bd') || !fileArg || !query?.trim()) throw new Error('用法：pnpm --filter @huanyu/backend knowledge:import <docs|bd> <文件路径> <用于验证的查询>')
  const scope: Scope = scopeArg
  const config = knowledgeConfig(scope)
  const bytes = await readFile(resolve(fileArg))
  const hash = createHash('sha256').update(bytes).digest('hex')
  const md5 = createHash('md5').update(bytes).digest('base64')
  const stateDir = process.env.BAILIAN_KB_IMPORT_STATE_DIR?.trim() || join(homedir(), '.hyyd-knowledge-import')
  await mkdir(stateDir, { recursive: true, mode: 0o700 })
  const statePath = join(stateDir, `${createHash('sha256').update(`${config.baseUrl}:${config.indexId}:${hash}`).digest('hex')}.json`)
  let record: Record<string, string> = { scope, indexId: config.indexId, hash, file: basename(fileArg), stage: 'starting' }
  let resume = false
  try { const file = await open(statePath, 'wx', 0o600); await file.writeFile(JSON.stringify(record, null, 2)); await file.close() }
  catch (e: any) {
    if (e.code !== 'EEXIST') throw e
    if (resumeArg !== '--resume') throw new Error(`该内容已有导入记录，请先核对 ${statePath}，继续已提交的任务可使用 --resume`)
    record = JSON.parse(await readFile(statePath, 'utf8')) as Record<string, string>
    if (!['indexing', 'indexed'].includes(record.stage) || !record.fileId || !record.jobId) throw new Error(`此阶段不能自动续跑，请核对云端和记录 ${statePath}`)
    resume = true
  }
  async function save(stage: string, extra: Record<string, string> = {}) { record = { ...record, ...extra, stage }; await writeFile(statePath, JSON.stringify(record, null, 2), { mode: 0o600 }); console.log(`导入状态：${stage}`) }
  const category = process.env.BAILIAN_KB_CATEGORY?.trim() || 'default'
  if (!resume) {
    const lease = await knowledgeRequest(config, '/api/v1/connector/dash/applyFileUploadLease', { category, fileName: basename(fileArg), sizeBytes: String(bytes.length), contentMd5: md5 })
    const { leaseId, param } = lease.data ?? {}
    if (typeof leaseId !== 'string' || typeof param?.url !== 'string' || param.method !== 'PUT' || !param.headers || typeof param.headers !== 'object' || new URL(param.url).protocol !== 'https:') throw new Error('上传租约响应格式错误')
    await save('lease_received', { leaseId })
    const upload = await fetch(param.url, { method: 'PUT', headers: param.headers, body: bytes, signal: AbortSignal.timeout(120000) })
    if (!upload.ok) throw new Error(`上传文件失败（HTTP ${upload.status}）`)
    await save('uploaded')
    const registered = await knowledgeRequest(config, '/api/v1/connector/dash/addFile', { leaseId, category, parser: 'AUTO_SELECT' })
    const fileId = registered.data?.fileId
    if (typeof fileId !== 'string' || !fileId) throw new Error('文件注册响应缺少文件 ID')
    await save('registered', { fileId })
    const job = await knowledgeRequest(config, '/api/v1/indices/rag/index/job/create', { indexId: config.indexId, sourceType: 'DATA_CENTER_FILE', docIds: [fileId] })
    const jobId = job.data?.ingestionId
    if (typeof jobId !== 'string' || !jobId) throw new Error('导入任务响应缺少任务 ID')
    await save('indexing', { jobId })
  }
  const { fileId, jobId } = record
  const deadline = Date.now() + 30 * 60 * 1000
  while (Date.now() < deadline) {
    const data = record.stage === 'indexed' ? undefined : (await knowledgeRequest(config, `/api/v1/indices/rag/index_job/status?${new URLSearchParams({ index_id: config.indexId, job_id: jobId })}`)).data
    if (record.stage !== 'indexed' && (typeof data?.ingestion_status !== 'string' || !Array.isArray(data.rows))) throw new Error('导入任务状态响应格式错误')
    if (data) console.log(`任务状态：${data.ingestion_status}`)
    if (record.stage === 'indexed' || data.ingestion_status === 'COMPLETED') {
      if (record.stage !== 'indexed') {
        const row = data.rows.find((item: any) => item.doc_id === fileId)
        if (!row || row.status !== 'FINISH') throw new Error('任务完成但目标文档未成功索引')
        await save('indexed')
      }
      const apiBase = process.env.HYYD_KB_VERIFY_API_URL?.trim()
      const employeeCode = process.env.HYYD_KB_VERIFY_EMPLOYEE_CODE?.trim()
      if (!apiBase || !employeeCode) throw new Error('已索引；请配置 HYYD_KB_VERIFY_API_URL 和 HYYD_KB_VERIFY_EMPLOYEE_CODE 后使用 --resume 验证寰宇 API')
      const apiUrl = new URL('/api/v1/knowledge/search', apiBase)
      if (apiUrl.protocol !== 'https:' && !['localhost', '127.0.0.1', '::1'].includes(apiUrl.hostname)) throw new Error('验证 API 地址必须使用 HTTPS 或本机地址')
      const response = await fetch(apiUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Employee-Code': employeeCode }, body: JSON.stringify({ scope, query, topK: 5 }), signal: AbortSignal.timeout(30000) })
      if (!response.ok) throw new Error(`寰宇检索接口验证失败（HTTP ${response.status}）`)
      const result: any = await response.json()
      const group = result.data?.groups?.find((item: any) => item.scope === scope)
      if (!Array.isArray(group?.results)) throw new Error('寰宇检索接口响应格式错误')
      if (!group.results.some((node: any) => node.metadata?.doc_id === fileId)) throw new Error('寰宇检索接口未命中新导入文档 ID，请核对查询和百炼状态')
      await save('verified')
      console.log('文档已索引且检索命中')
      return
    }
    if (['FAILED', 'FAIL', 'CANCELED'].includes(data.ingestion_status)) throw new Error(`导入任务失败：${data.ingestion_status}`)
    await new Promise(resolve => setTimeout(resolve, 5000))
  }
  throw new Error('等待索引超时，请根据本地记录检查任务状态')
}
main().catch(error => { console.error(error instanceof Error ? error.message : '导入失败'); process.exitCode = 1 })
