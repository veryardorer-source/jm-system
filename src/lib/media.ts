// 파일/사진 공통 유틸 — 다운로드 없이 보기 + 쉬운 공유(내보내기)

export function isImageUrl(u: string) {
  return /\.(jpg|jpeg|png|gif|webp|heic|heif|bmp)$/i.test((u || '').split('?')[0])
}
export function isVideoUrl(u: string) {
  return /\.(mp4|mov|webm|m4v|ogg|avi|mkv)$/i.test((u || '').split('?')[0])
}

import { supabase } from './supabase'

// ── 잠금 보관함(비공개 버킷 'secure') — 민감 파일용 ──
// DB에는 'secure://finance/....pdf' 형태로 저장하고, 열 때마다 1시간짜리 서명 주소를 발급받는다.
// 주소가 유출돼도 1시간 뒤 죽고, 발급 자체가 권한(RLS) 검사를 거친다.
export const SECURE_PREFIX = 'secure://'
export const isSecureUrl = (u?: string | null) => !!u && u.startsWith(SECURE_PREFIX)

export async function resolveFileUrl(url: string): Promise<string> {
  if (!isSecureUrl(url)) return url
  const path = url.slice(SECURE_PREFIX.length)
  const { data, error } = await supabase.storage.from('secure').createSignedUrl(path, 3600)
  if (error || !data?.signedUrl) throw new Error('파일을 열 권한이 없거나 잠금 보관함 설정(db/secure_bucket.sql)이 안 돼 있어요')
  return data.signedUrl
}

// 화면에 한꺼번에 띄울 때 — 잠금 보관함 주소만 골라 한 번에 서명 주소를 받아 {원래 값: 볼 주소} 로 돌려준다
export async function signSecureUrls(urls: string[], seconds = 3600): Promise<Record<string, string>> {
  const secure = [...new Set(urls.filter(isSecureUrl))]
  if (secure.length === 0) return {}
  const { data } = await supabase.storage.from('secure').createSignedUrls(secure.map(u => u.slice(SECURE_PREFIX.length)), seconds)
  const map: Record<string, string> = {}
  ;(data || []).forEach(d => { if (d.signedUrl && d.path) map[SECURE_PREFIX + d.path] = d.signedUrl })
  return map
}

// 올린 원래 이름으로 저장·내보내기 — 줄여 저장한 사진(WebP)은 JPG로 바꿔서 (카톡·윈도우 뷰어 호환)
// 출금 요청·영수증처럼 저장 경로가 숫자 이름인 곳에서 씀. 이름이 없으면 fallback 이름.
export async function saveAsOriginal(url: string, name: string | null | undefined, fallback: string, mode: 'download' | 'share') {
  const want = (name || '').trim() || fallback
  // 주소 끝(.webp)만 보지 않고 받아 온 내용으로 판정 — 이름은 .jpeg인데 속은 WebP인 사진도 JPG로 바꿔 내보낸다
  if (!isImageUrl(url) && !isImageUrl(want)) { await (mode === 'share' ? shareUrl(url, want) : downloadUrl(url, want)); return }
  let file: File
  try {
    const blob = await fetch(url, { mode: 'cors', credentials: 'omit' }).then(r => { if (!r.ok) throw new Error(); return r.blob() })
    const ext = /\.([a-z0-9]{1,5})$/i.exec((url || '').split('?')[0])?.[1] || 'jpg'
    file = await toShareableFile(blob, /\.[a-z][a-z0-9]{0,4}$/i.test(want) ? want : `${want}.${ext}`)
  } catch {
    await downloadUrl(url, want)
    return
  }
  if (mode === 'share' && typeof navigator !== 'undefined' && navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: file.name }); return } catch (e) { if (e instanceof Error && e.name === 'AbortError') return }
  }
  saveBlob(file, file.name)
}

// 받은 내용이 WebP면 JPG로 바꾼 파일, 아니면 그대로 — 카톡·윈도우 뷰어·회계사무실 등 바깥으로 나가는 사진용
async function toShareableFile(blob: Blob, filename: string): Promise<File> {
  const { toShareableBlob } = await import('./image')
  const out = await toShareableBlob(blob, filename)
  const type = out.blob.type || (/\.jpe?g$/i.test(out.name) ? 'image/jpeg' : 'application/octet-stream')
  return new File([out.blob], out.name, { type })
}

function saveBlob(blob: Blob, filename: string) {
  const u = URL.createObjectURL(blob)
  clickLink(u, filename)
  setTimeout(() => URL.revokeObjectURL(u), 4000)
}

// 저장소 파일 삭제 — 공개(uploads)·잠금(secure) 양쪽 다 처리
export async function removeStoredFile(url?: string | null) {
  if (!url) return
  if (isSecureUrl(url)) {
    await supabase.storage.from('secure').remove([url.slice(SECURE_PREFIX.length)])
  } else {
    const p = url.split('/uploads/')[1]
    if (p) await supabase.storage.from('uploads').remove([p])
  }
}

