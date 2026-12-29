import assert from 'node:assert/strict'
import { test } from 'node:test'
import { normalizeOrderText, transformOrder } from './orderSyncTransform.js'

test('所有字符串字段清理控制字符，保留业务标识和未知编码', () => {
  const result = transformOrder(
    { id: '00123', disease: '髋\u000b痛', note: '甲\u0000乙', hospital: '999' },
    [
      { source: 'id', target: 'order_no', type: 'string' },
      { source: 'disease', target: 'disease', type: 'string' },
      { source: 'note', target: 'note', type: 'string' },
      { source: 'hospital', target: 'hospital_name', type: 'string', mapping: { '1': '北京医院' } },
    ],
  )
  assert.deepEqual({ ...result.row }, { order_no: '00123', disease: '髋 痛', note: '甲 乙', hospital_name: '999' })
  assert.deepEqual(result.issues, [{ field: 'hospital', reason: 'unmapped' }])
  assert.equal(normalizeOrderText('一\n二\t三'), '一\n二\t三')
})

test('缺字段、重复配置或不安全的数值明确报错', () => {
  assert.throws(() => transformOrder({}, [{ source: 'missing', target: 'name', type: 'string' }]), /源字段缺失/)
  assert.throws(() => transformOrder({ a: 1, b: 2 }, [{ source: 'a', target: 'x', type: 'string' }, { source: 'b', target: 'x', type: 'string' }]), /配置无效或重复/)
  assert.throws(() => transformOrder({ age: '123456789012345678' }, [{ source: 'age', target: 'age', type: 'number' }]), /安全精度/)
})
