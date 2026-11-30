import { NextRequest, NextResponse } from 'next/server'
import webpush from 'web-push'
import { getPushUser } from '@/lib/push-auth'
import { createAdminClient, cleanEnv } from '@/lib/supabase-admin'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export async function markPushRead(req: NextRequest) {
  const user = await getPushUser()
  if (!user) return NextResponse.json({ error: '인증 필요' }, { status: 401 })
  const body = await req.json().catch(() => null)
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json({ error: '잘못된 요청' }, { status: 400 })
  }
  const { ids, links, all, type } = body
  if ((ids !== undefined && (!Array.isArray(ids) || ids.length < 1 || ids.length > 100 || !ids.every((id: unknown) => typeof id === 'string' && UUID.test(id)))) ||
    (links !== undefined && (!Array.isArray(links) || links.length < 1 || links.length > 5 || !links.every((link: unknown) => typeof link === 'string' && link.startsWith('/') && !link.startsWith('//') && link.length <= 300))) ||
    (all !== undefined && typeof all !== 'boolean') ||
    (type !== undefined && (typeof type !== 'string' || !type.trim())) ||
    (ids === undefined && links === undefined && all !== true)) {
    return NextResponse.json({ error: '알림 선택 조건 오류' }, { status: 400 })
  }

  const admin = createAdminClient()
  let query = admin.from('notifications').update({ is_read: true })
    .eq('user_id', user.id).eq('is_read', false)
  // 여러 조건을 함께 보내면 교집합에만 적용한다.
  if (ids) query = query.in('id', ids)
  if (links) query = query.in('link', links)
  if (type !== undefined) query = query.eq('type', type)
  const { data, error } = await query.select('id')
  if (error) return NextResponse.json({ error: '읽음 처리 실패' }, { status: 500 })
  const changed = data || []
  const pub = cleanEnv(process.env.VAPID_PUBLIC_KEY)
  const priv = cleanEnv(process.env.VAPID_PRIVATE_KEY)
  if (changed.length && pub && priv) {
    // 읽음 저장 성공 뒤의 푸시 실패는 저장 결과를 되돌리지 않는다.
    try {
      webpush.setVapidDetails(cleanEnv(process.env.VAPID_SUBJECT) || 'mailto:admin@example.com', pub, priv)
      const { data: subs } = await admin.from('push_subscriptions').select('*').eq('user_id', user.id)
      const payload = JSON.stringify({ type: 'close', nids: changed.slice(0, 100).map(n => n.id) })
      await Promise.all((subs || []).map(async sub => {
        try {
          // Apple 무표시 푸시는 구독 취소 위험이 있어 앱 복귀 시 정리한다.
          if (new URL(sub.endpoint).hostname === 'web.push.apple.com') return
          await webpush.sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, payload,
            { TTL: 86400, urgency: 'normal', timeout: 3000 })
        } catch (e: unknown) {
          const code = (e as { statusCode?: number })?.statusCode
          if (code === 404 || code === 410) await admin.from('push_subscriptions').delete()
            .eq('user_id', user.id).eq('endpoint', sub.endpoint)
        }
      }))
    } catch { /* 앱 시작/복귀 시 읽음 상태 재확인으로 보완 */ }
  }
  return NextResponse.json({ ok: true, changed: changed.length })
}
