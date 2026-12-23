import { useState, type FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { adminApi, type DajiaCallbackJob, type DajiaCredentialKey, type DajiaLogFilters, type DajiaLogRow } from '../api/client'
import { Card } from '../components/ui'

type CredentialField = {
  key: DajiaCredentialKey
  label: string
  length: number
  placeholder: string
  pattern?: string
}

const credentialGroups: { title: string; fields: CredentialField[] }[] = [
  {
    title: '大家养老调用寰宇',
    fields: [
      { key: 'accessKey', label: '渠道访问标识 accessKey', length: 128, placeholder: '输入渠道访问标识', pattern: '[A-Za-z0-9._\\-]{1,128}' },
      { key: 'signingKey', label: 'HMAC-SHA256 签名密钥', length: 64, placeholder: '64 位十六进制字符', pattern: '[A-Fa-f0-9]{64}' },
      { key: 'aesKey', label: '接口 AES 加密密钥', length: 32, placeholder: '32 位十六进制字符', pattern: '[A-Fa-f0-9]{32}' }
    ]
  },
  {
    title: '寰宇调用大家养老',
    fields: [
      { key: 'openApiTicket', label: 'API 票据 openApiTicket', length: 512, placeholder: '输入大家养老颁发的票据' },
      { key: 'callbackSecureKey', label: '回传加密密钥 secureKey', length: 44, placeholder: '输入保司发放的 Base64 密钥' },
      { key: 'callbackUrl', label: '状态回传地址', length: 512, placeholder: '输入保司的 HTTPS 接口地址' },
      { key: 'callbackSystemCode', label: '回传系统编码 systemCode', length: 128, placeholder: '输入大家养老分配的系统编码', pattern: '[A-Za-z0-9._\\-]{1,128}' }
    ]
  }
]

const eventNames: Record<string, string> = {
  RIGHTS_SYNC: '权益报备', H5_LINK: '签发 H5 链接', H5_PAGE_OPEN: '打开 H5 页面',
  H5_EXCHANGE: '兑换 H5 链接', H5_SESSION: '读取申请页面', H5_SUBMIT: '提交申请',
  MYSQL_RETRY: 'MySQL 同步重试', CONFIG_UPDATE: '修改链接配置', CREDENTIAL_UPDATE: '修改密钥配置',
  APPLICATION_STATUS: '更新服务状态', MALFORMED_REQUEST: '无效报文',
  SUBMITTED_CALLBACK: '回传已提交', TERMINAL_CALLBACK: '回传取消或完成',
  ABI_STATUS_SYNC: '同步 ABI 订单状态', CALLBACK_RETRY: '安排回传重发'
}
const inputClass = 'min-w-0 w-full rounded-md border border-line bg-surface px-2 py-1 text-sm leading-5'
const buttonClass = 'shrink-0 whitespace-nowrap rounded-md border border-line px-2.5 py-1 text-sm leading-5 font-medium disabled:opacity-40'
const primaryButton = buttonClass + ' bg-accent text-white'
const timeFormat = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium', hour12: false
})

function time(value: string | null) {
  return value ? timeFormat.format(new Date(value)) : '—'
}

