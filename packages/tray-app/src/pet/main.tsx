import { StrictMode, useCallback, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { PetAvatar, type PetVisualState } from './PetAvatar'
import { PetKnowledgeChat } from './PetKnowledgeChat'
import { PetBubble, type Candidate, type NativeImageMatch, type PetLookupOption, type PetPanel } from './PetBubble'
import { orderAmountChange } from './orderAmountRules'
import { applyHospitalSuggestion } from './hospitalSuggestion'
import { OrderPicker } from './OrderPicker'
import './styles.css'

type PetMode = 'idle' | 'dragover' | 'receiving' | 'working' | 'done' | 'unknown' | 'candidates' | 'warning'
type PetDrag = { startX: number; startY: number; windowX: number; windowY: number }
type PetMobileStatus = { state: 'online' | 'stale' | 'unknown'; lastSeenAt: string | null }

function petDebug(event: string, data: Record<string, unknown> = {}): void {
  try {
    window.api.petDebugLog({ event, ...data })
  } catch {
    // 诊断日志不能影响精灵业务流程。
  }
}

function droppedPathFromUri(value: string): string | null {
  const trimmed = value.trim()
  if (!trimmed.startsWith('file://')) return null
  try {
    const decoded = decodeURIComponent(trimmed.replace(/^file:\/\//, ''))
    return decoded.replace(/^\/+([A-Za-z]:[\\/])/, '$1') || null
  } catch {
    return null
  }
}

export function Pet(): React.JSX.Element {
  const [businessPanel, setBusinessPanel] = useState<PetPanel | null>(null)
  const [businessPanelVisible, setBusinessPanelVisible] = useState(true)
  const [minimizedPanelId, setMinimizedPanelId] = useState<string | null>(null)
  const [panelResumed, setPanelResumed] = useState(false)
  const committedLookupSelections = useRef<Record<string, string>>({})
  const escortIndexCounter = useRef({ panelId: '', value: 0 })
  const escortSelections = useRef<Record<string, { id: string; phone: string }>>({})
  const specialPriceEdited = useRef<{ panelId: string; fields: Set<string> }>({ panelId: '', fields: new Set() })
  const [specialPriceText, setSpecialPriceText] = useState('')
  const [specialIntent, setSpecialIntent] = useState<{ panelId: string; hospital: string; doctor: string; pending: boolean }>({ panelId: '', hospital: '', doctor: '', pending: false })
  const [menuOpen, setMenuOpen] = useState(false)
  const [characterHovered, setCharacterHovered] = useState(false)
  const [chatOpen, setChatOpen] = useState(false)
  const [chatMaximized, setChatMaximized] = useState(false)
  const [chatBusy, setChatBusy] = useState(false)
  const menuTimer = useRef<number | null>(null)
  const [mode, setMode] = useState<PetMode>('idle')
  const [message, setMessage] = useState('把图片拖给我吧')
  const [candidates, setCandidates] = useState<Candidate[]>([])
  const [nativeImageMatch, setNativeImageMatch] = useState<NativeImageMatch | null>(null)
  const [imageMatchError, setImageMatchError] = useState<string | null>(null)
  const activeImageMatch = useRef<NativeImageMatch | null>(null)
  const imageMatchQueue = useRef<NativeImageMatch[]>([])
  const deferredReminders = useRef<string[]>([])
  const [selectedApplicationNo, setSelectedApplicationNo] = useState<string | null>(null)
  const [speaking, setSpeaking] = useState(false)
  const [bubbleSide, setBubbleSide] = useState<'left' | 'right'>('left')
  const [mobileStatus, setMobileStatus] = useState<PetMobileStatus>({ state: 'unknown', lastSeenAt: null })
  const speakingTimer = useRef<number | null>(null)
  const receivingTimer = useRef<number | null>(null)
  const dragOverRef = useRef(false)
  const petDragRef = useRef<PetDrag | null>(null)
  const petWasDragged = useRef(false)

  const announce = (nextMessage: string, talk = false): void => {
    setMessage(nextMessage)
    setSpeaking(talk)
    if (speakingTimer.current !== null) window.clearTimeout(speakingTimer.current)
    if (talk) {
      speakingTimer.current = window.setTimeout(() => {
        setSpeaking(false)
        speakingTimer.current = null
      }, 1800)
    }
  }

  const displayImageMatch = (match: NativeImageMatch): void => {
    setImageMatchError(null)
    activeImageMatch.current = match
    setNativeImageMatch(match)
    setSelectedApplicationNo(match.applicationNo)
    setCandidates([])
    setMode('candidates')
    announce('我识别到一张挂号凭证，请确认申领号和订单', true)
  }
  const enqueueImageMatch = (match: NativeImageMatch): void => {
    const key = (value: NativeImageMatch): string => value.source === 'drop' ? 'drop' : `chat:${value.attachmentId}`
    if (activeImageMatch.current && key(activeImageMatch.current) === key(match)) return
    if (imageMatchQueue.current.some((item) => key(item) === key(match))) return
    if (activeImageMatch.current) imageMatchQueue.current.push(match)
    else displayImageMatch(match)
  }
  const finishImageMatch = (): void => {
    activeImageMatch.current = null
    setNativeImageMatch(null)
    setSelectedApplicationNo(null)
    const next = imageMatchQueue.current.shift()
    if (next) displayImageMatch(next)
    else {
      const reminder = deferredReminders.current.splice(0).join('\n')
      if (reminder) {
        setMode('warning')
        announce(reminder, true)
      }
    }
  }

  useEffect(() => {
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    const eyes = document.querySelector<SVGElement>('.pet-avatar__eyes')
    const eyeStyle = eyes ? window.getComputedStyle(eyes) : null
    petDebug('renderer:ready', {
      reducedMotion,
      eyesFound: Boolean(eyes),
      eyeAnimationName: eyeStyle?.animationName ?? null,
      eyeAnimationDuration: eyeStyle?.animationDuration ?? null,
      windowSize: { width: window.innerWidth, height: window.innerHeight }
    })
    const unsubscribe = window.api.onPetStatus((status) => {
      petDebug('status', { state: status.state, hasMessage: Boolean(status.message), candidateCount: status.candidates?.length ?? 0 })
      if (status.imageMatch) {
        enqueueImageMatch(status.imageMatch as NativeImageMatch)
        return
      }
      if (activeImageMatch.current) return
      setMode(status.state)
      announce(status.message, status.state === 'done' || status.state === 'unknown' || status.state === 'candidates')
      setCandidates((status.candidates ?? []) as Candidate[])
      if (status.state === 'done' || status.state === 'unknown') {
        setNativeImageMatch(null)
        setSelectedApplicationNo(null)
      }
    })
    const unsubscribeImageMatch = window.api.onPetImageMatch((match) => {
      enqueueImageMatch(match)
    })
    const onDragEnter = (event: DragEvent): void => {
      petDebug('dragenter', { types: Array.from(event.dataTransfer?.types ?? []) })
    }
    const onDragOver = (event: DragEvent): void => {
      event.preventDefault()
      event.stopPropagation()
      event.dataTransfer!.dropEffect = 'copy'
      if (!dragOverRef.current) {
        petDebug('dragover:first', { types: Array.from(event.dataTransfer?.types ?? []), effectAllowed: event.dataTransfer?.effectAllowed ?? null })
        dragOverRef.current = true
        setMode('dragover')
        announce('收到啦，松开手吧')
      }
    }
    const onDragLeave = (event: DragEvent): void => {
      petDebug('dragleave', { relatedTarget: event.relatedTarget === null ? null : 'present' })
      if (event.relatedTarget === null) {
        dragOverRef.current = false
        setMode('idle')
        setSpeaking(false)
      }
    }
    const onDrop = async (event: DragEvent): Promise<void> => {
      event.preventDefault()
      event.stopPropagation()
      dragOverRef.current = false
      petDebug('drop:start', { fileCount: event.dataTransfer?.files.length ?? 0, types: Array.from(event.dataTransfer?.types ?? []) })
      if (receivingTimer.current !== null) window.clearTimeout(receivingTimer.current)
      const files = Array.from(event.dataTransfer?.files ?? [])
      const paths = files.map((file) => {
        try {
          return window.api.getPathForFile(file)
        } catch {
          return ''
        }
      }).filter(Boolean)
      if (paths.length === 0) {
        const transfer = event.dataTransfer
        const uriValues = [
          transfer?.getData('text/uri-list') ?? '',
          transfer?.getData('text/plain') ?? ''
        ]
        for (const value of uriValues) {
          const uriPath = value.split(/\r?\n/).map(droppedPathFromUri).find(Boolean)
          if (uriPath) {
            paths.push(uriPath)
            break
          }
        }
      }
      if (paths.length === 0) {
        petDebug('drop:no-path')
        setMode('unknown')
        announce('嗯…我没有接到文件', true)
        return
      }
      setMode('receiving')
      announce('收到文件啦，我开始看一看…')
      petDebug('drop:path-resolved', { pathCount: paths.length })
      const visualStartedAt = performance.now()
      receivingTimer.current = window.setTimeout(() => {
        setMode((current) => current === 'receiving' ? 'working' : current)
        receivingTimer.current = null
      }, 900)
      let result
      try {
        result = await window.api.petDropFiles([paths[0]])
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        petDebug('drop:ipc-error', { message })
        setMode('unknown')
        announce(message.includes('未启用图片 AI 分析')
          ? '后台暂未开启图片识别功能，请联系管理员'
          : '处理文件时出错了，请稍后再试', true)
        return
      }
      const visualWait = Math.max(0, 900 - (performance.now() - visualStartedAt))
      if (visualWait > 0) await new Promise<void>((resolve) => window.setTimeout(resolve, visualWait))
      petDebug('drop:result', { state: result.state })
      if (receivingTimer.current !== null) {
        window.clearTimeout(receivingTimer.current)
        receivingTimer.current = null
      }
      if (result.imageMatch) {
        enqueueImageMatch(result.imageMatch as NativeImageMatch)
        if (activeImageMatch.current) setMode('candidates')
        return
      }
      if (activeImageMatch.current) {
        setMode('candidates')
        return
      }
      setMode(result.state)
      announce(result.message, result.state === 'done' || result.state === 'unknown' || result.state === 'candidates')
      setCandidates((result.candidates ?? []) as Candidate[])
    }
    window.addEventListener('dragenter', onDragEnter, true)
    window.addEventListener('dragover', onDragOver, true)
    window.addEventListener('dragleave', onDragLeave, true)
    window.addEventListener('drop', onDrop, true)
    return () => {
      window.removeEventListener('dragenter', onDragEnter, true)
      window.removeEventListener('dragover', onDragOver, true)
      window.removeEventListener('dragleave', onDragLeave, true)
      window.removeEventListener('drop', onDrop, true)
      unsubscribe()
      unsubscribeImageMatch()
      if (speakingTimer.current !== null) window.clearTimeout(speakingTimer.current)
      if (receivingTimer.current !== null) window.clearTimeout(receivingTimer.current)
    }
  }, [])

  useEffect(() => {
    let mounted = true
    let receivedEvent = false
    const apply = (value: unknown | null): void => {
      if (!mounted) return
      if (!value || typeof value !== 'object' || typeof (value as { kind?: unknown }).kind !== 'string') {
        committedLookupSelections.current = {}
        escortSelections.current = {}
        escortIndexCounter.current = { panelId: '', value: 0 }
        setBusinessPanel(null)
        setBusinessPanelVisible(false)
        return
      }
      const nextPanel = value as PetPanel
      if (nextPanel.kind === 'form') {
        if (escortIndexCounter.current.panelId !== nextPanel.id) {
          escortIndexCounter.current = { panelId: nextPanel.id, value: 0 }
          escortSelections.current = Object.fromEntries(nextPanel.fields.flatMap((field) => {
            const match = field.id.match(/^escort-(\d+)-name$/)
            if (!match || !/^\d+$/.test(String(field.value))) return []
            const phone = nextPanel.fields.find((item) => item.id === `escort-${match[1]}-phone`)
            return [[match[1], { id: String(field.value), phone: String(field.originalPhone ?? phone?.value ?? '') }]]
          }))
        }
        for (const section of nextPanel.sections ?? []) escortIndexCounter.current.value = Math.max(escortIndexCounter.current.value, Number(section.id.match(/^escort-(\d+)$/)?.[1] ?? 0))
        if (nextPanel.submitState === 'submitting' && nextPanel.submitMessage?.startsWith('填单完成')) {
          for (const [index, selection] of Object.entries(escortSelections.current)) {
            const phone = nextPanel.fields.find((field) => field.id === `escort-${index}-phone`)
            if (phone) selection.phone = String(phone.value ?? '')
          }
        }
      }
      setPanelResumed(false)
      if (nextPanel.kind === 'form') {
        committedLookupSelections.current = Object.fromEntries(['hospital', 'department'].flatMap((fieldId) => {
          const field = nextPanel.fields.find((item) => item.id === fieldId)
          return field ? [[fieldId, String(field.value)]] : []
        }))
      } else {
        committedLookupSelections.current = {}
      }
      setBusinessPanel(nextPanel)
      setBusinessPanelVisible(true)
    }
    const unsubscribe = window.api.onPetPanel((value) => { receivedEvent = true; apply(value) })
    const unsubscribeVisibility = window.api.onPetPanelVisibility((visible) => {
      if (!visible) setPanelResumed(true)
      setBusinessPanelVisible(visible)
    })
    void window.api.getPetPanel().then((value) => { if (!receivedEvent) apply(value) })
    return () => { mounted = false; unsubscribe(); unsubscribeVisibility() }
  }, [])

  useEffect(() => {
    const unsubscribeStatus = window.api.onPetMobileStatus(setMobileStatus)
    const unsubscribeReminder = window.api.onPetReminder((reminder) => {
      if (activeImageMatch.current) {
        deferredReminders.current.push(reminder)
        return
      }
      setMode('warning')
      announce(reminder, true)
    })
    return () => {
      unsubscribeStatus()
      unsubscribeReminder()
    }
  }, [])

  // Drag-over stays compact so the drop target does not move under the cursor.
  const businessMinimized = businessPanel?.kind === 'form' && businessPanel.id === minimizedPanelId
  const expanded = (businessPanelVisible && businessPanel !== null && !businessMinimized) || (mode !== 'idle' && mode !== 'dragover') || speaking || menuOpen || chatOpen

  const avatarState: PetVisualState = chatBusy && mode === 'idle' ? 'working' : mode === 'dragover'
    ? 'dragover'
    : mode === 'receiving'
      ? 'receiving'
      : mode === 'working'
        ? 'working'
        : mode === 'done'
          ? 'done'
          : mode === 'unknown' || mode === 'warning'
            ? 'unknown'
            : mode === 'candidates'
              ? 'candidates'
              : businessPanelVisible && businessPanel ? 'speaking' : speaking ? 'speaking' : 'idle'

  const panel: PetPanel | null = (mode === 'candidates' && nativeImageMatch !== null
    ? { kind: 'image-match', match: nativeImageMatch, selectedApplicationNo }
    : null) ?? (businessPanelVisible && !businessMinimized ? businessPanel : null) ?? (mode === 'candidates' && candidates.length > 0
    ? { kind: 'candidate-list', title: '请选择这张凭证对应的订单', items: candidates }
    : mode === 'unknown' || mode === 'warning'
      ? { kind: 'error', text: message }
      : mode === 'working' || mode === 'receiving'
        ? null
        : mode === 'done' || speaking
            ? { kind: 'speech', text: message }
            : null)

  const resolveAiEscort = (panelId: string, index: string, name: string, initialPhone: string): void => {
    void window.api.petOrderDictionary('escort', name).then((data: unknown) => {
      if (!Array.isArray(data)) return
      const matches = data.filter((item): item is { id: string | number; name: string; phone?: string } => Boolean(item && typeof item === 'object' && typeof item.name === 'string' && item.name.trim() === name.trim() && (typeof item.id === 'string' || typeof item.id === 'number')))
      if (matches.length !== 1) return
      const match = matches[0]
      setBusinessPanel((current) => {
        if (current?.kind !== 'form' || current.id !== panelId || current.submitState === 'submitting') return current
        const currentName = current.fields.find((field) => field.id === `escort-${index}-name`)
        const currentPhone = current.fields.find((field) => field.id === `escort-${index}-phone`)
        if (String(currentName?.value ?? '') !== name || String(currentPhone?.value ?? '') !== initialPhone) return current
        escortSelections.current[index] = { id: String(match.id), phone: String(match.phone ?? '') }
        return { ...current, fields: current.fields.map((field) => field.id === `escort-${index}-name`
          ? { ...field, value: String(match.id) }
          : field.id === `escort-${index}-phone` ? { ...field, value: String(match.phone ?? ''), suggestion: undefined, aiPrefill: false } : field) }
      })
    }).catch(() => {})
  }

  const changeBusinessField = (fieldId: string, value: string, selectedOption?: PetLookupOption): void => {
    if (businessPanel?.kind === 'form' && businessPanel.submitState === 'submitting') return
    if (fieldId === 'hospital' || fieldId === 'doctor' || fieldId === 'department' || fieldId === '__hospital_suggestion_group' || fieldId.startsWith('__hospital_suggestion:')) {
      const id = businessPanel?.kind === 'form' ? businessPanel.id : ''
      if (specialPriceEdited.current.panelId !== id) specialPriceEdited.current = { panelId: id, fields: new Set() }
      if (fieldId === '__hospital_suggestion_group') { specialPriceEdited.current.fields.add('hospital'); specialPriceEdited.current.fields.add('department'); specialPriceEdited.current.fields.add('doctor') }
      else specialPriceEdited.current.fields.add(fieldId.replace('__hospital_suggestion:', ''))
    }
    if (fieldId.startsWith('__escort_suggestion:')) {
      const suggestionIndex = fieldId.slice('__escort_suggestion:'.length)
      if (!/^\d+$/.test(suggestionIndex) || !value) return
      if (businessPanel?.kind !== 'form' || !businessPanel.sections) return
      const sourceValue = (key: string) => String(businessPanel.fields.find((field) => field.id === `unmatched-ai-${suggestionIndex}-${key}`)?.value ?? '')
      const suggestedName = sourceValue('name').trim()
      const suggestedPhone = sourceValue('phone')
      const nextIndex = value === 'new' ? Math.max(escortIndexCounter.current.value, ...businessPanel.sections.map((section) => Number(section.id.match(/^escort-(\d+)$/)?.[1] ?? 0))) + 1 : 0
      const targetIndex = value === 'new' ? String(nextIndex) : value.match(/^escort-(\d+)$/)?.[1]
      if (targetIndex && businessPanel?.kind === 'form') {
        const currentName = String(businessPanel.fields.find((field) => field.id === `${value}-name`)?.value ?? '').trim()
        if (suggestedName && suggestedName !== currentName) delete escortSelections.current[targetIndex]
      }
      setBusinessPanel((current) => {
        if (current?.kind !== 'form' || !current.sections) return current
        const source = (key: string) => String(current.fields.find((field) => field.id === `unmatched-ai-${suggestionIndex}-${key}`)?.value ?? '')
        const values = { date: source('date'), name: source('name'), phone: source('phone') }
        let target = value
        let sections = current.sections
        let fields = current.fields.filter((field) => !field.id.startsWith(`unmatched-ai-${suggestionIndex}-`))
        if (value === 'new') {
          const index = nextIndex
          escortIndexCounter.current.value = index
          target = `escort-${index}`
          sections = [...sections, { id: target, title: `陪诊服务 ${index}`, fieldIds: [`${target}-date`, `${target}-name`, `${target}-phone`], repeatable: true }]
          fields = [...fields,
            { id: `${target}-date`, label: '服务日期/时间', type: 'datetime-local', value: values.date, placeholder: '请选择服务日期/时间', aiPrefill: Boolean(values.date) },
            { id: `${target}-name`, label: '陪诊人', type: 'text', value: values.name, placeholder: '请输入陪诊人', aiPrefill: Boolean(values.name) },
            { id: `${target}-phone`, label: '陪诊电话', type: 'text', value: values.phone, placeholder: '请输入陪诊电话', aiPrefill: Boolean(values.phone) }]
        } else {
          if (!sections.some((section) => section.repeatable && section.id === target)) return current
          const oldName = String(current.fields.find((field) => field.id === `${target}-name`)?.value ?? '').trim()
          const nameChanged = Boolean(values.name.trim() && values.name.trim() !== oldName)
          fields = fields.map((field) => {
            const key = field.id.startsWith(`${target}-`) ? field.id.slice(target.length + 1) as keyof typeof values : undefined
            if (key === 'phone' && nameChanged && !values.phone) return { ...field, value: '', suggestion: undefined, aiPrefill: false }
            if (!key || !(key in values) || !values[key]) return field
            return { ...field, value: values[key], suggestion: undefined, aiPrefill: true }
          })
        }
        return { ...current, fields, sections }
      })
      if (targetIndex && suggestedName && businessPanel.id) resolveAiEscort(businessPanel.id, targetIndex, suggestedName, suggestedPhone)
      return
    }
    if (fieldId.startsWith('__escort_name_suggestion:')) {
      const nameField = fieldId.slice('__escort_name_suggestion:'.length)
      const index = nameField.match(/^escort-(\d+)-name$/)?.[1]
      if (!index || businessPanel?.kind !== 'form') return
      const phone = String(businessPanel.fields.find((field) => field.id === `escort-${index}-phone`)?.suggestion ?? '')
      delete escortSelections.current[index]
      setBusinessPanel((current) => current?.kind !== 'form' ? current : { ...current, fields: current.fields.map((field) => field.id === nameField
        ? { ...field, value, suggestion: undefined, aiPrefill: true }
        : field.id === `escort-${index}-phone` ? { ...field, value: phone, suggestion: undefined, aiPrefill: Boolean(phone) } : field) })
      resolveAiEscort(businessPanel.id, index, value, phone)
      return
    }
    if (fieldId.startsWith('__hospital_suggestion:')) {
      const target = fieldId.slice('__hospital_suggestion:'.length)
      if (!['hospital', 'hospitalAddress', 'department', 'doctor'].includes(target)) return
      delete committedLookupSelections.current[target]
      setBusinessPanel((current) => current?.kind !== 'form' ? current : { ...current, fields: applyHospitalSuggestion(current.fields, target, value) })
      return
    }
    if (fieldId === '__hospital_suggestion_group') {
      committedLookupSelections.current = {}
      setBusinessPanel((current) => current?.kind !== 'form' ? current : {
        ...current, fields: current.fields.map((field) => ['hospital', 'hospitalAddress', 'department', 'doctor'].includes(field.id)
          ? { ...field, value: field.suggestion ?? '', suggestion: undefined, aiPrefill: Boolean(field.suggestion), hint: undefined }
          : field)
      })
      return
    }
    if (fieldId.startsWith('master:')) {
      setBusinessPanel((current) => {
        if (current?.kind !== 'form' || !current.confirmation) return current
        const match = current.confirmation.review.find((item) => item.fields.some((field) => `master:${item.key}:${field.id}` === fieldId))
        if (!match) return current
        const changedId = fieldId.slice(`master:${match.key}:`.length)
        return { ...current, confirmation: { ...current.confirmation, review: current.confirmation.review.map((item) => item.key !== match.key ? item : {
          ...item, fields: item.fields.map((field) => ({ ...field,
            value: field.id === changedId ? value :
              (changedId === 'province' && field.id === 'city') || (changedId === 'internalOne' && field.id === 'internalTwo') ? '' : field.value
          }))
        }) } }
      })
      return
    }
    const escortName = fieldId.match(/^escort-(\d+)-name$/)
    if (escortName) {
      if (selectedOption) escortSelections.current[escortName[1]] = { id: selectedOption.id, phone: selectedOption.phone ?? '' }
      else if (escortSelections.current[escortName[1]]?.id !== value) delete escortSelections.current[escortName[1]]
    }
    const currentValue = businessPanel?.kind === 'form'
      ? String(businessPanel.fields.find((field) => field.id === fieldId)?.value ?? '')
      : ''
    let resetFields: string[] = []
    if (selectedOption && (fieldId === 'hospital' || fieldId === 'department')) {
      const previousSelection = committedLookupSelections.current[fieldId] ?? currentValue
      const sameSelection = previousSelection === selectedOption.id || previousSelection === selectedOption.name ||
        currentValue === selectedOption.id || currentValue === selectedOption.name
      if (!sameSelection) resetFields = fieldId === 'hospital' ? ['hospitalAddress', 'department', 'doctor'] : ['doctor']
      committedLookupSelections.current[fieldId] = selectedOption.id
    } else if (!selectedOption && (fieldId === 'hospital' || fieldId === 'department') && value !== currentValue) {
      resetFields = fieldId === 'hospital' ? ['hospitalAddress', 'department', 'doctor'] : ['doctor']
      delete committedLookupSelections.current[fieldId]
    }
    for (const resetField of resetFields) specialPriceEdited.current.fields.add(resetField)
    setBusinessPanel((current) => {
      if (current?.kind !== 'form') return current
      const reset = new Set(resetFields)
      const nameChanged = escortName && value !== String(current.fields.find((field) => field.id === fieldId)?.value ?? '')
      const currentRequest = current.fields.find((field) => field.id === 'requestTime')?.value
      const currentResponse = current.fields.find((field) => field.id === 'responseTime')?.value
      const mirrorResponse = fieldId === 'requestTime' && (!currentResponse || currentResponse === currentRequest)
      const previousStatus = String(current.fields.find((field) => field.id === 'orderStatus')?.value ?? '')
      const serviceField = current.fields.find((field) => field.id === 'channelService')
      const service = fieldId === 'channelService' ? value : String(serviceField?.value ?? '')
      const price = serviceField?.options?.find((option) => option.value === service)?.price ?? ''
      const currentEditable = String(current.fields.find((field) => field.id === 'amountChanged')?.value ?? 'false') === 'true'
      const { amount: nextAmount, editable, cancelled, missingPrice } = orderAmountChange({ fieldId, value, previousStatus, selectedService: service, originalService: current.originalService ?? '', originalAmount: current.originalAmount ?? '', originalStatus: current.originalStatus ?? '', servicePrice: price, editable: currentEditable })
      const editedPhoneIndex = fieldId.match(/^escort-(\d+)-phone$/)?.[1]
      const editedPhonePerson = editedPhoneIndex ? escortSelections.current[editedPhoneIndex]?.id : undefined
      return { ...current, fields: current.fields.map((field) => {
        if (nameChanged && field.id === `escort-${escortName[1]}-phone`) return { ...field, value: selectedOption?.phone ?? '', suggestion: undefined, aiPrefill: false }
        const phoneIndex = field.id.match(/^escort-(\d+)-phone$/)?.[1]
        if (editedPhonePerson && phoneIndex && escortSelections.current[phoneIndex]?.id === editedPhonePerson) return { ...field, value, aiPrefill: false, suggestion: field.suggestion === value ? undefined : field.suggestion }
        if (field.id === 'bd' && fieldId === 'bookingChannelType') return { ...field, value: value === '3' ? '无' : ['1', '2'].includes(value) ? (field.value === '无' ? '' : field.value) : '', readOnly: !['1', '2'].includes(value) }
        if (field.id === 'orderAmount') return { ...field, value: fieldId === 'orderAmount' ? value : nextAmount ?? String(field.value), readOnly: !editable, error: missingPrice ? '未找到服务项目价格，请核对金额' : fieldId === 'orderAmount' || nextAmount !== undefined ? undefined : field.error }
        if (field.id === 'amountChanged') return { ...field, value: String(editable), readOnly: cancelled }
        if (field.id === fieldId || (mirrorResponse && field.id === 'responseTime')) return { ...field, value, displayFallback: undefined, aiPrefill: false, hint: undefined, suggestion: ['hospital', 'hospitalAddress', 'department', 'doctor'].includes(field.id) ? field.suggestion : field.suggestion === value ? undefined : field.suggestion }
        return reset.has(field.id) ? { ...field, value: '', displayFallback: undefined, hint: undefined, aiPrefill: false } : field
      }) }
    })
  }

  const pricePanel = businessPanel?.kind === 'form' && businessPanel.id.startsWith('order-ai:') ? businessPanel : null
  const pricePanelId = pricePanel?.id ?? ''
  const priceField = (id: string): string => String(pricePanel?.fields.find((field) => field.id === id)?.value ?? '')
  const priceOrderNo = priceField('orderNo'), priceHospital = priceField('hospital'), priceDoctor = priceField('doctor'), priceProduct = priceField('channelService')
  const fallbackHospital = pricePanel?.specialPriceFallback?.hospital ?? '', fallbackDoctor = pricePanel?.specialPriceFallback?.doctor ?? ''
  const fallbackPending = pricePanel?.specialPriceFallback?.pending ?? false
  useEffect(() => {
    if (specialPriceEdited.current.panelId !== pricePanelId) specialPriceEdited.current = { panelId: pricePanelId, fields: new Set() }
    setSpecialIntent({ panelId: pricePanelId, hospital: '', doctor: '', pending: fallbackPending })
    setSpecialPriceText('')
  }, [pricePanelId])
  useEffect(() => {
    if (!pricePanelId || !priceOrderNo) return
    let active = true
    let timer: number | undefined
    const run = async (): Promise<void> => {
      const edited = specialPriceEdited.current.panelId === pricePanelId ? specialPriceEdited.current.fields : new Set<string>()
      const hospital = priceHospital || (!edited.has('hospital') ? fallbackHospital || (specialIntent.panelId === pricePanelId ? specialIntent.hospital : '') : '')
      const doctor = priceDoctor || (!edited.has('doctor') ? fallbackDoctor || (specialIntent.panelId === pricePanelId ? specialIntent.doctor : '') : '')
      try {
        const data = await window.api.petOrderDictionary('special-price', JSON.stringify({ orderNo: priceOrderNo, hospital, doctor, product: priceProduct })) as { state?: string; type?: string; price?: string; intention?: { hospital?: string; doctor?: string; department?: string; status?: string; matches?: Record<string, { id: string; name: string } | null> } }
        if (!active) return
        const labels: Record<string, string> = { outpatient: '门诊特殊报价', inpatient: '住院特殊报价', check: '检查加急特殊报价' }
        setSpecialPriceText(data.state === 'found' && data.type && data.price ? `${labels[data.type]}（${data.price}元）` : data.state === 'ambiguous' ? '特殊报价待核实' : '')
        const intent = data.intention
        if (intent?.status === 'done') setBusinessPanel((current) => {
          if (current?.kind !== 'form' || current.id !== pricePanelId || current.submitState === 'submitting') return current
          const touched = specialPriceEdited.current.panelId === pricePanelId ? specialPriceEdited.current.fields : new Set<string>()
          const existingHospital = String(current.fields.find(field => field.id === 'hospital')?.value ?? '')
          const existingDepartment = String(current.fields.find(field => field.id === 'department')?.value ?? '')
          const expectedHospital = intent.matches?.hospital
          const expectedDepartment = intent.matches?.department
          const hospitalCompatible = !existingHospital || [expectedHospital?.id, expectedHospital?.name, intent.hospital].includes(existingHospital)
          const departmentCompatible = !existingDepartment || [expectedDepartment?.id, expectedDepartment?.name, intent.department].includes(existingDepartment)
          let changed = false
          const fields = current.fields.map((field) => {
            if (!['hospital', 'department', 'doctor'].includes(field.id) || field.value || field.suggestion || touched.has(field.id)) return field
            if (field.id !== 'hospital' && !hospitalCompatible || field.id === 'doctor' && !departmentCompatible) return field
            const value = intent.matches?.[field.id]?.id || intent[field.id as 'hospital' | 'department' | 'doctor'] || ''
            if (!value) return field
            changed = true
            return { ...field, value, hint: '泰康意向' }
          })
          return changed ? { ...current, fields } : current
        })
        if (intent && (intent.hospital !== specialIntent.hospital || intent.doctor !== specialIntent.doctor || (intent.status === 'pending' || intent.status === 'processing') !== specialIntent.pending || specialIntent.panelId !== pricePanelId)) setSpecialIntent({ panelId: pricePanelId, hospital: intent.hospital ?? '', doctor: intent.doctor ?? '', pending: intent.status === 'pending' || intent.status === 'processing' })
        if (intent?.status === 'pending' || intent?.status === 'processing') timer = window.setTimeout(() => void run(), 5000)
      } catch { if (active) setSpecialPriceText('特殊报价查询失败') }
    }
    setSpecialPriceText('')
    void run()
    return () => { active = false; if (timer) window.clearTimeout(timer) }
  }, [pricePanelId, priceOrderNo, priceHospital, priceDoctor, priceProduct, fallbackHospital, fallbackDoctor, specialIntent])

  const lookupOrderDictionary = useCallback(async (kind: import('./PetBubble').PetLookupKind, query: string, parent: { hospitalId?: string; departmentId?: string; currentId?: string }): Promise<import('./PetBubble').PetLookupOption[]> => {
    const records = (value: unknown): Array<{ id: string; name: string; phone?: string }> => Array.isArray(value) ? value.flatMap((item) => {
      if (!item || typeof item !== 'object') return []
      const option = item as Record<string, unknown>
      if (typeof option.id !== 'string' && typeof option.id !== 'number') return []
      const id = String(option.id)
      const name = typeof option.name === 'string' ? option.name : id
      const phone = typeof option.phone === 'string' ? option.phone : undefined
      return [{ id, name, phone }]
    }) : []
    let hospitalId = parent.hospitalId ?? ''
    if (['address', 'department', 'doctor'].includes(kind) && hospitalId && !/^\d{4}$/.test(hospitalId)) {
      const matches = records(await window.api.petOrderDictionary('hospital', hospitalId))
      hospitalId = matches.find((item) => item.name === hospitalId || item.id === hospitalId)?.id ?? hospitalId
    }
    let departmentId = parent.departmentId ?? ''
    if (kind === 'doctor' && departmentId && !/^\d{8}$/.test(departmentId)) {
      const matches = records(await window.api.petOrderDictionary('department', departmentId, { hospitalId }))
      departmentId = matches.find((item) => item.name === departmentId || item.id === departmentId)?.id ?? departmentId
    }
    return records(await window.api.petOrderDictionary(kind, query, { hospitalId, departmentId, currentId: parent.currentId }))
  }, [])

  const addBusinessEscortRecord = (): void => {
    setBusinessPanel((current) => {
      if (current?.kind !== 'form' || !current.sections) return current
      const nextIndex = current.sections.reduce((maximum, section) => {
        const match = section.id.match(/^escort-(\d+)$/)
        return match ? Math.max(maximum, Number(match[1])) : maximum
      }, escortIndexCounter.current.value) + 1
      escortIndexCounter.current.value = nextIndex
      const prefix = `escort-${nextIndex}`
      return {
        ...current,
        fields: [...current.fields,
          { id: `${prefix}-date`, label: '服务日期/时间', type: 'datetime-local', value: '', placeholder: '请选择服务日期/时间' },
          { id: `${prefix}-name`, label: '陪诊人', type: 'text', value: '', placeholder: '请输入陪诊人' },
          { id: `${prefix}-phone`, label: '陪诊电话', type: 'text', value: '', placeholder: '请输入陪诊电话' }
        ],
        sections: [...current.sections, { id: prefix, title: `陪诊服务 ${nextIndex}`, fieldIds: [`${prefix}-date`, `${prefix}-name`, `${prefix}-phone`], repeatable: true }]
      }
    })
  }

  const removeBusinessEscortRecord = (sectionId: string): void => {
    setBusinessPanel((current) => {
      if (current?.kind !== 'form' || !current.sections) return current
      const section = current.sections.find((item) => item.id === sectionId && item.repeatable)
      if (!section) return current
      const removedIndex = sectionId.match(/^escort-(\d+)$/)?.[1]
      if (removedIndex) delete escortSelections.current[removedIndex]
      const removed = new Set(section.fieldIds)
      const sections = current.sections.filter((item) => item.id !== sectionId)
      const fields = current.fields.filter((field) => !removed.has(field.id))
      if (!sections.some((item) => item.repeatable)) {
        const index = ++escortIndexCounter.current.value
        const prefix = `escort-${index}`
        fields.push({ id: `${prefix}-date`, label: '服务日期/时间', type: 'datetime-local', value: '', placeholder: '请选择服务日期/时间' }, { id: `${prefix}-name`, label: '陪诊人', type: 'text', value: '', placeholder: '请输入陪诊人' }, { id: `${prefix}-phone`, label: '陪诊电话', type: 'text', value: '', placeholder: '请输入陪诊电话' })
        sections.push({ id: prefix, title: `陪诊服务 ${index}`, fieldIds: [`${prefix}-date`, `${prefix}-name`, `${prefix}-phone`], repeatable: true })
      }
      return { ...current, sections, fields }
    })
  }

  const businessAction = (actionId: string): void => {
    if (!businessPanel || !('id' in businessPanel) || typeof businessPanel.id !== 'string') return
    const fields = businessPanel.kind === 'form'
      ? Object.fromEntries([...businessPanel.fields.map((field) => [field.id, field.value]),
        ...Object.entries(escortSelections.current).flatMap(([index, selection]) => [[`escort-${index}-expected-id`, selection.id], [`escort-${index}-expected-phone`, selection.phone]]),
        ...(businessPanel.confirmation?.review.flatMap((item) => item.fields.map((field) => [`master:${item.key}:${field.id}`, field.value])) ?? [])])
      : undefined
    window.api.sendPetPanelAction({ panelId: businessPanel.id, actionId, fields })
  }

  const selectCandidate = (orderId: number): void => {
    setMode('working')
    announce('好，我保存到这个订单…')
    void window.api.petSelectOrder(orderId).then((result) => {
      setMode(result.state)
      announce(result.message, result.state === 'done' || result.state === 'unknown' || result.state === 'candidates')
      setCandidates((result.candidates ?? []) as Candidate[])
    }).catch((error: unknown) => {
      setMode('unknown')
      announce(error instanceof Error ? error.message : '订单保存失败了', true)
    })
  }

  const selectImageApplication = (applicationNo: string): void => {
    setSelectedApplicationNo(applicationNo)
  }

  const resolveImageOrder = (applicationNo: string, orderId: number | null, manualSelection = false): void => {
    const match = nativeImageMatch
    if (!match) return
    setImageMatchError(null)
    if (match.source === 'drop') {
      if (orderId === null) {
        setSelectedApplicationNo(applicationNo)
        announce('申领号已选好，请再确认具体订单；图片暂未上传。')
        return
      }
      setMode('working')
      announce('正在把图片保存到你选定的订单…')
      void window.api.petSelectOrder(orderId, applicationNo, manualSelection).then((result) => {
        setMode(result.state)
        announce(result.message, true)
        finishImageMatch()
      }).catch((error: unknown) => {
        setMode('candidates')
        setImageMatchError(error instanceof Error ? error.message : '图片保存失败')
      })
      return
    }
    if (match.attachmentId === undefined) return
    setMode('working')
    announce('正在保存匹配结果…')
    void window.api.resolveNativeImageMatch({ attachmentId: match.attachmentId, applicationNo, orderId, manualSelection }).then((result) => {
      setMode('done')
      announce(result.message, true)
      finishImageMatch()
    }).catch((error: unknown) => {
      setMode('candidates')
      setImageMatchError(error instanceof Error ? error.message : '保存匹配结果失败')
    })
  }

  const discardImageMatch = (): void => {
    const match = nativeImageMatch
    if (!match) return
    setImageMatchError(null)
    const dismiss = match.source === 'drop' ? window.api.petDiscardPendingImage()
      : match.attachmentId !== undefined ? window.api.dismissNativeImageMatch(match.attachmentId)
        : Promise.reject(new Error('图片编号缺失'))
    void dismiss.then(() => {
      setMode('idle')
      announce('已放弃关联，图片和识别记录会保留。')
      finishImageMatch()
    }).catch((error: unknown) => {
      setMode('candidates')
      setImageMatchError(error instanceof Error ? error.message : '保存结果失败')
    })
  }

  const pickOtherImageOrder = (): void => {
    setImageMatchError(null)
    void window.api.petPickOtherOrder().then((selection) => {
      if (selection) resolveImageOrder(selection.applicationNo, selection.orderId, true)
    }).catch((error: unknown) => setImageMatchError(error instanceof Error ? error.message : '无法打开订单列表'))
  }

  useEffect(() => {
    void window.api.setPetExpanded(expanded).then((layout) => {
      setBubbleSide(layout.bubbleSide)
    })
  }, [expanded])

  useEffect(() => {
    if (chatOpen) void window.api.setPetBubbleSize(chatMaximized ? { width: 10000, height: 10000 } : { width: 560, height: 615 }).then((layout) => setBubbleSide(layout.bubbleSide))
  }, [chatOpen, chatMaximized])

  useEffect(() => {
    if (mode !== 'done' && mode !== 'unknown' && mode !== 'warning') return
    const timer = window.setTimeout(() => setMode('idle'), 4000)
    return () => window.clearTimeout(timer)
  }, [mode])

  const resizeBubble = useCallback((size: { width: number; height: number }): void => {
    void window.api.setPetBubbleSize(size).then((layout) => setBubbleSide(layout.bubbleSide))
  }, [])

  const mobileStatusTitle = mobileStatus.state === 'online'
    ? `移动端最近有心跳${mobileStatus.lastSeenAt ? `：${new Date(mobileStatus.lastSeenAt).toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai' })}` : ''}`
    : mobileStatus.state === 'stale'
      ? `移动端心跳已过期${mobileStatus.lastSeenAt ? `，最后时间：${new Date(mobileStatus.lastSeenAt).toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai' })}` : ''}`
      : '暂时无法确认移动端状态'

  useEffect(() => {
    let moveFrame: number | null = null
    let pendingMove: { x: number; y: number } | null = null
    const flushMove = (): void => {
      moveFrame = null
      if (!pendingMove) return
      window.api.movePet(pendingMove.x, pendingMove.y)
      pendingMove = null
    }
    const onMouseMove = (event: MouseEvent): void => {
      const drag = petDragRef.current
      if (!drag || event.buttons === 0) return
      if (Math.abs(event.screenX - drag.startX) + Math.abs(event.screenY - drag.startY) > 4) petWasDragged.current = true
      pendingMove = { x: Math.round(drag.windowX + event.screenX - drag.startX), y: Math.round(drag.windowY + event.screenY - drag.startY) }
      if (moveFrame === null) moveFrame = window.requestAnimationFrame(flushMove)
    }
    const onMouseUp = (event: MouseEvent): void => {
      if (petDragRef.current) {
        if (moveFrame !== null) window.cancelAnimationFrame(moveFrame)
        flushMove()
        petDebug('mouseup', { screenX: event.screenX, screenY: event.screenY })
        petDragRef.current = null
        void window.api.setPetExpanded(expanded).then((layout) => setBubbleSide(layout.bubbleSide))
      }
    }
    window.addEventListener('mousemove', onMouseMove)
    window.addEventListener('mouseup', onMouseUp)
    return () => {
      if (moveFrame !== null) window.cancelAnimationFrame(moveFrame)
      window.removeEventListener('mousemove', onMouseMove)
      window.removeEventListener('mouseup', onMouseUp)
    }
  }, [expanded])

  const startPetDrag = async (event: React.MouseEvent<HTMLElement>): Promise<void> => {
    if (event.button !== 0) return
    petWasDragged.current = false
    petDebug('mousedown', { screenX: event.screenX, screenY: event.screenY })
    event.preventDefault()
    const bounds = await window.api.getPetBounds()
    if (!bounds) {
      petDebug('mousedown:no-bounds')
      return
    }
    petDebug('mousedown:ready', { windowX: bounds.x, windowY: bounds.y })
    petDragRef.current = {
      startX: event.screenX,
      startY: event.screenY,
      windowX: bounds.x,
      windowY: bounds.y
    }
  }

  return (
    <main className={`pet-shell pet-${mode} pet-bubble-${bubbleSide} ${expanded ? 'pet-expanded' : 'pet-idle'} ${speaking ? 'pet-speaking' : ''}`}>
      <div
        className="pet-character"
        onMouseEnter={() => { setCharacterHovered(true); if (menuTimer.current !== null) window.clearTimeout(menuTimer.current); setMenuOpen(true) }}
        onMouseLeave={() => { setCharacterHovered(false); menuTimer.current = window.setTimeout(() => setMenuOpen(false), 350) }}
        onMouseDown={(event) => { void startPetDrag(event) }}
        onClick={() => { if (!petWasDragged.current && businessPanelVisible && businessMinimized) { setMinimizedPanelId(null); setPanelResumed(true) } }}
      >
        <PetAvatar state={avatarState} hovered={characterHovered} />
        {mobileStatus.state !== 'unknown' && <span className={`pet-mobile-status pet-mobile-status--${mobileStatus.state}`} title={mobileStatusTitle} aria-label={mobileStatusTitle} />}
      </div>
      {menuOpen && <nav className="pet-menu" aria-label="精灵菜单" onMouseEnter={() => { if (menuTimer.current !== null) window.clearTimeout(menuTimer.current) }} onMouseLeave={() => { menuTimer.current = window.setTimeout(() => setMenuOpen(false), 350) }}>
        <button type="button" aria-label="知识库问答" title="知识库问答" onClick={() => { setChatOpen(true); setMenuOpen(false) }}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 6c-2.3-1.7-5.3-1.9-8-1v12c2.7-.9 5.7-.7 8 1 2.3-1.7 5.3-1.9 8-1V5c-2.7-.9-5.7-.7-8 1Zm0 0v12"/><path d="M6.5 8h3M6.5 11h3M14.5 8h3M14.5 11h3"/></svg></button>
        <button type="button" aria-label="HuanYuBuddy 敬请期待" data-tooltip="HuanYuBuddy 敬请期待" aria-disabled="true"><svg className="buddy-icon" viewBox="0 0 24 24" aria-hidden="true"><path fill="#f13a2c" d="M5 4h4V2h4v2h5v2h3v11h-3v3h-4v2h-4v-2H6v-3H3V7h2z"/><path fill="#ffa338" d="M7 5h4V3h3v2h4v3H7zM4 9h3v6H4zM18 8h3v7h-3z"/><rect x="6" y="8" width="13" height="9" rx="2.5" fill="#fffaf2"/><path d="M10 11v3M15 11v3" fill="none" stroke="#54261e" strokeWidth="1.8" strokeLinecap="round"/><path d="M19 3v4M17 5h4" fill="none" stroke="#f23d2c" strokeWidth="2" strokeLinecap="round"/></svg><span className="buddy-tooltip" role="tooltip">HuanYuBuddy 敬请期待</span></button>
      </nav>}
      {<div className={`pet-chat${chatMaximized ? " pet-chat--maximized" : ""}`} style={{ display: chatOpen && !panel ? undefined : 'none' }}><PetKnowledgeChat onClose={() => { setChatOpen(false); setChatMaximized(false) }} active={chatOpen && !panel} onBusyChange={setChatBusy} maximized={chatMaximized} onToggleMaximize={() => setChatMaximized(value => !value)} /></div>}
      {expanded && panel !== null && <PetBubble
        panel={panel.kind === 'form' && panel.id === pricePanelId ? { ...panel, specialPriceText } : panel}
        onMinimize={panel === businessPanel && panel.kind === 'form' ? () => setMinimizedPanelId(panel.id) : undefined}
        onDragStart={(event) => { void startPetDrag(event) }}
        onClose={() => { if (panel === businessPanel && businessPanelVisible && businessPanel) void window.api.hidePetPanel(); setMode('idle'); setSpeaking(false) }}
        skipEntranceAnimation={panelResumed && panel === businessPanel}
        onSelectCandidate={selectCandidate}
        onSelectApplication={selectImageApplication}
        onResolveImageOrder={resolveImageOrder}
        onDiscardImageMatch={discardImageMatch}
        onPickOtherImageOrder={pickOtherImageOrder}
        imageMatchError={imageMatchError}
        onFieldChange={changeBusinessField}
        onLookup={lookupOrderDictionary}
        onAction={businessAction}
        onSizeChange={resizeBubble}
        onAddEscortRecord={addBusinessEscortRecord}
        onRemoveEscortRecord={removeBusinessEscortRecord}
      />}
    </main>
  )
}

createRoot(document.getElementById('pet-root')!).render(
  <StrictMode>{new URLSearchParams(window.location.search).has('orderPicker') ? <OrderPicker /> : <Pet />}</StrictMode>
)
