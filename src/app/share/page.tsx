'use client'

import { useEffect, useRef, useState } from 'react'
import { toast } from '@/components/Toaster'
import Image from 'next/image'
import { useRouter } from 'next/navigation'
import Sidebar from '@/components/Sidebar'
import { WANT_VERSION } from '@/components/SWRegister'
import { supabase, HIDDEN_STATUSES } from '@/lib/supabase'
import { useAuth, canEdit } from '@/lib/auth-context'
import WithdrawalFields, { PasteTextButton, appendText, EMPTY_INFO, type WithdrawalInfo } from '@/components/WithdrawalFields'
import { notifySafeText } from '@/lib/withdrawal-parse'
import { notifyOthers, notifyDM, notifyRoom } from '@/lib/notify'
import { compressImage, makeThumbnail, hashFile, isCompressibleImage, mediaUploadName } from '@/lib/image'
import PdfPreview from '@/components/PdfPreview'
import { normalizePdfTitle } from '@/lib/pdf'
import { SECURE_PREFIX } from '@/lib/media'

const CATEGORY_LIST = ['공사전사진', '시공사진', '마감사진', '도면', '3D', '미팅내용', '고객요청', '기타']

type Proj = { id: string; name: string; status?: string | null }
type Dest = 'project' | 'receipt' | 'withdrawal' | 'chat'

async function readSharedFiles(): Promise<File[]> {
  if (typeof caches === 'undefined') return []
  const cache = await caches.open('shared-media')
  const countRes = await cache.match('/__shared/count')
  const count = countRes ? parseInt(await countRes.text(), 10) : 0
  const files: File[] = []
  for (let i = 0; i < count; i++) {
    const res = await cache.match('/__shared/' + i)
    if (!res) continue
    const blob = await res.blob()
    const name = decodeURIComponent(res.headers.get('x-filename') || 'file' + i)
    files.push(new File([blob], name, { type: blob.type }))
  }
  return files
}

// 서비스워커가 남긴 공유 결과 — 받았지만 못 읽은 경우를 안내하기 위함
type ShareMeta = {
  received: number
  saved: number
  error?: string
  detail?: { name?: string; type?: string; size?: number }[]
  fields?: { key: string; kind: string; type?: string; size?: number; length?: number }[]
  attemptedAt?: number
  source?: string
}
// 지금 기대하는 서비스워커 버전 — SWRegister 한 곳에서만 관리 (sw.js 버전을 올리면 거기만 같이 올리면 됨)
const SW_WANT = WANT_VERSION

// 앱을 띄운 브라우저 — 삼성 인터넷으로 설치한 앱은 공유 시 사진 파일이 넘어오지 않는다
function browserInfo(): { label: string; samsung: boolean } {
  if (typeof navigator === 'undefined') return { label: '?', samsung: false }
  const ua = navigator.userAgent
  const sm = ua.match(/SamsungBrowser\/([\d.]+)/)
  if (sm) return { label: '삼성 인터넷 ' + sm[1], samsung: true }
  const cm = ua.match(/Chrome\/([\d.]+)/)
  if (cm) return { label: '크롬 ' + cm[1], samsung: false }
  return { label: ua.slice(0, 60), samsung: false }
}

async function readSharedMeta(): Promise<ShareMeta | null> {
  if (typeof caches === 'undefined') return null
  try {
    const cache = await caches.open('shared-media')
    const res = await cache.match('/__shared/meta')
    return res ? await res.json() : null
  } catch { return null }
}

// 지금 동작 중인 서비스워커 버전 (공유를 처리하는 부품 — 옛 버전이면 공유가 안 될 수 있음)
async function getSwVersion(): Promise<string> {
  try {
    if (typeof navigator === 'undefined' || !navigator.serviceWorker) return '미지원'
    const reg = await navigator.serviceWorker.getRegistration()
    const sw = reg?.active
    if (!sw) return '설치 안 됨'
    return await new Promise<string>(resolve => {
      const ch = new MessageChannel()
      const t = setTimeout(() => resolve('옛 버전'), 1500) // 옛 SW는 버전 질문에 답하지 못함
      ch.port1.onmessage = e => { clearTimeout(t); resolve((e.data && e.data.version) || '?') }
      sw.postMessage({ type: 'version' }, [ch.port2])
    })
  } catch { return '확인 실패' }
}

async function readSharedText(): Promise<string> {
  if (typeof caches === 'undefined') return ''
  const cache = await caches.open('shared-media')
  const res = await cache.match('/__shared/text')
  return res ? (await res.text()).trim() : ''
}

