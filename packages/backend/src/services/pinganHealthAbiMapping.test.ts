import test from 'node:test'
import assert from 'node:assert/strict'
import { healthCancelled, healthChannel, healthPatient, selectHealthProduct } from './pinganHealthAbiMapping.js'

function product(id: string, name: string, price: string) {
  return { id, name, price, internalLevelOne: '', internalLevelTwo: '' }
}
function section(mainKey: string, fields: Record<string, string>) {
  return { mainKey, elements: Object.entries(fields).map(([key, value]) => ({ key, value })) }
}

test('Guangzhou written consultation uses the 550 fee exception before matching rank', () => {
  const source = {
    listJson: { serviceItemName: '二诊服务', serviceParentTypeDesc: '咨询', hospitalCityDesc: '广州市' },
    detailJson: { infos: [section('CPXX', { serviceItemInstanceName: '国内书面二诊（18种重疾）' }),
      section('QYXX', { serviceTimeliness: 'T+5' })] },
    feedback: { reports: { serviceStatus: '1', doctorTitle: '主任医师', cost: '550.00' } }
  }
  const products = [
    product('A', '广州市书面二诊服务（指定医院指定科室，副主任）T+3', '550.00'),
    product('B', '广州市书面二诊服务（指定医院指定科室，主任）T+3', '1000.00')
  ]
  assert.equal(healthChannel(source), 'pingan_health_consult')
  assert.equal(selectHealthProduct(source, products)?.id, 'A')
  const cancelled = { ...source, feedback: { reports: { serviceStatus: '2' } } }
  assert.equal(healthCancelled(cancelled), true)
  assert.equal(selectHealthProduct(cancelled, products), null)
})

test('uses the consultation channel and product rules for the second-opinion category', () => {
  const source = {
    stage: 'working',
    listJson: { serviceItemName: '国内第二诊疗（恶性肿瘤）', serviceParentTypeDesc: '二诊', hospitalCityDesc: '上海市' },
    detailJson: { infos: [section('FWXQ', { serviceItemInstanceName: '国内视频二诊（恶性肿瘤）' })] },
    feedback: undefined
  }
  const matching = product('VIDEO', '上海市视频二诊服务（指定医院指定科室）T+3', '1000.00')
  const other = product('WRITTEN', '上海市书面二诊服务（指定医院指定科室）T+3', '550.00')
  assert.equal(healthChannel(source), 'pingan_health_consult')
  assert.equal(selectHealthProduct(source, [other, matching])?.id, matching.id)
  assert.equal(selectHealthProduct(source, [other]), null)
})

test('outpatient feedback beats fee and cancelled orders use the requested difficult department', () => {
  const source = {
    listJson: { serviceItemName: '门诊协助', serviceParentTypeDesc: '号床' },
    detailJson: { infos: [
      section('QYXX', { serviceTimeliness: 'T+4', hospitalName: '中国医学科学院北京协和医院', isPointCare: '否' }),
      section('XQXX', { departmentName: '乳腺外科' })
    ] },
    feedback: { reports: { serviceTimeliness: 'T+7', isPointCare: '1', cost: '360', appointmentHospitalName: '其他医院' } }
  }
  const products = [
    product('A', '门诊预约协助（T+4，非指定医生）', '360.00'),
    product('B', '门诊预约协助（T+7，指定医生）', '600.00'),
    product('C', '困难医院-门诊预约协助（T+4，非指定医生）', '500.00')
  ]
  assert.equal(selectHealthProduct(source, products)?.id, 'B')
  assert.equal(selectHealthProduct({ ...source, feedback: { reports: { serviceStatus: '2' } } }, products)?.id, 'C')
})

test('explicit alternate patient leaves absent fields empty', () => {
  const patient = healthPatient({ infos: [
    section('GHXX', { name: '投保人', phone: '13900000000', clientSex: '女', clientAge: '52' }),
    section('XQXX', { entrustment: '团单权益，实际就诊人①就诊人姓名：测试患者②就诊人证件号：11010120000101001X' })
  ] })
  assert.equal(patient.JZR_XM, '测试患者')
  assert.equal(patient.JZR_ZJHM, '11010120000101001X')
  assert.equal(patient.JZR_LXDH, null)
  assert.equal(patient.JZR_XB, null)
  assert.equal(patient.JZR_NL, null)
})

test('matches a bed order before feedback using the requested hospital and department', () => {
  const source = {
    stage: 'working',
    listJson: { serviceItemName: '住院协助（普通）', serviceParentTypeDesc: '床' },
    detailJson: { infos: [
      section('FWXQ', { hospitalName: '北京协和医院', departmentName: '乳腺外科' }),
      section('CPJQY', { serviceTimeliness: 'T+10' })
    ] },
    feedback: undefined
  }
  assert.equal(healthChannel(source), 'pingan_health_medical')
  assert.equal(selectHealthProduct(source, [
    product('A', '住院安排协助服务（T+10）', '9918'),
    product('B', '困难医院-住院安排协助服务（T+10）', '14200')
  ])?.id, 'B')
})

test('maps outpatient demographics, contact, disease and the two separate note fields', () => {
  const patient = healthPatient({ infos: [
    section('GHXX', { clientSex: '男', clientAge: '48' }),
    section('XQXX', {
      useCustomerSex: '女', useCustomerAge: '49', contactCustomerName: '测试联系人',
      contactCustomerPhone: '13900000000', diseaseDesc: '疾病描述', entrustment: '委托事项', description: '备注'
    }),
    section('SQXX', { confirmDisease: '确诊疾病' })
  ] })
  assert.equal(patient.JZR_XB, '男')
  assert.equal(patient.JZR_NL, 48)
  assert.equal(patient.JZR_JSMC, '测试联系人')
  assert.equal(patient.JZR_JSLXFS, '13900000000')
  assert.equal(patient.JZR_JSGX, null)
  assert.equal(patient.JZR_JB, '确诊疾病')
  assert.equal(patient.JZR_BZ, '委托事项\n备注')
})

test('keeps contact relationship and uses explicitly named alternate patient demographics', () => {
  const patient = healthPatient({ infos: [
    section('LXR', { contactCustomerName: '测试联系人', contactCustomerPhone: '13900000000', withUserRelation: '母亲' }),
    section('QYXX', { remark: '实际就诊人①就诊人姓名：测试患者②就诊人性别：女③就诊人年龄：12岁', description: '补充备注' }),
    section('XQSM', { diseaseDesc: '疾病描述' })
  ] })
  assert.equal(patient.JZR_XM, '测试患者')
  assert.equal(patient.JZR_XB, '女')
  assert.equal(patient.JZR_NL, 12)
  assert.equal(patient.JZR_JSGX, '母亲')
  assert.equal(patient.JZR_JB, '疾病描述')
  assert.ok(patient.JZR_BZ)
  assert.match(patient.JZR_BZ, /12岁\n补充备注$/)
})
