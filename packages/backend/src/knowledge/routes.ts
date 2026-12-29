import { PassThrough } from 'node:stream'
import { once } from 'node:events'
import { streamRagflowAgent } from './ragflowStream.js'
import type { FastifyInstance } from 'fastify'
import { ZodError } from 'zod'
import { ask, search } from './service.js'
import { askRagflowAgent } from './ragflowAgent.js'
export function registerKnowledgeRoutes(app: FastifyInstance, prefix: string) {
  app.post(`${prefix}/agent/stream`, async (request, reply) => {
    const stream = new PassThrough()
    const abort = new AbortController()
    stream.on('close', () => abort.abort())
    reply.header('Content-Type', 'application/x-ndjson; charset=utf-8')
    reply.header('Cache-Control', 'no-cache, no-transform')
    void (async () => {
      try {
        for await (const event of streamRagflowAgent(request.body, abort.signal)) {
          if (stream.destroyed) return
          if (!stream.write(`${JSON.stringify(event)}\n`)) await once(stream, 'drain')
        }
      } catch (error) {
        request.log.error({ err: error }, '知识库问答失败')
        if (!stream.destroyed) stream.write(`${JSON.stringify({ type: 'error', value: error instanceof ZodError ? '请输入问题' : '知识库回答失败，请重试' })}\n`)
      } finally { stream.end() }
    })()
    return reply.send(stream)
  })
  app.post(`${prefix}/agent/complete`, async (request, reply) => {
    try {
      let answer = '', sessionId = ''
      for await (const event of streamRagflowAgent(request.body)) {
        if (event.type === 'session') sessionId = event.value
        else if (event.type === 'text') answer += event.value
      }
      const requested = request.body as { sessionId?: unknown }
      if (!sessionId && typeof requested?.sessionId === 'string') sessionId = requested.sessionId
      if (!answer.trim() || !sessionId) throw new Error('知识库回答未完成')
      return { data: { answer, sessionId } }
    } catch (error) {
      if (error instanceof ZodError) return reply.status(400).send({ error: '请输入问题' })
      request.log.error({ err: error }, '知识库问答失败')
      return reply.status(502).send({ error: '知识库回答失败，请重试' })
    }
  })
  app.post(`${prefix}/agent`, async (request, reply) => {
    try { return { data: await askRagflowAgent(request.body) } }
    catch (error) {
      if (error instanceof ZodError) return reply.status(400).send({ error: '请输入问题' })
      request.log.error({ err: error }, '知识库问答失败')
      return reply.status(502).send({ error: error instanceof Error && error.message.startsWith('知识库') ? error.message : '知识库服务暂时不可用，请稍后重试' })
    }
  })
  for (const [action, fn] of [['search', search], ['ask', ask]] as const) {
    app.post(`${prefix}/${action}`, async (request, reply) => {
      try { return { data: await fn(request.body) } }
      catch (error) {
        if (error instanceof ZodError) return reply.status(400).send({ error: '请输入问题并选择有效的知识范围' })
        request.log.error('知识库请求失败')
        return reply.status(502).send({ error: error instanceof Error && error.message.startsWith('百炼知识库') || error instanceof Error && error.message.startsWith('知识库未配置') ? error.message : '知识库服务暂时不可用，请稍后重试' })
      }
    })
  }
}
