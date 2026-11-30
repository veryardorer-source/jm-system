import { createServerClient } from '@supabase/ssr'
import { NextRequest, NextResponse } from 'next/server'
import { cookies } from 'next/headers'
import { createAdminClient } from '@/lib/supabase-admin'

export const runtime = 'nodejs'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function parseIds(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > 50 ||
    !value.every(id => typeof id === 'string' && UUID.test(id))) return null
  return [...new Set(value.map(id => (id as string).toLowerCase()))]
}

async function getUser() {
  const cookieStore = await cookies()
  const authClient = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    { cookies: {
      getAll() { return cookieStore.getAll() },
      setAll(values) { values.forEach(({ name, value, options }) => cookieStore.set(name, value, options)) },
    } }
  )
  const { data: { user } } = await authClient.auth.getUser()
  return user
}

export async function GET(req: NextRequest) {
  const user = await getUser()
  if (!user) return NextResponse.json({ error: '인증 필요' }, { status: 401 })
  const ids = parseIds(req.nextUrl.searchParams.get('ids')?.split(','))
  if (!ids) return NextResponse.json({ error: 'UUID ids 1~50개 필요' }, { status: 400 })
  const { data, error } = await createAdminClient().from('notifications')
    .select('id').eq('user_id', user.id).in('id', ids).eq('is_read', false)
  if (error) return NextResponse.json({ error: '알림 조회 실패' }, { status: 500 })
  return NextResponse.json({ unread: (data || []).map(n => n.id) }, { headers: { 'Cache-Control': 'no-store' } })
}

export async function POST(req: NextRequest) {
  const user = await getUser()
  if (!user) return NextResponse.json({ error: '인증 필요' }, { status: 401 })
  const body = await req.json().catch(() => null)
  const ids = parseIds(body?.ids)
  if (!ids) return NextResponse.json({ error: 'UUID ids 1~50개 필요' }, { status: 400 })
  const { error } = await createAdminClient().from('notifications')
    .update({ is_read: true }).eq('user_id', user.id).in('id', ids)
  if (error) return NextResponse.json({ error: '읽음 처리 실패' }, { status: 500 })
  return NextResponse.json({ ok: true })
}
