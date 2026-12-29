/** RAGFlow 订单同步核心；具体存储、转换和目标写入由生产适配器实现。 */
export interface SyncOrder { id: string; fingerprint: string; content: string }
export interface SyncSnapshot { cutoff: string; sourceCount: number; orders: readonly SyncOrder[] }
export interface SyncDependencies {
  acquire(): Promise<boolean>
  release(): Promise<void>
  verifiedCutoff(): Promise<string | null>
  readSnapshot(cutoff: string): Promise<SyncSnapshot>
  /** 必须精确按订单号查找；重复文档必须报错。 */
  findDocument(orderId: string): Promise<{ id: string; fingerprint: string } | null>
  /** 创建或替换必须可恢复；返回成功前须完成正文、元数据和索引核验。 */
  upsertAndVerify(order: SyncOrder, current: { id: string; fingerprint: string } | null): Promise<void>
  /** 水位持久化仅能在所有订单验证成功后执行。 */
  commitCutoff(expected: string, next: string): Promise<void>
}

export async function synchronizeRagflowOrders(deps: SyncDependencies): Promise<{ read: number; changed: number; cutoff: string }> {
  if (!await deps.acquire()) throw new Error('订单同步已有任务运行')
  try {
    const previous = await deps.verifiedCutoff()
    if (!previous) throw new Error('首次初始化尚未完成，无法启动增量同步')
    const snapshot = await deps.readSnapshot(previous)
    if (!Number.isSafeInteger(snapshot.sourceCount) || snapshot.sourceCount !== snapshot.orders.length || snapshot.cutoff < previous) throw new Error('增量快照数量或水位异常')
    const seen = new Set<string>()
    for (const order of snapshot.orders) {
      if (!order.id || !order.fingerprint || seen.has(order.id)) throw new Error('增量订单号或内容指纹无效')
      seen.add(order.id)
    }
    let changed = 0
    for (const order of snapshot.orders) {
      const current = await deps.findDocument(order.id)
      if (current?.fingerprint === order.fingerprint) continue
      await deps.upsertAndVerify(order, current)
      changed++
    }
    await deps.commitCutoff(previous, snapshot.cutoff)
    return { read: snapshot.sourceCount, changed, cutoff: snapshot.cutoff }
  } finally {
    await deps.release()
  }
}

/** 判断北京时间日期对应的 02:00 是否已到；持久化的执行状态负责跨重启去重。 */
export function dueShanghaiDay(now: Date): string | null {
  if (!Number.isFinite(now.getTime())) throw new Error('调度时间无效')
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(now)
  const part = (type: string) => parts.find(x => x.type === type)?.value
  const year = part('year'), month = part('month'), day = part('day'), hour = part('hour')
  if (!year || !month || !day || hour === undefined) throw new Error('无法获取北京时间')
  return Number(hour) >= 2 ? `${year}-${month}-${day}` : null
}
