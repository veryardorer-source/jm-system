import { supabase } from '@/lib/supabase'

// API 실패 시에도 기존 읽음 처리를 유지한다(닫기 푸시는 생략됨).
export async function markNotificationsRead(userId: string, selection: { ids: string[] } | { all: true; type: string }) {
  try {
    const response = await fetch('/api/push/read', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(selection),
    })
    if (response.ok) return
  } catch { /* 기존 Supabase 경로로 재시도 */ }
  let query = supabase.from('notifications').update({ is_read: true }).eq('user_id', userId).eq('is_read', false)
  if ('ids' in selection) query = query.in('id', selection.ids)
  else query = query.eq('type', selection.type)
  await query
}
