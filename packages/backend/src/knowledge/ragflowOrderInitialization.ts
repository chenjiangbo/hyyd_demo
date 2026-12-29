/** One durable manifest per fixed cutoff. Its source order IDs and content fingerprints
 * must come from an independently counted consistent source snapshot. */
export type InitialOrder = { orderId: string; fingerprint: string; content: string; metadata: Record<string, unknown> }
export type InitialState = 'pending' | 'uploading' | 'uploaded' | 'parsing' | 'verified'
export type InitialEntry = { order: InitialOrder; state: InitialState; documentId: string | null }
export interface InitializationStore {
  acquire(): Promise<boolean>
  release(): Promise<void>
  /** A persisted operation intent must survive a process crash before this resolves. */
  save(orderId: string, state: InitialState, documentId: string | null): Promise<void>
  entries(): Promise<readonly InitialEntry[]>
  markComplete(): Promise<void>
}
export interface InitializationTarget {
  /** Read every exact-name match; caller refuses duplicates. */
  findByOrderId(orderId: string): Promise<readonly { id: string }[]>
  upload(order: InitialOrder): Promise<string>
  /** Must verify uploaded source against fingerprint, not only the file name. */
  verifySource(documentId: string, order: InitialOrder): Promise<void>
  setMetadata(documentId: string, order: InitialOrder): Promise<void>
  /** Must check existing parse status and never re-submit an active parse. */
  ensureParsed(documentId: string): Promise<void>
  verifyIndexed(documentId: string, order: InitialOrder): Promise<void>
}

/** Serial worker; progress is recorded before remote writes and reconciled on restart. */
export async function initializeRagflowOrders(store: InitializationStore, target: InitializationTarget): Promise<number> {
  if (!await store.acquire()) throw new Error('订单初始化任务已在运行')
  try {
    const entries = await store.entries()
    const ids = new Set<string>()
    for (const entry of entries) {
      const { order } = entry
      if (!order.orderId || !order.fingerprint || !order.content || ids.has(order.orderId)) throw new Error('初始化清单包含无效或重复订单')
      ids.add(order.orderId)
    }
    for (const entry of entries) {
      const { order } = entry
      if (entry.state === 'verified') continue
      const matches = await target.findByOrderId(order.orderId)
      if (matches.length > 1) throw new Error(`目标知识库订单重复：${order.orderId}`)
      let id = entry.documentId
      if (id && (!matches[0] || matches[0].id !== id)) throw new Error(`目标文档与初始化进度不一致：${order.orderId}`)
      if (!id && matches[0]) {
        id = matches[0].id
        await target.verifySource(id, order)
      }
      if (!id) {
        await store.save(order.orderId, 'uploading', null)
        id = await target.upload(order)
        if (!id) throw new Error(`上传未返回文档 ID：${order.orderId}`)
      }
      await target.verifySource(id, order)
      await store.save(order.orderId, 'uploaded', id)
      await target.setMetadata(id, order)
      await store.save(order.orderId, 'parsing', id)
      await target.ensureParsed(id)
      await target.verifyIndexed(id, order)
      await store.save(order.orderId, 'verified', id)
    }
    await store.markComplete()
    return entries.length
  } finally { await store.release() }
}
