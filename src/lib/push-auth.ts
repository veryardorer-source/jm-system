import { createServerClient } from '@supabase/ssr'
import { cookies } from 'next/headers'

export async function getPushUser() {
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