function CredentialsCard() {
  const queryClient = useQueryClient()
  const query = useQuery({ queryKey: ['dajia-credentials'], queryFn: adminApi.dajiaCredentials, gcTime: 0 })
  const [patch, setPatch] = useState<Partial<Record<DajiaCredentialKey, string>>>({})
  const save = useMutation({
    mutationFn: adminApi.saveDajiaCredentials,
    gcTime: 0,
    onSuccess: status => {
      queryClient.setQueryData(['dajia-credentials'], status)
      setPatch({})
      void queryClient.invalidateQueries({ queryKey: ['dajia-logs'] })
    }
  })
  const status = query.data
  const changed: typeof patch = {}
  for (const { key } of credentialGroups.flatMap(group => group.fields)) {
    const value = patch[key]?.trim()
    if (value && value !== status?.values[key]) changed[key] = value
  }
  const hasChanges = Object.keys(changed).length > 0
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (status?.editable && !save.isPending && hasChanges) save.mutate(changed)
  }

  return (
    <Card className="p-3">
      <h2 className="text-sm font-semibold">接口密钥配置</h2>
      {query.isPending && <p className="mt-2 text-sm text-fg-muted">正在读取密钥状态…</p>}
      {query.error && <p role="alert" className="mt-2 text-sm text-red-600">{query.error.message}</p>}
      {status && (
        <form className="mt-2 space-y-2" onSubmit={submit} autoComplete="off">
          {status.error && <p role="alert" className="text-xs text-red-600">旧版密钥配置暂不可读取，请核对原保护主密钥。</p>}
          {credentialGroups.map(({ title, fields }) => (
            <fieldset key={title} className="min-w-0">
              <legend className="pb-1 text-xs font-semibold">{title}</legend>
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {fields.map(({ key, label, length, placeholder, pattern }) => {
                  const configured = status.configured[key]
                  const editing = patch[key] !== undefined
                  const savedValue = status.values[key] ?? ''
                  const id = 'dajia-credential-' + key
                  return (
                    <div key={key} className="grid min-w-0 gap-0.5 text-xs">
                      <label htmlFor={id} className="flex flex-wrap items-baseline justify-between gap-x-1">
                        <span>{label}</span>
                        <span className="text-xs text-fg-muted">{configured ? '已配置' : '未配置'}</span>
                      </label>
                      <div className="flex min-w-0 items-center gap-1.5">
                        <input id={id} className={inputClass + ' read-only:bg-surface-2'} type={key === 'callbackSecureKey' ? 'password' : 'text'} autoComplete="off"
                          spellCheck={false} name={key} maxLength={length} pattern={pattern}
                          placeholder={key === 'callbackSecureKey' && configured && !editing ? '已配置' : placeholder}
                          readOnly={configured && !editing} required={configured && editing}
                          disabled={!status.editable || save.isPending} value={patch[key] ?? savedValue}
                          onChange={event => {
                            save.reset()
                            setPatch(prev => ({ ...prev, [key]: event.target.value }))
                          }} />
                        {configured && !editing && (
                          <button type="button" className={buttonClass} aria-label={'修改' + label}
                            disabled={!status.editable || save.isPending}
                            onClick={() => {
                              save.reset()
                              setPatch(prev => ({ ...prev, [key]: savedValue }))
                            }}>修改</button>
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>
            </fieldset>
          ))}
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <button className={primaryButton} type="submit"
              disabled={!status.editable || save.isPending || !hasChanges}>
              {save.isPending ? '保存中…' : '保存配置'}
            </button>
            <span className="text-fg-muted">{status.updatedAt ? '最近保存 ' + time(status.updatedAt) : status.ready ? '入站接口使用部署环境配置' : '入站接口密钥尚未配齐'}</span>
            {save.isSuccess && <span role="status">接口配置已保存</span>}
            {save.error && <span role="alert" className="text-red-600">{save.error.message}</span>}
          </div>
          {status.editable && <p className="text-xs text-fg-muted">入站密钥保存后立即生效，请与大家养老同步切换。回传接口的 signature 按每次请求计算。</p>}
        </form>
      )}
    </Card>
  )
}

const callbackStates: Record<DajiaCallbackJob['state'], string> = {
  PENDING: '待回传', SENDING: '发送中', RETRY: '待自动重试', FAILED: '失败', UNKNOWN: '待确认', SUCCEEDED: '已回传'
}
const callbackErrors: Record<string, string> = {
  CONNECTION_FAILED: '建立连接失败', RESPONSE_NOT_CONFIRMED: '未收到确认响应',
  PARTNER_RESPONSE_UNCERTAIN: '保司处理结果未确认', SENDING_LEASE_EXPIRED: '发送过程异常中断',
  PARTNER_HTTP_REJECTED: '保司拒绝请求', PARTNER_BUSINESS_REJECTED: '保司业务拒绝',
  RETRIES_EXHAUSTED: '自动重试已达上限', APPLICATION_DATA_INCOMPLETE: '申请数据不完整'
}

function CallbacksCard() {
  const [expanded, setExpanded] = useState(false)
  const [draft, setDraft] = useState('')
  const [applicationNo, setApplicationNo] = useState('')
  const [page, setPage] = useState(1)
  const queryClient = useQueryClient()
  const jobs = useQuery({
    queryKey: ['dajia-callbacks', applicationNo, page],
    queryFn: () => adminApi.dajiaCallbacks(applicationNo, page),
    enabled: expanded,
    refetchInterval: expanded ? 5000 : false
  })
  const retry = useMutation({
    mutationFn: adminApi.retryDajiaCallback,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['dajia-callbacks'] })
      void queryClient.invalidateQueries({ queryKey: ['dajia-logs'] })
    }
  })
  return (
    <Card className="p-3">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">状态回传任务</h2>
        <button type="button" className={buttonClass} aria-expanded={expanded} aria-controls="dajia-callback-tasks"
          onClick={() => setExpanded(value => !value)}>{expanded ? '收起' : '展开'}</button>
      </div>
      <div id="dajia-callback-tasks" hidden={!expanded}>
        <form className="mt-2 flex flex-wrap items-center gap-2" onSubmit={event => {
          event.preventDefault()
          const number = draft.trim()
          if (number === applicationNo && page === 1) void jobs.refetch()
          setApplicationNo(number)
          setPage(1)
        }}>
          <label className="text-xs" htmlFor="dajia-callback-application">申请编号</label>
          <input id="dajia-callback-application" className={inputClass + ' sm:w-64'} value={draft}
            maxLength={50} onChange={event => setDraft(event.target.value)} />
          <button type="submit" className={buttonClass}>查询</button>
        </form>
        {(retry.error || jobs.error) && <p role="alert" className="mt-2 text-xs text-red-600">{(retry.error ?? jobs.error)?.message}</p>}
        {jobs.isPending && <p className="mt-2 text-xs text-fg-muted">正在读取回传任务…</p>}
        {jobs.data?.data.length === 0 && <p className="mt-2 text-xs text-fg-muted">暂无回传任务</p>}
        {!!jobs.data?.data.length && <div className="mt-2 overflow-x-auto">
          <table className="w-full text-left text-xs leading-5">
            <thead className="border-b border-line"><tr>
              {['申请编号', '回传状态', '发送状态', '尝试次数', '保司结果', '下次重试', '操作'].map(label =>
                <th key={label} className="whitespace-nowrap px-2 py-1 font-medium">{label}</th>)}
            </tr></thead>
            <tbody>{jobs.data.data.map(job => <tr key={job.applicationNo + ':' + job.eventStatus} className="border-b border-line">
              <td className="px-2 py-1 break-all">{job.applicationNo}</td>
              <td className="px-2 py-1 whitespace-nowrap">{{ SUBMITTED: '已提交', CANCEL: '正常取消', ABNORMAL_CANCEL: '异常取消', CONSUMED: '已完成' }[job.eventStatus]}</td>
              <td className="px-2 py-1 whitespace-nowrap">{job.waitingForSubmitted ? '等待已提交回传' : callbackStates[job.state]}</td>
              <td className="px-2 py-1">{job.attempts}</td>
              <td className="px-2 py-1">{[
                job.httpStatus ? 'HTTP ' + job.httpStatus : '', job.partnerCode,
                job.lastError ? callbackErrors[job.lastError] ?? job.lastError : '', job.recordId
              ].filter(Boolean).join(' / ') || '—'}</td>
              <td className="px-2 py-1 whitespace-nowrap">{time(job.state === 'RETRY' ? job.nextAttemptAt : null)}</td>
              <td className="px-2 py-1">{(job.state === 'FAILED' || job.state === 'UNKNOWN') && <button type="button"
                className={buttonClass} disabled={retry.isPending} onClick={() => {
                  const state = job.state
                  if (state !== 'FAILED' && state !== 'UNKNOWN') return
                  if (state === 'UNKNOWN' && !window.confirm('请确认大家养老未收到该记录，确认后将使用原申请编号重发。')) return
                  retry.mutate({ applicationNo: job.applicationNo, eventStatus: job.eventStatus, state, confirmedNotReceived: state === 'UNKNOWN' })
                }}>重发</button>}</td>
            </tr>)}</tbody>
          </table>
        </div>}
        {(page > 1 || jobs.data?.hasNextPage) && (
          <div className="mt-2 flex items-center gap-2 text-xs">
            <button type="button" className={buttonClass} disabled={page === 1} onClick={() => setPage(value => value - 1)}>上一页</button>
            <span>第 {page} 页</span>
            <button type="button" className={buttonClass} disabled={!jobs.data?.hasNextPage} onClick={() => setPage(value => value + 1)}>下一页</button>
          </div>
        )}
      </div>
    </Card>
  )
}

function OriginCard() {
  const queryClient = useQueryClient()
  const query = useQuery({ queryKey: ['dajia-config'], queryFn: adminApi.dajiaConfig })
  const [draft, setDraft] = useState<string | null>(null)
  const savedOrigin = query.data?.origin ?? ''
  const origin = draft ?? savedOrigin
  const save = useMutation({
    mutationFn: adminApi.saveDajiaOrigin,
    onSuccess: data => {
      queryClient.setQueryData(['dajia-config'], { ...query.data, ...data })
      setDraft(null)
      void queryClient.invalidateQueries({ queryKey: ['dajia-logs'] })
    }
  })
  return (
    <Card className="grid items-baseline gap-x-3 gap-y-1.5 px-3 py-2 xl:grid-cols-[auto_minmax(0,1fr)]">
      <h2 className="whitespace-nowrap text-sm font-semibold">H5 对外地址</h2>
      {query.isPending && <p className="text-sm text-fg-muted">正在读取地址配置…</p>}
      {query.error && <p role="alert" className="text-sm text-red-600">{query.error.message}</p>}
      {query.data && (
        <form className="min-w-0" onSubmit={event => { event.preventDefault(); if (origin.trim()) save.mutate(origin.trim()) }}>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 xl:flex-nowrap">
            <div className="flex w-full min-w-0 items-center gap-2 sm:w-auto">
              <label htmlFor="dajia-h5-origin" className="shrink-0 text-xs">对外域名</label>
              <input id="dajia-h5-origin" className={inputClass + ' sm:w-56'} type="text" inputMode="url" autoComplete="off"
                aria-describedby="dajia-h5-origin-notice"
                spellCheck={false} maxLength={300} placeholder="例如 h5.example.com" value={origin} disabled={save.isPending}
                onChange={event => { setDraft(event.target.value); save.reset() }} />
              <button type="submit" className={primaryButton} disabled={!origin.trim() || origin.trim() === savedOrigin || save.isPending}>
                {save.isPending ? '保存中…' : '保存地址'}
              </button>
            </div>
            {savedOrigin && (
              <p className="min-w-0 text-xs leading-5 text-fg-muted xl:flex-1">
                <span className="mr-1.5 whitespace-nowrap">已保存的 H5 链接</span>
                <code className="break-all text-fg">{savedOrigin + query.data.path + '?ticket={ticket}'}</code>
              </p>
            )}
          </div>
          <p id="dajia-h5-origin-notice" className="mt-1 text-xs text-fg-muted">变更 H5 对外地址前，请通知大家养老并确认切换时间。</p>
          {save.error && <p role="alert" className="mt-1 text-xs text-red-600">{save.error.message}</p>}
          {save.isSuccess && <span role="status" className="sr-only">地址已保存</span>}
        </form>
      )}
    </Card>
  )
}

function LogDetails({ row, onLinkSearch }: { row: DajiaLogRow; onLinkSearch: (linkId: string) => void }) {
  const request = row.requestData as { linkId?: unknown } | null
  const linkId = typeof request?.linkId === 'string' ? request.linkId : undefined
  return (
    <details className="text-xs">
      <summary className="cursor-pointer">查看详情</summary>
      {linkId && (
        <button type="button" className="mt-1 underline" onClick={() => onLinkSearch(linkId)}>查看同一链接的日志</button>
      )}
      <pre className="mt-2 max-h-72 max-w-lg overflow-auto whitespace-pre-wrap break-all text-xs">{JSON.stringify({
        请求追踪号: row.traceId, HTTP状态: row.httpStatus, 耗时毫秒: row.elapsedMs,
        请求: row.requestData, 响应: row.responseData, 处理步骤: row.steps
      }, null, 2)}</pre>
    </details>
  )
}

function LogsCard() {
  const [draft, setDraft] = useState({ event: '', code: '', thirdUniqueId: '', pccId: '', linkId: '', from: '', to: '' })
  const [filters, setFilters] = useState<DajiaLogFilters>({})
  const [cursors, setCursors] = useState<string[]>([])
  const [filterError, setFilterError] = useState('')
  const beforeId = cursors.at(-1)
  const logs = useQuery({ queryKey: ['dajia-logs', filters, beforeId], queryFn: () => adminApi.dajiaLogs({ ...filters, beforeId }) })
  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    // 后台查询按北京时间的起止日期筛选，结束日期包含整天。
    function dayBoundary(value: string, nextDay = false) {
      if (!value) return undefined
      return new Date(new Date(value + 'T00:00:00+08:00').getTime() + (nextDay ? 86_400_000 : 0)).toISOString()
    }
    if (draft.from && draft.to && draft.from > draft.to) {
      setFilterError('结束日期须晚于或等于开始日期')
      return
    }
    setFilterError('')
    setCursors([])
    const nextFilters = {
      event: draft.event, code: draft.code.trim(), thirdUniqueId: draft.thirdUniqueId.trim(), pccId: draft.pccId.trim(),
      linkId: draft.linkId.trim(),
      from: dayBoundary(draft.from), to: dayBoundary(draft.to, true)
    }
    if (!beforeId && JSON.stringify(nextFilters) === JSON.stringify(filters)) void logs.refetch()
    setFilters(nextFilters)
  }

  function searchLink(linkId: string) {
    setDraft({ event: '', code: '', thirdUniqueId: '', pccId: '', linkId, from: '', to: '' })
    setCursors([])
    setFilterError('')
    setFilters({ linkId })
  }

  return (
    <Card className="p-3">
      <h2 className="text-sm font-semibold">对接日志</h2>
      <form className="mt-2 grid gap-2 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-[minmax(0,1.2fr)_minmax(0,.65fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_auto]" onSubmit={search}>
        <label className="grid min-w-0 gap-0.5 text-xs">事件
          <select className={inputClass} value={draft.event} onChange={event => setDraft({ ...draft, event: event.target.value })}>
            <option value="">全部事件</option>
            {Object.entries(eventNames).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
          </select>
        </label>
        {([['code', '业务码'], ['thirdUniqueId', '权益号'], ['pccId', '报备受理号'], ['linkId', 'H5 链接编号'], ['from', '开始日期'], ['to', '结束日期']] as const)
          .map(([key, label]) => (
            <label key={key} className="grid min-w-0 gap-0.5 text-xs">{label}
              <input className={inputClass} type={key === 'from' || key === 'to' ? 'date' : 'text'} value={draft[key]}
                onChange={event => setDraft({ ...draft, [key]: event.target.value })} />
            </label>
          ))}
        <div className="flex items-end">
          <button className={buttonClass} type="submit">查询日志</button>
        </div>
      </form>
      {filterError && <p role="alert" className="mt-2 text-xs text-red-600">{filterError}</p>}
      {logs.error && <p role="alert" className="mt-2 text-xs text-red-600">{logs.error.message}</p>}
      {logs.isPending && <p className="mt-2 text-xs text-fg-muted">正在读取日志…</p>}
      {logs.data && logs.data.rows.length === 0 && <p className="mt-2 text-xs text-fg-muted">当前条件下没有日志</p>}
      {logs.data && logs.data.rows.length > 0 && (
        <div className="mt-2 overflow-x-auto">
          <table className="w-full text-left text-xs leading-5">
            <thead className="border-b border-line text-fg-muted">
              <tr>{['时间（北京时间）', '事件', '业务码', '权益号', '报备受理号', '详情'].map(label =>
                <th className="px-2 py-1 font-medium whitespace-nowrap" key={label}>{label}</th>)}</tr>
            </thead>
            <tbody>
              {logs.data.rows.map(row => (
                <tr key={row.id} className="align-top border-b border-line">
                  <td className="px-2 py-1 whitespace-nowrap">{time(row.createdAt)}</td>
                  <td className="px-2 py-1 whitespace-nowrap">{eventNames[row.event] ?? row.event}</td>
                  <td className="px-2 py-1">{row.code}</td>
                  <td className="px-2 py-1 break-all">{row.thirdUniqueId ?? '—'}</td>
                  <td className="px-2 py-1 break-all">{row.pccId ?? '—'}</td>
                  <td className="px-2 py-1"><LogDetails row={row} onLinkSearch={searchLink} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {logs.data && (cursors.length > 0 || logs.data.nextBeforeId) && (
        <div className="mt-2 flex gap-2">
          <button className={buttonClass} disabled={!cursors.length} onClick={() => setCursors(prev => prev.slice(0, -1))}>上一页</button>
          <button className={buttonClass} disabled={!logs.data.nextBeforeId} onClick={() => {
            if (logs.data.nextBeforeId) setCursors(prev => [...prev, logs.data.nextBeforeId!])
          }}>下一页</button>
        </div>
      )}
    </Card>
  )
}

export default function DajiaConfigPage() {
  return (
    <div className="space-y-2">
      <h1 className="text-lg font-semibold tracking-tight">大家养老配置与日志查询</h1>
      <OriginCard />
      <CredentialsCard />
      <CallbacksCard />
      <LogsCard />
    </div>
  )
}

