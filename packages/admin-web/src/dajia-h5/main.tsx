import { useEffect, useRef, useState } from 'react'
import type { ChangeEvent, FormEvent } from 'react'
import { createRoot } from 'react-dom/client'
import './style.css'

const API = '/api/v1/dajia-pension/h5'
const EXAMINATION_SERVICE_CODE = 'DBX04011001'

const basicFields = [
  ['name', '就诊人姓名'],
  ['idCardType', '就诊人证件类型'],
  ['idCardNo', '就诊人证件号码'],
  ['phone', '就诊人联系方式'],
  ['gender', '就诊人性别'],
  ['familyName', '第二联系人姓名'],
  ['familyPhone', '第二联系人联系方式']
] as const

const careFields = [
  ['visitCity', '就诊城市'],
  ['preferredHospital', '意向医院'],
  ['preferredDepartment', '意向科室'],
  ['preferredTime', '意向时间'],
  ['examinationItem', '检查项目'],
  ['diseaseDescription', '疾病描述'],
  ['requestRemark', '需求备注']
] as const

type Field = (typeof basicFields | typeof careFields)[number]
type FormValues = Partial<Record<Field[0], string | null>>
type VisitCity = { code: string; name: string; province: string }

type Session = FormValues & {
  sessionRef: string
  serviceCode: string
  serviceName: string
  name: string | null
  phone: string | null
  applicationId: string | null
  applicationNo: string | null
  preferredTimeMin?: string | null
  orderPending?: boolean
}

type Result<T> = { code: string; message: string; data: T }

class ApplicationRequestError extends Error {
  constructor(message: string, readonly status: number, readonly preferredTimeMin?: string) {
    super(message)
  }
}

async function request<T>(path: string, payload?: Record<string, string>): Promise<T> {
  const response = await fetch(API + path, {
    credentials: 'same-origin',
    cache: 'no-store',
    ...(payload && {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    })
  })
  const result = await response.json().catch(() => null) as Result<T> | null
  if (!response.ok || result?.code !== '200') {
    const min = (result?.data as { preferredTimeMin?: string } | null)?.preferredTimeMin
    throw new ApplicationRequestError(result?.message ?? '暂时无法连接，请稍后再试', response.status, min)
  }
  return result.data
}

async function loadForm() {
  const url = new URL(window.location.href)
  const ticket = url.searchParams.get('ticket')
  if (ticket) {
    await request('/exchange', { ticket })
    url.searchParams.delete('ticket')
    window.history.replaceState(null, '', url.pathname + url.search)
  }
  return request<Session>('/session')
}