// 서비스워커가 못 가로채 서버(/share-target)가 대신 받은 경우 — ?inbox=<묶음> 으로 넘어온다.
// 서버 보관함에서 파일을 내려받아 메모리에 올린 뒤 보관본은 바로 지운다.
async function readServerInbox(): Promise<{ files: File[]; text: string; meta: ShareMeta } | null> {
  if (typeof window === 'undefined') return null
  const qs = new URLSearchParams(window.location.search)
  if (qs.get('shareMethod') === 'GET') {
    return { files: [], text: '', meta: { received: 0, saved: 0, source: 'GET', attemptedAt: Date.now(), error: '설치된 앱이 사진 파일용 POST 대신 GET으로 열렸어요. Chrome에서 JM관리 앱을 다시 설치한 뒤 공유해 주세요.' } }
  }
  const inboxErr = qs.get('inboxError')
  if (inboxErr) return { files: [], text: '', meta: { received: 0, saved: 0, error: '서버 수신: ' + inboxErr } }
  const id = qs.get('inbox')
  if (!id) return null
  try {
    const res = await fetch('/api/share-inbox?id=' + encodeURIComponent(id))
    const j = await res.json()
    if (!res.ok) return { files: [], text: '', meta: { received: 0, saved: 0, error: j.error || '서버 수신 실패' } }
    const files: File[] = []
    const detail: { name?: string; type?: string; size?: number }[] = []
    for (const f of j.files as { name: string; type: string; size: number; url: string }[]) {
      detail.push({ name: f.name, type: f.type, size: f.size })
      if (!f.url) continue
      const b = await fetch(f.url).then(r => r.blob()).catch(() => null)
      if (b && b.size) files.push(new File([b], f.name, { type: f.type || b.type }))
    }
    fetch('/api/share-inbox?id=' + encodeURIComponent(id), { method: 'DELETE' }).catch(() => {})
    // 새로고침 시 이미 지운 묶음을 다시 찾지 않게 주소 정리
    window.history.replaceState(null, '', '/share')
    return { files, text: j.text || '', meta: { received: j.received || 0, saved: files.length, error: j.error || undefined, detail, attemptedAt: Date.now(), source: 'server' } }
  } catch (e) {
    return { files: [], text: '', meta: { received: 0, saved: 0, error: '서버 수신: ' + String((e as Error)?.message || e) } }
  }
}

async function clearShared() {
  if (typeof caches === 'undefined') return
  const cache = await caches.open('shared-media')
  for (const key of await cache.keys()) await cache.delete(key)
}

