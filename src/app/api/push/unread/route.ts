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
  const ids = parseIds(req.nextUrl.searchParams.get('ids')?.split(','))
  if (!ids) return NextResponse.json({ error: 'UUID ids 1~50개 필요' }, { status: 400 })
  const { data, error } = await createAdminClient().from('notifications')
    .select('id').eq('user_id', user.id).in('id', ids).eq('is_read', false)
  if (error) return NextResponse.json({ error: '알림 조회 실패' }, { status: 500 })
  return NextResponse.json({ unread: (data || []).map(n => n.id) }, { headers: { 'Cache-Control': 'no-store' } })
}

export { markPushRead as POST } from '@/lib/push-read'
