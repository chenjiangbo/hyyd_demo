import assert from 'node:assert/strict'
import test from 'node:test'
import { healthMedicalSource, preserveHealthMedicalSource } from './pinganHealthMedical.js'

const detail = {
  infos: [
    { mainKey: 'CPXX', elements: [
      { key: 'hospitalName', value: '甲医院' },
      { key: 'hospitalAddress', value: '甲院区地址' }
    ] },
    { mainKey: 'XQXX', elements: [
      { key: 'departmentName', value: '甲科室' },
      { key: 'doctorName', value: '张医生全名' }
    ] }
  ]
}
const list = { hospitalCityDesc: '北京市' }

test('uses the request for missing or cancelled service feedback', () => {
  const expected = { hospital: '甲医院', address: '甲院区地址', department: '甲科室', doctor: '张医生全名' }
  for (const feedback of [undefined, { reports: { serviceStatus: '2', appointmentHospitalName: '乙医院' } }]) {
    assert.deepEqual(healthMedicalSource(detail, list, feedback), { ...expected, province: '', city: '北京市' })
  }
})

test('fills only fields whose hospital and department agree with the actual feedback', () => {
  const select = (reports: Record<string, string>) => healthMedicalSource(detail, list, { reports })
  const sameHospital = select({ appointmentHospitalName: '甲医院' })
  assert.equal(sameHospital.department, '甲科室')
  assert.equal(sameHospital.doctor, '张医生全名')

  const changedDepartment = select({ appointmentHospitalName: '甲医院', actualAppointmentHospitalDepartment: '乙科室' })
  assert.equal(changedDepartment.address, '甲院区地址')
  assert.equal(changedDepartment.department, '乙科室')
  assert.equal(changedDepartment.doctor, '')

  const changedHospital = select({ appointmentHospitalName: '乙医院' })
  assert.equal(changedHospital.hospital, '乙医院')
  assert.equal(changedHospital.address, '')
  assert.equal(changedHospital.department, '')
  assert.equal(changedHospital.doctor, '')
})

test('uses a matching feedback address as evidence when the hospital name is absent', () => {
  const matched = healthMedicalSource(detail, list, { reports: { appointmentHospitalAddress: '甲院区地址' } })
  assert.equal(matched.hospital, '甲医院')
  assert.equal(matched.department, '甲科室')
  const unknown = healthMedicalSource(detail, list, { reports: { appointmentHospitalAddress: '未知地址' } })
  assert.equal(unknown.hospital, '')
  assert.equal(unknown.department, '')
})

test('keeps the nested actual hospital and the unmatched doctor original', () => {
  const source = healthMedicalSource(detail, list, { reports: {
    actualAppointmentHospitalDepartment: {
      hospitalName: '乙医院', departmentName: '乙科室', hospitalInfo: { address: '乙院区地址' }
    },
    doctorName: '李晓'
  } })
  const medical = preserveHealthMedicalSource(source)
  assert.deepEqual(medical.hospital, { id: null, name: '乙医院', originalName: '乙医院' })
  assert.deepEqual(medical.address, { id: null, name: '乙院区地址', originalName: '乙院区地址' })
  assert.deepEqual(medical.department, { id: null, name: '乙科室', originalName: '乙科室' })
  assert.deepEqual(medical.doctor, { id: null, name: '李晓', originalName: '李晓' })
  assert.deepEqual(preserveHealthMedicalSource({ ...source, doctor: '主任医师' }).doctor,
    { id: null, name: '', originalName: '主任医师' })
})