// PDF를 새 탭에서 열되, 탭 제목이 앱에 보이는 파일명으로 나오게.
// 저장 주소가 숫자 이름(1785…pdf)이라 그냥 열면 탭 제목이 숫자로 나와서, 제목을 붙인 래퍼 페이지로 연다.
// 모바일은 내장 PDF 표시가 기기마다 달라 기존처럼 바로 연다.
export function openPdfTitled(url: string, title?: string) {
  // 저장소 파일은 주소 끝이 파일명인 우리 주소로 바로 연다 — 탭 제목·PDF 뷰어 다운로드 이름 모두 올린 이름
  const named = viewUrl(url, title)
  if (named !== url) { window.open(named, '_blank'); return }
  const name = (title || '').trim()
  const isMobile = typeof window !== 'undefined' && window.matchMedia('(hover: none)').matches
  if (isMobile || !name) { window.open(url, '_blank'); return }
  const w = window.open('', '_blank')
  if (!w) { window.open(url, '_blank'); return }
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  w.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>${esc(name)}</title><style>html,body{margin:0;height:100%;overflow:hidden}</style></head><body><embed src="${esc(url)}" type="application/pdf" style="width:100%;height:100%"></body></html>`)
  w.document.close()
}

// 다운로드 없이 브라우저에서 열어 보기 — PDF는 브라우저 내장 뷰어(탭 제목=파일명), 오피스는 MS 온라인 뷰어
export function viewInBrowser(url: string, name?: string) {
  const n = (name || url || '').toLowerCase().split('?')[0]
  if (/\.(xlsx|xls|xlsb|xlsm|doc|docx|ppt|pptx)$/.test(n)) {
    window.open(`https://view.officeapps.live.com/op/view.aspx?src=${encodeURIComponent(viewUrl(url, name, true))}`, '_blank')
  } else if (n.endsWith('.pdf')) {
    openPdfTitled(url, name)
  } else if (isImageUrl(n) || isVideoUrl(n) || /\.(txt|svg)$/.test(n)) {
    window.open(viewUrl(url, name), '_blank') // 브라우저가 화면에 표시할 수 있는 형식 (사진은 '다른 이름으로 저장'도 올린 이름)
  } else {
    // DWG·HWP·ZIP 등 표시 불가 형식은 어차피 다운로드되므로, 저장소 숫자 이름 대신 제 이름으로 받게
    downloadUrl(url, name)
  }
}

// 바로 인쇄 — 이미지는 인쇄용 창을 열어 즉시 인쇄 대화상자, PDF는 브라우저 뷰어(인쇄 버튼)로
export function printUrl(url: string) {
  const n = (url || '').toLowerCase().split('?')[0]
  if (n.endsWith('.pdf')) { window.open(url, '_blank'); return }
  const w = window.open('', '_blank')
  if (!w) { window.open(url, '_blank'); return }
  w.document.write(
    `<html><head><title>인쇄</title><style>@page{margin:10mm}body{margin:0;display:flex;justify-content:center;align-items:flex-start}img{max-width:100%;max-height:100vh}</style></head>` +
    `<body><img src="${url}" onload="setTimeout(function(){window.print()},300)" /></body></html>`
  )
  w.document.close()
}

// 내보내기(공유) — 모바일은 공유 시트, 안 되면 다운로드로 폴백
export async function shareUrl(url: string, name?: string) {
  const filename = downloadName(name, url)
  try {
    if (typeof navigator !== 'undefined' && navigator.share) {
      try {
        const res = await fetch(url, { mode: 'cors', credentials: 'omit' })
        const blob = await res.blob()
        const file = isImageUrl(url) || isImageUrl(filename)
          ? await toShareableFile(blob, filename)
          : new File([blob], filename, { type: blob.type || 'application/octet-stream' })
        if (navigator.canShare && navigator.canShare({ files: [file] })) {
          await navigator.share({ files: [file], title: file.name })
          return
        }
      } catch (e) {
        if (e instanceof Error && e.name === 'AbortError') return
      }
      try { await navigator.share({ url, title: filename }); return } catch (e) {
        if (e instanceof Error && e.name === 'AbortError') return
      }
    }
  } catch { /* 무시 */ }
  await downloadUrl(url, filename)
}

// 받을 때 쓸 파일명 — 올린 이름 그대로 두되, 깨지는 두 경우만 바로잡는다.
// ① 윈도우에서 못 쓰는 글자(\ / : * ? " < > |)가 있으면 브라우저·저장소가 이름을 버리고 숫자 이름(1785…pdf)으로 내려줌 → '_'로 바꿈
// ② '자료 수정'에서 제목만 바꿔 확장자가 빠지면(예: 3층 평면도) PC에서 안 열림 → 저장 주소의 확장자를 붙임
export function downloadName(name: string | null | undefined, url: string): string {
  const urlName = (url || '').split('/').pop()?.split('?')[0] || ''
  const urlExt = /\.([a-z0-9]{1,5})$/i.exec(urlName)?.[1]?.toLowerCase() || ''
  let n = (name || '').trim()
  if (!n) { try { n = decodeURIComponent(urlName) } catch { n = urlName } }
  n = n.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/[. ]+$/, '')
  const hasExt = /\.[a-z][a-z0-9]{0,4}$/i.test(n) // 'v2.1' 같은 숫자 꼬리는 확장자로 안 봄
  if (urlExt && !hasExt) n = `${n}.${urlExt}`
  return n || 'file'
}

