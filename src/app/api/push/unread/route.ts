import { NextRequest, NextResponse } from 'next/server'
import { getPushUser } from '@/lib/push-auth'
import { createAdminClient } from '@/lib/supabase-admin'

export const runtime = 'nodejs'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function parseIds(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > 50 ||
    !value.every(id => typeof id === 'string' && UUID.test(id))) return null
  return [...new Set(value.map(id => (id as string).toLowerCase()))]
}


export async function GET(req: NextRequest) {
  const user = await getPushUser()
  if (!user) return NextResponse.json({ error: '인증 필요' }, { status: 401 })
  if (req.nextUrl.searchParams.get('legacy') === '1') {
    const title = req.nextUrl.searchParams.get('title')
    const link = req.nextUrl.searchParams.get('link')
    if (!title?.trim() || title.length > 120 || !link?.startsWith('/') || link.length > 300) {
      return NextResponse.json({ error: 'title 또는 link 오류' }, { status: 400 })
    }
    const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString()
    const { count, error } = await createAdminClient().from('notifications')
      .select('id', { count: 'exact', head: true }).eq('user_id', user.id).eq('is_read', false)
      .eq('title', title).eq('link', link).gte('created_at', since)
    if (error || count === null) return NextResponse.json({ error: '알림 조회 실패' }, { status: 500 })
    return NextResponse.json({ unread: count }, { headers: { 'Cache-Control': 'no-store' } })
  }
  const ids = parseIds(req.nextUrl.searchParams.get('ids')?.split(','))
  if (!ids) return NextResponse.json({ error: 'UUID ids 1~50개 필요' }, { status: 400 })
  const { data, error } = await createAdminClient().from('notifications')
    .select('id').eq('user_id', user.id).in('id', ids).eq('is_read', false)
  if (error) return NextResponse.json({ error: '알림 조회 실패' }, { status: 500 })
  return NextResponse.json({ unread: (data || []).map(n => n.id) }, { headers: { 'Cache-Control': 'no-store' } })
}

export { markPushRead as POST } from '@/lib/push-read'