export default function SharePage() {
  const { profile } = useAuth()
  const readOnly = !canEdit(profile)
  const router = useRouter()
  const [files, setFiles] = useState<File[]>([])
  const [sharedText, setSharedText] = useState('')
  const [projects, setProjects] = useState<Proj[]>([])
  const [dest, setDest] = useState<Dest>('project')
  const [projectId, setProjectId] = useState('')
  const [category, setCategory] = useState('공사전사진')
  const [memo, setMemo] = useState('')
  const [reason, setReason] = useState('')
  const [loading, setLoading] = useState(true)
  const [uploading, setUploading] = useState(false)
  const [progress, setProgress] = useState(0)
  const [shareMeta, setShareMeta] = useState<ShareMeta | null>(null)
  const [swVersion, setSwVersion] = useState('확인 중')
  const [swBusy, setSwBusy] = useState(false)
  const [browser, setBrowser] = useState<{ label: string; samsung: boolean }>({ label: '확인 중', samsung: false })
  // 채팅으로 보내기 — 'all' | 'room:<방id>' | 'dm:<상대id>'
  const [rooms, setRooms] = useState<{ id: string; name: string }[]>([])
  const [people, setPeople] = useState<{ id: string; name: string }[]>([])
  const [chatTarget, setChatTarget] = useState('all')
  const [wInfo, setWInfo] = useState<WithdrawalInfo>(EMPTY_INFO)  // 출금요청: 금액·받는 분·계좌

  useEffect(() => {
    let active = true
    async function init() {
      const [inbox, p] = await Promise.all([
        readServerInbox(),
        supabase.from('projects').select('id, name, status').order('created_at', { ascending: false }),
      ])
      // 서버 대비책으로 들어온 경우엔 그 내용을, 아니면 서비스워커가 남긴 내용을 쓴다
      let [f, t, meta] = inbox
        ? [inbox.files, inbox.text, inbox.meta]
        : await Promise.all([readSharedFiles(), readSharedText(), readSharedMeta()])
      const shareAttempt = new URLSearchParams(window.location.search).get('shareAttempt')
      if (shareAttempt && !inbox && meta?.attemptedAt !== Number(shareAttempt)) {
        f = []
        t = ''
        meta = { received: 0, saved: 0, error: '이번 공유 요청의 기록을 찾지 못했어요. 공유 기능을 새로고침한 뒤 다시 시도해 주세요.' }
      }
      if (!active) return
      setFiles(f)
      setSharedText(t)
      setShareMeta(meta)
      getSwVersion().then(v => { if (active) setSwVersion(v) })
      setBrowser(browserInfo())
      // 카톡 등에서 함께 넘어온 텍스트를 사유/메모 칸에 자동 입력
      if (t) { setReason(t); setMemo(t) }
      // 사진 없이 글만 공유된 경우엔 기본 저장처를 출금요청으로
      if (t && f.length === 0) setDest('withdrawal')
      setProjects(p.data || [])
      // 기본 선택은 진행 중인 현장 중 최신 (완료·중단은 목록 아래 묶음으로)
      if (p.data && p.data.length) {
        const firstActive = p.data.find(x => !(HIDDEN_STATUSES as readonly string[]).includes(x.status || ''))
        setProjectId((firstActive || p.data[0]).id)
      }
      setLoading(false)
    }
    init()
    return () => { active = false }
  }, [])

  // 붙여넣은 사진 지문(SHA-256) — 같은 사진을 두 번 붙여넣으면 건너뛴다
  const pastedHashes = useRef<Set<string>>(new Set())
  const hashOf = useRef<WeakMap<File, string>>(new WeakMap())

  // 클립보드 사진을 한 장씩 쌓는다 (안드로이드 클립보드는 한 번에 1장만 담김 → 복사·붙여넣기 반복)
  async function addPasted(list: File[]): Promise<number> {
    let added = 0
    const fresh: File[] = []
    for (const f of list) {
      const h = await hashFile(f)
      if (h && pastedHashes.current.has(h)) continue
      if (h) { pastedHashes.current.add(h); hashOf.current.set(f, h) }
      fresh.push(f)
      added++
    }
    if (fresh.length) setFiles(prev => [...prev, ...fresh])
    return added
  }

  // 붙여넣기(키보드 클립보드·PC Ctrl+V)로 들어온 사진도 공유받은 파일로 — 크롬 공유 버그 우회
  useEffect(() => {
    function onPaste(e: ClipboardEvent) {
      const pasted = Array.from(e.clipboardData?.items || [])
        .filter(it => it.kind === 'file')
        .map(it => it.getAsFile())
        .filter(Boolean) as File[]
      if (pasted.length) { e.preventDefault(); addPasted(pasted) }
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
  }, [])

  // 📋 버튼 — 문자·갤러리에서 '복사'한 사진을 클립보드에서 바로 읽는다
  async function pasteFromClipboard() {
    try {
      if (!navigator.clipboard?.read) throw new Error('unsupported')
      const items = await navigator.clipboard.read()
      const got: File[] = []
      for (const item of items) {
        const type = item.types.find(t => t.startsWith('image/'))
        if (!type) continue
        const blob = await item.getType(type)
        const ext = type.split('/')[1] || 'png'
        const seq = files.length + got.length + 1
        got.push(new File([blob], mediaUploadName(new File([blob], `copied.${ext}`, { type, lastModified: Date.now() }), seq), { type }))
      }
      if (!got.length) { toast('복사된 사진이 없어요. 사진을 길게 눌러 ‘복사’한 뒤 다시 눌러주세요.', 'error'); return }
      const added = await addPasted(got)
      if (!added) { toast('이미 붙여넣은 사진이에요. 다음 사진을 ‘복사’한 뒤 눌러주세요.', 'error'); return }
      toast(`${files.length + added}장째 추가됐어요. 더 있으면 다음 사진을 복사해서 📋를 또 누르세요.`, 'ok')
    } catch {
      toast('붙여넣기를 못 했어요. 사진을 길게 눌러 ‘복사’하고, 권한을 물으면 ‘허용’해 주세요.', 'error')
    }
  }

  // 채팅 대상 목록 (내 단체방 + 직원들) — 프로필이 준비되면 로드
  useEffect(() => {
    const me = profile?.id
    if (!me) return
    let on = true
    ;(async () => {
      const { data: mem } = await supabase.from('chat_room_members').select('room_id').eq('user_id', me)
      const ids = (mem || []).map(m => m.room_id)
      if (ids.length) {
        const { data: rs } = await supabase.from('chat_rooms').select('id, name').in('id', ids).order('created_at')
        if (on) setRooms(rs || [])
      }
      const { data: ps } = await supabase.from('profiles').select('id, name').neq('id', me).order('name')
      if (on) setPeople(ps || [])
    })()
    return () => { on = false }
  }, [profile?.id])

  async function uploadOne(file: File, i: number, folder: string) {
    const ext = file.name.split('.').pop() || 'bin'
    const path = `${folder}/${Date.now()}_${i}.${ext}`
    // 출금 사진(신분증·통장 사본 등)은 잠금 보관함에 — 출금 요청 화면과 같은 방식
    if (folder === 'withdrawals') {
      // 출금 요청 화면과 같이 사진은 긴 변 2000px로 줄여서
      file = await compressImage(file, 2000, 0.82)
      const { error } = await supabase.storage.from('secure').upload(path, file, { contentType: file.type || 'application/octet-stream', upsert: true })
      if (error) { toast('업로드 실패: ' + error.message); return null }
      return SECURE_PREFIX + path
    }
    const { error } = await supabase.storage.from('uploads').upload(path, file, {
      contentType: file.type || 'application/octet-stream', upsert: true,
    })
    if (error) { toast('업로드 실패: ' + error.message); return null }
    return supabase.storage.from('uploads').getPublicUrl(path).data.publicUrl
  }

  async function handleUpload() {
    if (readOnly) { toast('외부협력업체 계정은 저장할 수 없습니다.'); return }
    const tooBig = files.filter(f => f.size > 500 * 1024 * 1024)
    if (tooBig.length) { toast(`500MB가 넘는 파일 ${tooBig.length}개는 올릴 수 없어요: ${tooBig[0].name}`, 'error'); return }
    if (files.length === 0 && !sharedText.trim()) return
    if (dest === 'chat') { await shareToChat(); return }
    if (dest === 'project' && !projectId) return
    // 사진 없이 텍스트만 공유한 경우 — 영수증/출금요청에 글만 기록
    if (files.length === 0) {
      setUploading(true)
      const who = profile?.name || ''
      if (dest === 'receipt') {
        await supabase.from('receipts').insert([{ image_url: '', memo: reason || sharedText, uploaded_by: who }])
        notifyOthers(profile?.id, { type: 'receipt', title: '새 영수증 메모', body: reason || sharedText, link: '/receipts' })
      } else {
        await supabase.from('withdrawal_requests').insert([{
          image_url: '', images: [], reason: reason || sharedText, requested_by: who, status: '요청', ...wInfo,
        }])
        notifyOthers(profile?.id, { type: 'withdrawal', title: '새 출금요청 메모', body: notifySafeText(reason || sharedText) || '출금요청 메모가 등록되었습니다', link: '/withdrawals' })
      }
      await clearShared()
      setUploading(false)
      router.push(dest === 'receipt' ? '/receipts' : '/withdrawals')
      return
    }
    setUploading(true)
    const who = profile?.name || ''
    // 4장씩 동시에 — 묶음으로 기다리지 않고 한 장 끝나면 바로 다음 장 (순서는 wSlots로 유지)
    const wSlots: (string | null)[] = new Array(files.length).fill(null)  // 출금요청: 여러 장을 한 건으로 묶음
    const wNames: (string | null)[] = new Array(files.length).fill(null)
    const CONC = 4
    let done = 0
    let next = 0
    const worker = async () => {
      while (next < files.length) {
        const idx = next++
        const file = files[idx]
        await (async () => {
        if (dest === 'project') {
          // 현장 자료는 현장 상세와 같은 최적화 적용: 사진 자동 압축(2400px WebP) + 500px 썸네일 + 용량·지문 기록
          let up = file
          if (isCompressibleImage(file)) { const c = await compressImage(file); if (c !== file) up = c }
          if (/\.pdf$/i.test(up.name)) up = await normalizePdfTitle(up) // PDF 속성 제목 교정
          const ext = up.name.split('.').pop() || 'bin'
          const stamp = `${Date.now()}_${idx}`
          const path = `files/${projectId}/${stamp}.${ext}`
          const secure = category === '견적서' || category === '계약서' // 현장 상세와 같이 잠금 보관함
          // 본 사진과 500px 썸네일을 동시에 올린다
          const thumbTask = (async () => {
            if (secure || !isCompressibleImage(up)) return null
            const th = await makeThumbnail(up)
            if (!th) return null
            const tPath = `files/${projectId}/thumbs/${stamp}.${th.name.split('.').pop()}`
            const { error: thErr } = await supabase.storage.from('uploads').upload(tPath, th, { contentType: th.type, upsert: true })
            return thErr ? null : supabase.storage.from('uploads').getPublicUrl(tPath).data.publicUrl
          })()
          const { error: upErr } = await supabase.storage.from(secure ? 'secure' : 'uploads').upload(path, up, {
            contentType: up.type || 'application/octet-stream', upsert: true,
          })
          const thumb_url = await thumbTask
          if (upErr) { toast('업로드 실패: ' + upErr.message); return }
          const url = secure ? SECURE_PREFIX + path : supabase.storage.from('uploads').getPublicUrl(path).data.publicUrl
          // 올린 이름 그대로 — 폰 공유로 이름이 image.jpg 등으로 사라진 사진만 촬영시각 이름으로
          const isMedia = (file.type || '').startsWith('image/') || (file.type || '').startsWith('video/') || isCompressibleImage(file)
          const displayName = isMedia ? mediaUploadName(file, idx) : file.name
          const baseRow = {
            project_id: projectId, file_name: displayName, file_url: url,
            file_type: up.type || '', category, memo: memo || '', uploaded_by: who,
          }
          let { error: insErr } = await supabase.from('project_files').insert([{
            ...baseRow, thumb_url, file_size: up.size, file_hash: await hashFile(file) || null,
          }])
          if (insErr && /column|thumb_url|file_size|file_hash/i.test(insErr.message)) {
            ;({ error: insErr } = await supabase.from('project_files').insert([baseRow]))
          }
          if (insErr) toast('저장 실패: ' + insErr.message)
        } else if (dest === 'receipt') {
          const url = await uploadOne(file, idx, 'receipts')
          if (url) await supabase.from('receipts').insert([{ image_url: url, memo: reason || '', uploaded_by: who }])
        } else {
          const url = await uploadOne(file, idx, 'withdrawals')
          if (url) { wSlots[idx] = url; wNames[idx] = mediaUploadName(file, idx) } // 원래 이름도 같이
        }
        })()
        done++
        setProgress(Math.round((done / files.length) * 100))
      }
    }
    await Promise.all(Array.from({ length: Math.min(CONC, files.length) }, worker))
    const wUrls = wSlots.filter(Boolean) as string[]
    const wImageNames = wSlots.map((u, i) => u ? wNames[i] : undefined).filter(n => n !== undefined)
    if (dest === 'withdrawal' && wUrls.length > 0) {
      await supabase.from('withdrawal_requests').insert([{
        image_url: wUrls[0], images: wUrls, image_names: wImageNames, reason: reason || '', requested_by: who, status: '요청', ...wInfo,
      }])
    }
    setProgress(100)
    if (dest === 'project') {
      const proj = projects.find(p => p.id === projectId)
      notifyOthers(profile?.id, { type: 'file', title: `${proj?.name || '현장'} · 공유 자료 ${files.length}건`, body: `${category} 자료가 추가되었습니다`, link: `/projects/${projectId}?tab=자료&cat=${encodeURIComponent(category)}` })
    } else if (dest === 'receipt') {
      notifyOthers(profile?.id, { type: 'receipt', title: `새 영수증 ${files.length}건`, body: reason || '영수증이 등록되었습니다', link: '/receipts' })
    } else {
      notifyOthers(profile?.id, { type: 'withdrawal', title: `새 출금요청 ${files.length}건`, body: notifySafeText(reason) || '출금요청이 등록되었습니다', link: '/withdrawals' })
    }
    await clearShared()
    setUploading(false)
    router.push(dest === 'project' ? `/projects/${projectId}` : dest === 'receipt' ? '/receipts' : '/withdrawals')
  }

  // 공유 기능(서비스워커) 새로 설치 — 옛 버전이 남아 공유가 안 될 때 사용
  async function refreshShareEngine() {
    if (swBusy) return
    setSwBusy(true)
    try {
      const regs = await navigator.serviceWorker.getRegistrations()
      for (const r of regs) { try { await r.update() } catch { /* 무시 */ } }
      // 그래도 옛 버전이면 완전히 지우고 다시 설치 (알림 구독은 앱 재실행 시 자동 복구)
      const v = await getSwVersion()
      if (v !== SW_WANT) {
        for (const r of regs) { try { await r.unregister() } catch { /* 무시 */ } }
        await navigator.serviceWorker.register('/sw.js')
      }
      toast('공유 기능을 새로 설치했어요. 앱을 완전히 닫았다가 다시 열어주세요.', 'ok')
      setTimeout(() => location.reload(), 1200)
    } catch (e) {
      toast('새로 설치 실패: ' + (e as Error).message, 'error')
    } finally { setSwBusy(false) }
  }

  // 채팅으로 보내기 — 문자 캡처 등 공유받은 사진·글을 대화방에 바로 전송
  async function shareToChat() {
    const me = profile?.id
    if (!me) return
    setUploading(true)
    const [kind, tid] = chatTarget === 'all' ? (['all', ''] as const) : (chatTarget.split(':') as ['room' | 'dm', string])
    const recipient_id = kind === 'dm' ? tid : null
    const room_id = kind === 'room' ? tid : null
    const base = { sender_id: me, sender_name: profile?.name || '직원', recipient_id, room_id }
    if (sharedText.trim()) {
      await supabase.from('messages').insert([{ ...base, content: sharedText.trim() }])
    }
    const imgs = files.filter(f => (f.type || '').startsWith('image/'))
    const others = files.filter(f => !(f.type || '').startsWith('image/'))
    const urls: string[] = []
    let done = 0
    for (const f of imgs) {
      const c = await compressImage(f)
      const ext = c.name.split('.').pop() || 'jpg'
      const path = `chat/${Date.now()}_${done}.${ext}`
      const { error } = await supabase.storage.from('uploads').upload(path, c, { contentType: c.type || 'image/jpeg', upsert: true })
      if (!error) urls.push(supabase.storage.from('uploads').getPublicUrl(path).data.publicUrl)
      done++; setProgress(Math.round((done / Math.max(files.length, 1)) * 100))
    }
    if (urls.length) {
      await supabase.from('messages').insert([{ ...base, content: '', image_url: urls[0], images: urls.length > 1 ? urls : null }])
    }
    for (const f of others) {
      let up = f
      if (/\.pdf$/i.test(up.name)) up = await normalizePdfTitle(up)
      const ext = up.name.split('.').pop() || 'bin'
      const path = `chat/${Date.now()}_${done}.${ext}`
      const { error } = await supabase.storage.from('uploads').upload(path, up, { contentType: up.type || 'application/octet-stream', upsert: true })
      if (!error) await supabase.from('messages').insert([{
        ...base, content: '', file_url: supabase.storage.from('uploads').getPublicUrl(path).data.publicUrl, file_name: up.name,
      }])
      done++; setProgress(Math.round((done / Math.max(files.length, 1)) * 100))
    }
    // 알림 (전체 채팅은 알림 없음 — 채팅 화면과 동일 정책)
    const body = sharedText.trim().slice(0, 40) || (urls.length ? `📷 사진 ${urls.length}장` : others.length ? '📎 ' + others[0].name : '공유')
    if (kind === 'dm' && tid !== me) notifyDM(tid, `${profile?.name || '직원'} 님의 메시지`, body, `/chat?dm=${me}`)
    else if (kind === 'room') {
      const r = rooms.find(x => x.id === tid)
      notifyRoom(tid, `${r?.name || '채팅방'} · ${profile?.name || '직원'}`, body, `/chat?room=${tid}`)
    }
    await clearShared()
    setUploading(false)
    router.push(kind === 'dm' ? `/chat?dm=${tid}` : kind === 'room' ? `/chat?room=${tid}` : '/chat')
  }

  const destBtn = (d: Dest, label: string) => (
    <button type="button" onClick={() => setDest(d)}
      className={`flex-1 py-2.5 rounded-lg text-sm font-medium border ${dest === d ? 'bg-green-600 text-white border-green-600' : 'bg-white text-gray-600 border-gray-300'}`}>
      {label}
    </button>
  )

  return (
    <div className="flex flex-col min-h-screen">
      <Sidebar />
      <div className="flex-1 flex flex-col">
        <header className="bg-white border-b border-gray-200 px-4 md:px-8 py-4 md:py-5 flex-shrink-0">
          <h1 className="text-xl font-bold text-gray-900">공유 자료 저장</h1>
          <p className="text-sm text-gray-500 mt-0.5">다른 앱에서 공유한 사진/영상을 바로 저장</p>
        </header>

        <div className="flex-1 overflow-auto px-4 md:px-8 py-4 md:py-6 pb-20 md:pb-24">
          {loading ? (
            <div className="text-center text-gray-400 py-16">불러오는 중...</div>
          ) : files.length === 0 && !sharedText ? (
            <div className="bg-white rounded-xl border border-gray-200 text-center py-14 px-5 text-gray-400">
              {shareMeta && shareMeta.received > 0 ? (
                <>
                  <p className="text-3xl mb-2">⚠️</p>
                  <p className="text-gray-700 font-medium">사진 {shareMeta.received}장을 받았지만 열지 못했어요.</p>
                  <p className="text-xs mt-2 leading-relaxed text-gray-500">
                    문자로 받은 사진처럼 <b>아직 기기에 저장되지 않은 사진</b>은 바로 공유가 안 될 수 있어요.<br />
                    사진을 눌러 <b>저장(다운로드)</b> 한 뒤 갤러리에서 다시 공유해 주세요.
                  </p>
                  <button onClick={() => location.reload()}
                    className="mt-4 bg-green-600 text-white px-5 py-2 rounded-lg text-sm font-medium hover:bg-green-700">
                    다시 확인
                  </button>
                </>
              ) : (
                <>
                  <p className="text-3xl mb-2">📤</p>
                  <p>공유된 내용이 없어요.</p>
                  <p className="text-xs mt-1">카톡 등에서 사진이나 글을 공유 → 더보기 → JM관리 를 선택해 주세요.</p>
                  {shareMeta && shareMeta.received === 0 && (
                    <p className="text-xs mt-3 leading-relaxed text-gray-500 max-w-sm mx-auto">
                      이번 공유에서 사진 데이터가 들어오지 않았어요. 아래 진단의 <b>최근 공유 요청 시각</b>이 방금인지 확인해 주세요.<br />
                      급히 올려야 한다면 아래에서 <b>사진을 직접 골라</b> 올릴 수 있습니다.
                    </p>
                  )}
                </>
              )}

              {browser.samsung && (
                <div className="mt-4 text-left text-xs leading-relaxed bg-red-50 border border-red-200 text-red-700 rounded-lg px-3 py-2 max-w-sm mx-auto">
                  <b>삼성 인터넷으로 설치된 앱이에요.</b> 삼성 인터넷은 공유로 사진을 넘겨주지 않아요.<br />
                  이 앱을 지우고 <b>크롬</b>에서 jm-interior.vercel.app 접속 → ⋮ 메뉴 → <b>앱 설치</b> 로 다시 설치해 주세요.
                </div>
              )}

              {/* 크롬 153(2026-08말) 버그 — 공유 요청이 항목 0개로 비어서 온다. 크롬 업데이트 전까지 붙여넣기로 우회 */}
              {!browser.samsung && !!shareMeta?.attemptedAt && shareMeta.received === 0 && shareMeta.source !== 'GET' && (
                <div className="mt-4 text-left text-xs leading-relaxed bg-amber-50 border border-amber-200 text-amber-800 rounded-lg px-3 py-2 max-w-sm mx-auto">
                  <b>크롬 버그로 공유 사진이 비어서 왔어요.</b> (크롬 153 버전의 알려진 문제 — 크롬 업데이트로 고쳐질 예정)<br />
                  그동안은 문자·갤러리에서 사진을 <b>길게 눌러 &lsquo;복사&rsquo;</b> → 아래 <b>📋 복사한 사진 붙여넣기</b>를 눌러 주세요.
                </div>
              )}

              {/* 공유로 못 받았을 때 — 여기서 바로 사진을 고르면 아래 저장 화면으로 이어진다 */}
              <div className="mt-4 flex flex-col items-center gap-2">
                <button type="button" onClick={pasteFromClipboard}
                  className="bg-white border-2 border-green-600 text-green-700 px-5 py-2.5 rounded-lg text-sm font-medium hover:bg-green-50">
                  📋 복사한 사진 붙여넣기
                </button>
                <label className="inline-block bg-green-600 text-white px-5 py-2.5 rounded-lg text-sm font-medium cursor-pointer hover:bg-green-700">
                  <input type="file" accept="image/*,video/*" multiple className="hidden"
                    onChange={e => { const fs = Array.from(e.target.files || []); if (fs.length) setFiles(fs) }} />
                  📷 사진 직접 선택해서 올리기
                </label>
              </div>

              {/* 진단 — 공유가 계속 안 될 때 원인을 찾기 위한 정보 */}
              <div className="mt-6 text-left max-w-md mx-auto border-t border-gray-100 pt-4">
                <p className="text-[11px] font-semibold text-gray-500 mb-1">🔎 공유 진단</p>
                <div className="text-[11px] text-gray-500 leading-relaxed bg-gray-50 rounded-lg px-3 py-2">
                  <div>공유 처리 부품(SW): <b className={swVersion === SW_WANT ? 'text-green-600' : 'text-red-500'}>{swVersion}</b></div>
                  <div>받은 파일: <b>{shareMeta ? shareMeta.received : '기록 없음'}</b>{shareMeta ? <> · 저장됨 <b>{shareMeta.saved}</b></> : null}</div>
                  {shareMeta?.attemptedAt ? <div>최근 공유 요청: {new Date(shareMeta.attemptedAt).toLocaleString('ko-KR')} · {shareMeta.source || '서버'}</div> : null}
                  {shareMeta?.fields ? <div>전달된 항목: {shareMeta.fields.length ? shareMeta.fields.map(f => `${f.key}(${f.kind}${f.kind === 'file' ? `, ${f.size || 0}B` : ''})`).join(', ') : '없음'}</div> : null}
                  {shareMeta?.detail?.length ? (
                    <div className="mt-1 break-all">
                      {shareMeta.detail.map((d, i) => (
                        <div key={i}>· {d.name || '(이름없음)'} / {d.type || '형식없음'} / {d.size === -1 ? '읽기실패' : (d.size ?? 0) + 'B'}</div>
                      ))}
                    </div>
                  ) : null}
                  <div>브라우저: <b className={browser.samsung ? 'text-red-500' : ''}>{browser.label}</b></div>
                  {shareMeta?.error ? <div className="text-red-500 mt-1 break-all">오류: {shareMeta.error}</div> : null}
                </div>
                <button onClick={refreshShareEngine} disabled={swBusy}
                  className="mt-2 w-full border border-gray-300 text-gray-600 py-2 rounded-lg text-xs hover:bg-gray-50 disabled:opacity-50">
                  {swBusy ? '설치 중...' : '🔄 공유 기능 새로고침 (안 될 때 눌러보세요)'}
                </button>
              </div>
            </div>
          ) : (
            <div className="max-w-lg flex flex-col gap-4">
              {files.length > 0 && (
              <div className="bg-white rounded-xl border border-gray-200 p-4">
                <div className="flex items-center justify-between mb-2 gap-2">
                  <p className="text-sm font-semibold text-gray-700">공유된 파일 {files.length}개</p>
                  <button type="button" onClick={pasteFromClipboard}
                    className="shrink-0 border border-green-600 text-green-700 px-3 py-1.5 rounded-lg text-xs font-medium hover:bg-green-50">
                    📋 다음 사진 붙여넣기
                  </button>
                </div>
                <p className="text-[11px] text-gray-400 mb-2">여러 장은 문자에서 1장씩 ‘복사’ → 여기로 돌아와 📋 를 반복해서 누르면 쌓여요.</p>
                <div className="grid grid-cols-4 gap-1.5">
                  {files.slice(0, 8).map((f, i) => (
                    <div key={i} className="relative aspect-square bg-gray-100 rounded-lg flex items-center justify-center overflow-hidden">
                      <button type="button" aria-label="이 사진 빼기" onClick={() => { const h = hashOf.current.get(f); if (h) pastedHashes.current.delete(h); setFiles(prev => prev.filter((_, j) => j !== i)) }}
                        className="absolute top-0.5 right-0.5 z-10 w-6 h-6 rounded-full bg-black/60 text-white text-xs leading-none">✕</button>
                      {f.type.startsWith('image') ? (
                        <Image src={URL.createObjectURL(f)} alt="" width={160} height={160} unoptimized className="w-full h-full object-cover" />
                      ) : f.type.startsWith('video') ? (
                        <span className="text-2xl">🎬</span>
                      ) : f.type === 'application/pdf' || /\.pdf$/i.test(f.name) ? (
                        <PdfPreview file={f} lazy={false} compact width={240} className="w-full h-full bg-white" />
                      ) : (
                        <span className="text-2xl">📄</span>
                      )}
                    </div>
                  ))}
                  {files.length > 8 && (
                    <div className="aspect-square bg-gray-50 rounded-lg flex items-center justify-center text-xs text-gray-500">+{files.length - 8}</div>
                  )}
                </div>
              </div>
              )}

              {sharedText && (
                <div className="bg-amber-50 border border-amber-200 rounded-xl p-4">
                  <p className="text-sm font-semibold text-amber-800 mb-1">📝 공유된 글</p>
                  <p className="text-sm text-gray-700 whitespace-pre-wrap">{sharedText}</p>
                  <p className="text-xs text-amber-600 mt-1.5">아래 사유/메모 칸에 자동으로 채워뒀어요. 수정 가능합니다.</p>
                </div>
              )}

              {/* 어디에 저장할지 */}
              <div>
                <label className="text-sm font-medium text-gray-700 block mb-1.5">어디에 저장할까요?</label>
                <div className="flex gap-2">
                  {files.length > 0 && destBtn('project', '현장 자료')}
                  {destBtn('chat', '💬 채팅')}
                  {destBtn('withdrawal', '출금요청')}
                </div>
              </div>

              {dest === 'project' ? (
                <>
                  <div>
                    <label className="text-sm font-medium text-gray-700 block mb-1.5">저장할 현장 *</label>
                    <select value={projectId} onChange={e => setProjectId(e.target.value)}
                      className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-green-500">
                      {projects.length === 0 && <option value="">현장이 없습니다</option>}
                      <optgroup label="🏗️ 진행 중인 현장">
                        {projects.filter(p => !(HIDDEN_STATUSES as readonly string[]).includes(p.status || '')).map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
                      </optgroup>
                      {projects.some(p => (HIDDEN_STATUSES as readonly string[]).includes(p.status || '')) && (
                        <optgroup label="✅ 완료·중단된 현장">
                          {projects.filter(p => (HIDDEN_STATUSES as readonly string[]).includes(p.status || '')).map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
                        </optgroup>
                      )}
                    </select>
                  </div>
                  <div>
                    <label className="text-sm font-medium text-gray-700 block mb-1.5">분류</label>
                    <select value={category} onChange={e => setCategory(e.target.value)}
                      className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-green-500">
                      {CATEGORY_LIST.map(c => <option key={c}>{c}</option>)}
                    </select>
                  </div>
                  <div>
                    <label className="text-sm font-medium text-gray-700 block mb-1.5">
                      구역/공간 <span className="text-gray-400 font-normal">(선택 · 같은 이름끼리 묶여요)</span>
                    </label>
                    <input value={memo} onChange={e => setMemo(e.target.value)}
                      placeholder="예) 거실, 화장실, 1층"
                      className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-green-500" />
                  </div>
                </>
              ) : dest === 'chat' ? (
                <div>
                  <label className="text-sm font-medium text-gray-700 block mb-1.5">보낼 대화방 *</label>
                  <select value={chatTarget} onChange={e => setChatTarget(e.target.value)}
                    className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-green-500">
                    <option value="all">💬 전체 채팅방</option>
                    {rooms.length > 0 && (
                      <optgroup label="단체방">
                        {rooms.map(r => <option key={r.id} value={'room:' + r.id}># {r.name}</option>)}
                      </optgroup>
                    )}
                    {profile?.id && <option value={'dm:' + profile.id}>🔒 나와의 채팅 (보관)</option>}
                    {people.length > 0 && (
                      <optgroup label="직원 1:1">
                        {people.map(p => <option key={p.id} value={'dm:' + p.id}>👤 {p.name}</option>)}
                      </optgroup>
                    )}
                  </select>
                  <p className="text-[11px] text-gray-400 mt-1.5">사진은 한 묶음으로, 함께 공유된 글은 메시지로 같이 전송돼요.</p>
                </div>
              ) : (
                <div className="flex flex-col gap-3">
                  <div>
                    <div className="flex items-center justify-between mb-1.5">
                      <label className="text-sm font-medium text-gray-700">
                        {dest === 'withdrawal' ? '사유 / 메모' : '메모'} <span className="text-gray-400 font-normal">(선택)</span>
                      </label>
                      {dest === 'withdrawal' && <PasteTextButton onText={t => setReason(r => appendText(r, t))} />}
                    </div>
                    <textarea value={reason} onChange={e => setReason(e.target.value)} rows={4}
                      placeholder={dest === 'withdrawal' ? '예) OO현장 자재대금 송금' : '예) OO현장 자재 영수증'}
                      className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-green-500 resize-y leading-relaxed" />
                    {dest === 'withdrawal' && (
                      <p className="text-[11px] text-gray-400 mt-1">카톡에서 날짜·금액 메시지를 ‘복사’하고 📋를 누르면 이어 붙어요. 여러 개도 가능.</p>
                    )}
                  </div>
                  {dest === 'withdrawal' && <WithdrawalFields text={reason} value={wInfo} onChange={setWInfo} />}
                </div>
              )}

              {uploading && (
                <div className="w-full bg-gray-100 rounded-full h-2">
                  <div className="bg-green-500 h-2 rounded-full transition-all" style={{ width: `${progress}%` }} />
                </div>
              )}

              {readOnly ? (
                <p className="text-center text-sm text-gray-400 py-3">외부협력업체 계정은 저장할 수 없습니다.</p>
              ) : (
                <button onClick={handleUpload} disabled={uploading || (dest === 'project' && !projectId)}
                  className="bg-green-600 text-white py-3 rounded-lg text-sm font-medium hover:bg-green-700 disabled:opacity-50">
                  {uploading ? `업로드 중... ${progress}%` : dest === 'chat' ? '💬 채팅으로 보내기' : files.length > 0 ? `${files.length}개 저장하기` : '글 저장하기'}
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
