'use client'

import { useEffect, useState } from 'react'
import { usePathname, useSearchParams, useRouter } from 'next/navigation'
import { useAuth } from '@/lib/auth-context'
import { supabase } from '@/lib/supabase'
import { subscribeToPush, pushSupported } from '@/lib/push'
import { markNotificationsRead } from '@/lib/notification-read'
import { resolveNotifLink } from '@/lib/notif-link'
import { playNotifySound } from '@/lib/sound'

type Toast = { id: string; title: string; body: string; link?: string }
type NewNotif = { id?: string; title?: string; body?: string | null; link?: string | null; is_read?: boolean }

export default function NotifPopup() {
  const { profile } = useAuth()
  const router = useRouter()
  const pathname = usePathname()
  const search = useSearchParams().toString()
  const [toasts, setToasts] = useState<Toast[]>([])
  const [needEnable, setNeedEnable] = useState(false)

  // 알림 권한/푸시 구독 상태 확인 (앱 꺼져 있어도 OS 알림 오게)
  // 상태 갱신은 마이크로태스크로 미뤄 effect 안 동기 상태 변경을 피한다
  const uid = profile?.id
  useEffect(() => {
    if (!uid || pathname === '/notifications') return
    let active = true
    async function readOpenedPost() {
      // 링크의 한글 인코딩이 섞여 있어(예: ?tab=자료&cat=%EC..) 문자열 비교 대신
      // 경로가 같고 알림 링크의 조건이 모두 현재 주소에 들어 있으면 확인한 것으로 본다.
      const { data, error } = await supabase.from('notifications').select('id, link')
        .eq('user_id', uid!).eq('is_read', false).like('link', pathname + '%').limit(100)
      if (!active || error || !data?.length) return
      const current = new URLSearchParams(search)
      const ids = data.filter(n => {
        try {
          const u = new URL(n.link || '', window.location.origin)
          if (u.pathname !== pathname) return false
          for (const [k, v] of u.searchParams) if (current.get(k) !== v) return false
          return true
        } catch { return false }
      }).map(n => n.id)
      if (!ids.length) return
      await markNotificationsRead(uid!, { ids })
    }
    void readOpenedPost()
    return () => { active = false }
  }, [uid, pathname, search])

  useEffect(() => {
    if (!uid || !pushSupported()) return
    let on = true
    Promise.resolve().then(() => {
      if (!on) return
      if (Notification.permission === 'granted') {
        subscribeToPush(uid) // 이미 허용 → 조용히 (재)구독
        setNeedEnable(false)
      } else if (Notification.permission === 'default') {
        setNeedEnable(true) // 아직 결정 안 함 → '알림 켜기' 버튼 노출
      }
    })
    return () => { on = false }
  }, [uid])

  async function enablePush() {
    if (!profile?.id) return
    const res = await subscribeToPush(profile.id)
    setNeedEnable(!res.ok && Notification.permission === 'default')
  }

  useEffect(() => {
    if (!profile?.id) return
    const userId = profile.id
    let active = true
    // new Notification 알림은 SW getNotifications에 없을 수 있어 별도 보관한다.
    const pageNotifications = new Map<string, Notification>()
    async function closeNotification(id: string) {
      pageNotifications.get(id)?.close()
      pageNotifications.delete(id)
      if (!('serviceWorker' in navigator)) return
      try {
        const registration = await navigator.serviceWorker.ready
        if (!active) return
        const notifications = await registration.getNotifications({ tag: 'n-' + id })
        notifications.forEach(notification => notification.close())
      } catch { /* 지원하지 않는 브라우저에서는 무시 */ }
    }
    async function closeReadNotifications() {
      if (!('serviceWorker' in navigator)) return
      try {
        const registration = await navigator.serviceWorker.ready
        if (!active) return
        const notifications = [...await registration.getNotifications(), ...pageNotifications.values()]
        const ids = [...new Set(notifications.map(n => n.data?.nid).filter((id): id is string => typeof id === 'string'))]
        for (let i = 0; i < ids.length; i += 50) {
          const batch = ids.slice(i, i + 50)
          const { data, error } = await supabase.from('notifications').select('id, is_read')
            .eq('user_id', userId).in('id', batch)
          if (!active) return
          if (error || !data) continue // 조회 실패를 삭제된 알림으로 판단하지 않는다.
          const unread = new Set(data.filter(n => !n.is_read).map(n => n.id))
          const readIds = new Set(batch.filter(id => !unread.has(id)))
          notifications.filter(n => readIds.has(n.data?.nid)).forEach(n => n.close())
          readIds.forEach(id => pageNotifications.delete(id))
          setToasts(t => t.filter(n => !readIds.has(n.id)))
        }
        // nid 없는 구형 OS 알림: 한 번에 5건씩 조회하고 오류 시 유지한다.
        const legacy = notifications.filter(n => !n.data?.nid)
        for (let i = 0; i < legacy.length && active; i += 5) {
          await Promise.all(legacy.slice(i, i + 5).map(async notification => {
            let query = supabase.from('notifications').select('id')
              .eq('user_id', userId).eq('title', notification.title).eq('is_read', false)
            if (typeof notification.data?.link === 'string' && notification.data.link) {
              query = query.eq('link', notification.data.link)
            }
            const { data, error } = await query.limit(1)
            if (active && !error && data && data.length === 0) notification.close()
          }))
        }
      } catch { /* 오프라인 등 조회 실패 시 유지 */ }
    }
    function onVisibilityChange() {
      if (document.visibilityState === 'visible') void closeReadNotifications()
    }
    void closeReadNotifications()
    document.addEventListener('visibilitychange', onVisibilityChange)
    const ch = supabase.channel('notif-popup-' + profile.id)
      .on('postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'notifications', filter: `user_id=eq.${profile.id}` },
        (payload) => {
          playNotifySound() // 새 알림 도착 소리 (알림 페이지에서 끌 수 있음)
          const n = payload.new as NewNotif
          const title = n.title || '새 알림'
          const body = n.body || ''
          const link = n.link || undefined
          const id = n.id || String(Date.now())
          // 1) OS 알림 팝업 (허용된 경우 — 백그라운드에서도 표시)
          try {
            if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
              const notif = new Notification(title, { body, icon: '/icons/icon-192.png', tag: 'n-' + id, data: { nid: n.id, link } })
              pageNotifications.get(id)?.close()
              pageNotifications.set(id, notif)
              notif.onclick = () => { if (n.id) void markNotificationsRead(userId, { ids: [n.id] }); window.focus(); if (link) router.push(resolveNotifLink(link, title, body)); notif.close() }
            }
          } catch { /* 무시 */ }
          // 2) 앱 내 토스트 팝업 (앱을 보고 있을 때)
          setToasts(t => [...t.filter(x => x.id !== id), { id, title, body, link }])
          setTimeout(() => setToasts(t => t.filter(x => x.id !== id)), 6000)
        })
      .on('postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'notifications', filter: `user_id=eq.${userId}` },
        (payload) => {
          const n = payload.new as NewNotif
          if (!n.id || n.is_read !== true) return
          void closeNotification(n.id)
          setToasts(t => t.filter(toast => toast.id !== n.id))
        })
      .subscribe(status => {
        // 재연결 중 놓친 UPDATE도 보완한다.
        if (status === 'SUBSCRIBED') void closeReadNotifications()
      })
    return () => {
      active = false
      document.removeEventListener('visibilitychange', onVisibilityChange)
      pageNotifications.forEach(notification => notification.close())
      supabase.removeChannel(ch)
    }
  }, [profile?.id, router])

  if (toasts.length === 0 && !needEnable) return null
  return (
    <div className="fixed top-4 right-4 z-[100] flex flex-col gap-2 w-80 max-w-[92vw]">
      {needEnable && (
        <div className="bg-green-600 text-white shadow-lg rounded-xl px-4 py-3 flex items-center gap-3">
          <span className="text-lg">🔔</span>
          <div className="flex-1 text-xs leading-snug">알림을 켜면 앱을 꺼도 새 소식이 PC·휴대폰에 팝업으로 떠요.</div>
          <button onClick={enablePush} className="bg-white text-green-700 text-xs font-bold px-3 py-1.5 rounded-lg flex-shrink-0">켜기</button>
          <button onClick={() => setNeedEnable(false)} className="text-white/70 text-lg leading-none flex-shrink-0">&times;</button>
        </div>
      )}
      {toasts.map(t => (
        <button key={t.id}
          onClick={() => { if (uid) void markNotificationsRead(uid, { ids: [t.id] }); if (t.link) router.push(resolveNotifLink(t.link, t.title, t.body)); setToasts(x => x.filter(y => y.id !== t.id)) }}
          className="text-left bg-white border border-gray-200 shadow-lg rounded-xl px-4 py-3 hover:bg-gray-50 transition-colors">
          <div className="flex items-start gap-2">
            <span className="text-lg leading-none">🔔</span>
            <div className="min-w-0 flex-1">
              <p className="text-sm font-semibold text-gray-900 truncate">{t.title}</p>
              {t.body && <p className="text-xs text-gray-500 mt-0.5 line-clamp-2">{t.body}</p>}
            </div>
          </div>
        </button>
      ))}
    </div>
  )
}
