import assert from 'node:assert/strict'
import test from 'node:test'
import { aiaPatient, resolveAiaMedical, selectAiaProduct, type AiaMedicalLookup } from './aiaAbiMapping.js'

const lookup: AiaMedicalLookup = {
  hospitals: async name => {
    if (name === '甲医院') return [{ id: '0001', name, province: '北京市', city: '市辖区' }]
    if (name === '乙医院') return [{ id: '0002', name, province: '上海市', city: '市辖区' }]
    if (name === '同名医院') return [
      { id: '0003', name, province: '广东省', city: '广州市' }, { id: '0004', name, province: '四川省', city: '成都市' }
    ]
    return []
  },
  cities: async () => [{ name: '杭州市', province: '浙江省' }],
  extract: async () => { throw new Error('应当由规则判断') }
}

function detail(serviceName: string, hospital: string, note = '', extra = {}) {
  return {
    serviceName,
    applicationContent: JSON.stringify({ serviceRecordTPA: { serviceHospitalName: hospital } }),
    ptTaskServiceRecordDTO: { specialRemark: note },
    ...extra
  }
}

test('规则优先选择住院、大型检查、MDT 和专家门诊的 ABI 项目', async () => {
  for (const [service, hospital, note, expected] of [
    ['住院检查支持', '乙医院', '', '住院协调安排（上海广州成都）'],
    ['住院协调', '甲医院', '当前已住院', '住院协调安排（北京）'],
    ['大型检查协助', '', '请安排检查', '大型检查加急（核磁，CT）'],
    ['从容慧诊', '', 'MDT在上海举办', 'MDT上广成多学科'],
    ['多学科讨论', '', '首诊医院：甲医院；MDT专家来自乙医院', null],
    ['疑似排查（健康）', '乙医院', '', '指定专家门诊（其他）'],
    ['从容看问-门诊协助', '甲医院', '不限号源，医生不限', '非指定专家门诊（北京）'],
    ['专家门诊', '甲医院', '特此改约乙医院，专家不限', '非指定专家门诊（广州成都及其他）'],
    ['专家门诊', '', '请安排到杭州市', '指定专家门诊（其他）'],
    ['专家门诊', '同名医院', '请预约在广州市的同名医院', '指定专家门诊（广州成都）'],
    ['专家门诊', '同名医院', '', null]
  ] as const) {
    let calls = 0
    const result = await resolveAiaMedical({}, detail(service, hospital, note), {
      ...lookup, extract: async () => { calls++; return '{}' }
    })
    assert.equal(calls, 0, service + '/' + note)
    assert.equal(result.productName, expected, service + '/' + note)
  }
})

test('服务医院和特别说明均空时继续展示反馈医疗字段，项目留空且不调用模型', async () => {
  let calls = 0
  const data = detail('大型检查', ' ', '', {
    ptTaskTpaReturnDTO: { hospitalName: '甲医院', hospitalAddress: '门诊楼二层', hospitalDepartment: '检查科', doctorName: '张某' }
  })
  const result = await resolveAiaMedical({}, data, { ...lookup, extract: async () => { calls++; return '{}' } })
  assert.equal(calls, 0)
  assert.equal(result.productName, null)
  assert.deepEqual(result.medical, {
    hospital: { id: '0001', name: '甲医院' }, address: { id: null, name: '门诊楼二层' },
    department: { id: null, name: '检查科' }, doctor: { id: null, name: '张某' }
  })
})

test('模型从脱敏备注一次摘录本次预约，地区仍由 ABI 字典确认', async () => {
  const data = detail('疑似排查', '', '首诊医院：甲医院。本次客户何某某希望优先考虑沪上乙院由李小华主任接诊，电话：13800000000。预约科室：心内科。', {
    patientInfoDTO: { customerName: '何某某', customerMobile: '13800000000' }
  })
  let calls = 0
  const result = await resolveAiaMedical({}, data, {
    ...lookup,
    hospitals: async name => name === '沪上乙院' ? lookup.hospitals('乙医院') : lookup.hospitals(name),
    async extract(note, service, fields) {
      calls++
      assert.equal(service, 'outpatient')
      assert.deepEqual(fields, ['hospital', 'city', 'designation', 'doctor'])
      assert.doesNotMatch(note, /何某某|13800000000|首诊医院/)
      const evidence = '希望优先考虑沪上乙院由李小华主任接诊'
      return JSON.stringify({
        hospital: { value: '沪上乙院', evidence },
        city: { value: '北京', evidence: '虚构证据' },
        doctor: { value: '李小华', evidence },
        designation: { value: 'specified', evidence }
      })
    }
  })
  assert.equal(calls, 1)
  assert.equal(result.productName, '指定专家门诊（其他）')
  assert.equal(result.medical.department.name, '心内科')
  assert.equal(result.medical.doctor.name, '李小华')
})

test('医疗资料不从掩码取值，项目必须唯一匹配', () => {
  const customer = aiaPatient({
    patientInfoDTO: { customerName: '王某', customerAge: 43, customerGender: 'F', customerCerti: '01', customerMobile: '130****1234' }
  })
  assert.equal(customer.JZR_XM, '王某')
  assert.equal(customer.JZR_NL, 43)
  assert.equal(customer.JZR_XB, '女')
  assert.equal(customer.JZR_ZJLX, '身份证')
  assert.equal(customer.JZR_LXDH, null)
  const product = { id: 'e1', name: ' 大型检查加急(核磁，CT) ', price: '100', internalLevelOne: '', internalLevelTwo: '' }
  assert.equal(selectAiaProduct('大型检查加急（核磁，CT）', [product]), product)
  assert.equal(selectAiaProduct('大型检查加急（核磁，CT）', [product, { ...product, id: 'e2' }]), null)
})