// 열어 보기용 주소 — 저장소 공개 파일을 '/sf/<저장소 경로>/<올린 파일명>'(우리 사이트, next.config.ts rewrites)로 바꾼다.
// 브라우저 PDF 뷰어 다운로드·사진 '다른 이름으로 저장'·MS 뷰어가 주소 끝을 파일명으로 쓰므로 숫자 이름 대신 올린 이름이 된다.
// 동영상은 용량이 커서 사이트를 거치지 않게 그대로 둔다. absolute=true는 MS 뷰어처럼 바깥 서비스에 넘길 때.
export function viewUrl(url: string, name?: string | null, absolute = false): string {
  const m = /\/storage\/v1\/object\/public\/([^?#]+)/.exec(url || '')
  if (!m || isVideoUrl(url)) return url
  let file = downloadName(name, url)
  // 사진은 올릴 때 WebP로 줄여 저장되기도 해서(이름은 .jpg) 실제 형식 확장자로 맞춤 — 받은 뒤 안 열리는 일 방지
  const ext = /\.([a-z0-9]{1,5})$/i.exec(m[1])?.[1]?.toLowerCase()
  if (ext && isImageUrl(url) && !file.toLowerCase().endsWith('.' + ext)) file = file.replace(/\.[^.]+$/, '') + '.' + ext
  const path = `/sf/${m[1]}/${encodeURIComponent(file)}`
  return absolute && typeof window !== 'undefined' ? window.location.origin + path : path
}

// 저장소(Supabase) 주소에 ?download=이름 을 붙이면 서버가 '그 이름으로 다운로드'(Content-Disposition, 한글 OK)로 내려준다.
// <a download>는 다른 도메인 파일엔 무시되어(폰에서 특히) 저장소 숫자 이름(1785…_0.pdf)으로 받아지기 때문.
export function namedDownloadUrl(url: string, name?: string) {
  const n = (name || '').trim()
  if (!n || !/\/storage\/v1\/object\//.test(url)) return url
  return `${url}${url.includes('?') ? '&' : '?'}download=${encodeURIComponent(n)}`
}

function clickLink(href: string, filename?: string) {
  const a = document.createElement('a')
  a.href = href
  if (filename) a.download = filename
  a.rel = 'noopener'
  document.body.appendChild(a); a.click(); document.body.removeChild(a)
}

// 저장(다운로드) — 어느 기기에서든 올린 사람이 올린 파일명 그대로
export async function downloadUrl(url: string, name?: string) {
  const filename = downloadName(name, url)
  const fromStorage = /\/storage\/v1\/object\//.test(url)
  // 사진은 내용을 받아 WebP면 JPG로 바꿔 저장 (줄여 저장한 사진이 '.jpg인데 속은 WebP'라 카톡에서 막히는 문제)
  if (isImageUrl(url) || isImageUrl(filename)) {
    try {
      const res = await fetch(url, { mode: 'cors', credentials: 'omit' })
      if (res.status === 404 || res.status === 400) {
        const { toast } = await import('@/components/Toaster')
        toast('이 파일은 교체되었거나 삭제된 자료예요. 화면을 새로고침해 주세요.', 'error')
        return
      }
      if (res.ok) {
        const file = await toShareableFile(await res.blob(), filename)
        saveBlob(file, file.name)
        return
      }
    } catch { /* 아래 기존 방식으로 */ }
  }
  try {
    // 저장소 파일은 내용 전체를 받지 않고 존재만 확인(HEAD) — 큰 파일도 폰 메모리 부담 없음
    const res = await fetch(url, { method: fromStorage ? 'HEAD' : 'GET', mode: 'cors', credentials: 'omit' })
    // 교체·삭제된 옛 주소 — 원시 오류(JSON) 대신 안내
    if (res.status === 404 || res.status === 400) {
      const { toast } = await import('@/components/Toaster')
      toast('이 파일은 교체되었거나 삭제된 자료예요. 화면을 새로고침해 주세요.', 'error')
      return
    }
    if (!res.ok) throw new Error('fetch failed')
    if (fromStorage) { clickLink(namedDownloadUrl(url, filename)); return }
    const u = URL.createObjectURL(await res.blob())
    clickLink(u, filename)
    URL.revokeObjectURL(u)
  } catch {
    window.open(namedDownloadUrl(url, filename), '_blank')
  }
}