function VisitCityPicker({ cities, value, onChange, disabled }: {
  cities: VisitCity[] | null
  value: string
  onChange: (code: string) => void
  disabled: boolean
}) {
  const picker = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [province, setProvince] = useState('')
  const selected = cities?.find(city => city.code === value)
  const provinces = [...new Set(cities?.map(city => city.province))]
  const citiesInProvince = cities?.filter(city => city.province === province) ?? []
  const placeholder = cities === null ? '加载省市中…' : provinces.length ? '请选择就诊城市' : '暂无可选省市'
  const displayValue = selected && (selected.province === selected.name
    ? selected.name : selected.province + ' / ' + selected.name)

  useEffect(() => {
    if (!open) return
    function closeOnOutsideClick(event: PointerEvent) {
      if (event.target instanceof Node && !picker.current?.contains(event.target)) setOpen(false)
    }
    document.addEventListener('pointerdown', closeOnOutsideClick)
    return () => document.removeEventListener('pointerdown', closeOnOutsideClick)
  }, [open])

  return (
    <div className="form-field">
      <span id="visit-city-label">就诊城市</span>
      <div className="city-picker" ref={picker} onKeyDown={event => {
        if (event.key !== 'Escape' || !open) return
        event.preventDefault()
        setOpen(false)
        trigger.current?.focus()
      }}>
        <button ref={trigger} type="button" className="city-picker-trigger" aria-expanded={open}
          aria-controls={open ? 'visit-city-options' : undefined}
          aria-labelledby="visit-city-label visit-city-value" disabled={disabled || !provinces.length}
          onClick={() => {
            if (!open) setProvince(selected?.province ?? '')
            setOpen(!open)
          }}>
          <span id="visit-city-value" className={!displayValue ? 'city-picker-placeholder' : undefined}>
            {displayValue || placeholder}
          </span>
        </button>
        {open && (
          <ul id="visit-city-options" className="city-picker-tree" aria-label="省市选项">
            {provinces.map(name => (
              <li key={name}>
                <button type="button" className="city-picker-province" aria-expanded={name === province}
                  onClick={() => setProvince(current => current === name ? '' : name)}>
                  {name}
                </button>
                {name === province && (
                  <ul>
                    {citiesInProvince.map(city => (
                      <li key={city.code}>
                        <button type="button" className="city-picker-city" aria-current={city.code === value || undefined}
                          onClick={() => {
                            onChange(city.code)
                            setOpen(false)
                            trigger.current?.focus()
                          }}>
                          {city.name}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}

function ApplicationPage() {
  const [session, setSession] = useState<Session | null>(null)
  const [loading, setLoading] = useState(true)
  const [notice, setNotice] = useState('')
  const [draft, setDraft] = useState<FormValues>({})
  const [submitting, setSubmitting] = useState(false)
  const [cities, setCities] = useState<VisitCity[] | null>(null)
  const [phoneLimitHint, setPhoneLimitHint] = useState<{ key: 'phone' | 'familyPhone' } | null>(null)

  useEffect(() => {
    if (!phoneLimitHint) return
    const timer = window.setTimeout(() => setPhoneLimitHint(null), 2000)
    return () => window.clearTimeout(timer)
  }, [phoneLimitHint])

  useEffect(() => {
    let cancelled = false
    loadForm().then(data => {
      if (cancelled) return
      setSession(data)
    }).catch((error: unknown) => {
      if (!cancelled) setNotice(error instanceof Error ? error.message : '无法打开申请页面')
    }).finally(() => {
      if (!cancelled) setLoading(false)
    })
    return () => { cancelled = true }
  }, [])

  const needsCityOptions = Boolean(session && !session.applicationId)
  useEffect(() => {
    if (!needsCityOptions) return
    let cancelled = false
    request<VisitCity[]>('/visit-cities').then(options => {
      if (!cancelled) setCities(options)
    }).catch(() => {
      if (!cancelled) setCities([])
    })
    return () => { cancelled = true }
  }, [needsCityOptions])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!session || submitting) return
    if (!session.serviceCode) {
      setNotice('服务信息缺失，请重新打开申请链接')
      return
    }
    setSubmitting(true)
    setNotice('')
    const visitCityCode = draft.visitCity ?? session.visitCity
    const value = (key: Field[0]) => (draft[key] ?? session[key] ?? '').trim()
    const optionalDetails = {
      patientGender: value('gender'), secondContactName: value('familyName'),
      secondContactPhone: value('familyPhone'), preferredHospital: value('preferredHospital'),
      preferredDepartment: value('preferredDepartment'), preferredTime: value('preferredTime'),
      examinationItem: value('examinationItem'), requestRemark: value('requestRemark')
    }
    try {
      const result = await request<{ applicationId: string; applicationNo: string }>('/applications', {
        sessionRef: session.sessionRef,
        ...(!session.name && { name: value('name') }),
        phone: value('phone'),
        diseaseDescription: value('diseaseDescription'),
        ...Object.fromEntries(Object.entries(optionalDetails).filter(([, text]) => text !== '')),
        ...(visitCityCode ? { visitCityCode } : {})
      })
      setSession(current => current ? {
        ...current, applicationId: result.applicationId, applicationNo: result.applicationNo, orderPending: false
      } : current)
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '提交失败，请稍后重试')
      if (error instanceof ApplicationRequestError && error.preferredTimeMin) {
        const { preferredTimeMin } = error
        setSession(current => current ? { ...current, preferredTimeMin } : current)
      }
      if (!(error instanceof ApplicationRequestError) || error.status >= 500) {
        const saved = await request<Session>('/session').catch(() => null)
        if (saved?.orderPending || saved?.applicationId) {
          setSession(saved)
          setDraft({})
          if (saved.applicationId) setNotice('')
        }
      }
    } finally {
      setSubmitting(false)
    }
  }

  function renderField([key, label]: Field) {
    const isPhone = key === 'phone' || key === 'familyPhone'
    const control = {
      name: key,
      value: draft[key] ?? session?.[key] ?? '',
      disabled: submitting || Boolean(session?.orderPending),
      onChange(event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) {
        let value = event.target.value
        if (isPhone) {
          value = value.replace(/[^0-9]/g, '')
          if (value.length > 11) {
            setPhoneLimitHint({ key })
            return
          }
          setPhoneLimitHint(current => current?.key === key ? null : current)
        }
        setDraft(current => ({ ...current, [key]: value }))
      }
    }
    if (key === 'visitCity') {
      return <VisitCityPicker key={key} cities={cities} value={control.value} disabled={control.disabled}
        onChange={code => setDraft(current => ({ ...current, visitCity: code }))} />
    }
    if (key === 'gender') {
      return (
        <label className="form-field" key={key}>
          <span>{label}</span>
          <select {...control}>
            <option value="">请选择性别</option>
            {['男', '女'].map(gender => <option key={gender} value={gender}>{gender}</option>)}
          </select>
        </label>
      )
    }
    if (key === 'preferredTime') {
      const earliest = session?.preferredTimeMin
      return (
        <div className="form-field" key={key}>
          <label htmlFor="preferred-time">{label}</label>
          <input {...control} id="preferred-time" value={control.value.replace(' ', 'T')}
            type="datetime-local" min={earliest ?? undefined} step={1} aria-describedby="preferred-time-note" />
          <p className="field-note" id="preferred-time-note">
            {earliest && <>最早可选 {earliest.slice(0, 10)}（北京时间）<br /></>}
            具体服务时间以客服与您沟通为准
          </p>
        </div>
      )
    }
    const readOnly = key === 'idCardType' || key === 'idCardNo' || (key === 'name' && Boolean(session?.name))
    const required = readOnly || key === 'name' || key === 'phone'
      || (key === 'diseaseDescription' && session?.serviceCode !== EXAMINATION_SERVICE_CODE)
    const isSecondContact = key === 'familyName' || key === 'familyPhone'
    return (
      <label className="form-field" key={key}>
        <span id={isPhone ? `${key}-label` : undefined} className={isSecondContact ? 'form-field-label-wrap' : undefined}>
          {label}{required && <span className="required-mark" aria-hidden="true">*</span>}
        </span>
        {readOnly ? (
          <input name={key} type="text" value={session?.[key] ?? ''} readOnly required />
        ) : key === 'diseaseDescription' || key === 'requestRemark' ? (
          <textarea {...control} rows={3} required={required} />
        ) : (
          <input {...control} type={isPhone ? 'tel' : 'text'} required={required}
            maxLength={key === 'name' || key === 'familyName' ? 50 :
              key === 'preferredHospital' || key === 'preferredDepartment' ? 255 : undefined}
            autoComplete={key === 'name' ? 'name' : key === 'phone' ? 'tel' : undefined}
            inputMode={isPhone ? 'numeric' : undefined}
            pattern={isPhone ? '[0-9]{11}' : undefined}
            aria-labelledby={isPhone ? `${key}-label` : undefined}
            aria-describedby={phoneLimitHint?.key === key ? `${key}-note` : undefined}
            title={isPhone ? '请输入 11 位手机号' : undefined} />
        )}
        {phoneLimitHint?.key === key && (
          <span className="field-note phone-limit-note" id={`${key}-note`} role="status">
            手机号最多输入 11 位
          </span>
        )}
      </label>
    )
  }

  return (
    <main className="application">
      <header className="heading">
        <h1>服务申请</h1>
      </header>
      <section className="content" aria-busy={loading || submitting}>
        {loading && <p role="status">正在打开申请页面…</p>}
        {session?.applicationId && (
          <div className="application-success">
            <div role="status">
              <span className="success-mark" aria-hidden="true" />
              <h2>申请已提交</h2>
              <dl className="success-details">
                <div>
                  <dt>服务名称</dt>
                  <dd>{session.serviceName || session.serviceCode}</dd>
                </div>
                {session.applicationNo && (
                  <div>
                    <dt>申请编号</dt>
                    <dd className="success-application-number">{session.applicationNo}</dd>
                  </div>
                )}
              </dl>
            </div>
            <button type="button" className="success-back" onClick={() => window.history.go(-1)}>返回</button>
          </div>
        )}
        {session && !session.applicationId && (
          <form onSubmit={submit}>
            <fieldset className="form-section">
              <legend>基本信息</legend>
              <label className="form-field">
                <span>服务名称<span className="required-mark" aria-hidden="true">*</span></span>
                <input type="text" value={session.serviceName || session.serviceCode} readOnly required />
              </label>
              {basicFields.map(renderField)}
            </fieldset>
            <fieldset className="form-section">
              <legend>就诊需求</legend>
              {careFields.map(renderField)}
            </fieldset>
            <p id="request-notice" role="alert" className="notice" hidden={!notice}>{notice}</p>
            <button type="submit" disabled={submitting}>{submitting ? '正在提交…' : '提交申请'}</button>
          </form>
        )}
        {!loading && !session && <p className="notice" role="alert">{notice}</p>}
      </section>
    </main>
  )
}

createRoot(document.getElementById('root')!).render(<ApplicationPage />)

