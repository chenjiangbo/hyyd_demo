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
    section('GHXX', { name: '投保人', phone: '13900000000' }),
    section('XQXX', { entrustment: '团单权益，实际就诊人①就诊人姓名：测试患者②就诊人证件号：11010120000101001X' })
  ] })
  assert.equal(patient.JZR_XM, '测试患者')
  assert.equal(patient.JZR_ZJHM, '11010120000101001X')
  assert.equal(patient.JZR_LXDH, null)
})
