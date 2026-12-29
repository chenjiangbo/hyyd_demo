export interface ImportObjectRecord {
  batchId: string
  objectKey: string
  status: 'uploading' | 'submitted' | 'verified' | 'cleanup_pending' | 'cleaned'
  /** Present only after both dataset and knowledge-base results were verified. */
  verification?: { dataset: true; knowledgeBase: true }
}

export interface ImportObjectCleanupStore {
  load(batchId: string): Promise<ImportObjectRecord>
  /** Persist and commit before returning; must reject a changed record or concurrent owner. */
  transition(batchId: string, expected: ImportObjectRecord['status'], next: ImportObjectRecord['status']): Promise<void>
}

export interface ImportObjectDeleter {
  /** Repeated deletion of an already absent object must succeed. */
  deleteObject(key: string): Promise<void>
}

/** Only delete this batch's temporary object after both destination checks pass. */
export async function cleanupVerifiedImportObject(
  batchId: string,
  store: ImportObjectCleanupStore,
  oss: ImportObjectDeleter,
): Promise<void> {
  const record = await store.load(batchId)
  if (record.batchId !== batchId || !record.objectKey.startsWith('order-import/') || record.objectKey.endsWith('/')) {
    throw new Error('订单导入对象状态无效')
  }
  if (record.status === 'cleaned') return
  if ((record.status !== 'verified' && record.status !== 'cleanup_pending') ||
      record.verification?.dataset !== true || record.verification.knowledgeBase !== true) {
    throw new Error('订单导入尚未完成核对，不能删除 OSS 文件')
  }
  if (record.status === 'verified') await store.transition(batchId, 'verified', 'cleanup_pending')
  await oss.deleteObject(record.objectKey)
  await store.transition(batchId, 'cleanup_pending', 'cleaned')
}
