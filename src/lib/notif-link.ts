export const CATEGORY_LIST = ['공사전사진', '시공사진', '마감사진', '도면', '3D', '견적서', '계약서', '미팅내용', '고객요청', '구매링크', '기타']

// public/sw.js의 동일 로직도 함께 유지한다. 저장된 링크는 바꾸지 않는다.
export function resolveNotifLink(link: string, title?: string | null, body?: string | null): string {
  try {
    if (!/^\/projects\/[^/?#]+(?:[?#]|$)/.test(link)) return link
    const url = new URL(link, 'https://notification.local')
    if (url.searchParams.get('tab') !== '자료' || url.searchParams.has('cat')) return link
    const cat = [...CATEGORY_LIST, '시공전사진'].find(category =>
      (body || '').startsWith(category + ' 자료가 ') ||
      (body || '').startsWith(category + ' 파일이 새 버전으로 ') ||
      (title || '').endsWith(' · ' + category + ' 등록') ||
      (category === '구매링크' && (title || '').endsWith(' · 새 구매링크')))
    if (!cat) return link
    const hashAt = link.indexOf('#')
    const base = hashAt < 0 ? link : link.slice(0, hashAt)
    return base + '&cat=' + encodeURIComponent(cat) + (hashAt < 0 ? '' : link.slice(hashAt))
  } catch { return link }
}
