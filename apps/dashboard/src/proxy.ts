import { createServerClient } from '@supabase/ssr'
import { NextResponse, type NextRequest } from 'next/server'
import { requireAdminJson, requireAdminRedirect } from '@/lib/auth-context'

// Middleware de sesión Supabase: refresca la cookie y protege rutas de admin.
export async function proxy(request: NextRequest) {
  let supabaseResponse = NextResponse.next({ request })

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll()
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value))
          supabaseResponse = NextResponse.next({ request })
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, options)
          )
        },
      },
    }
  )

  const { data: { user } } = await supabase.auth.getUser()
  const { pathname } = request.nextUrl

  // APIs de administración: requieren sesión válida y rol 'admin' (siempre JSON, nunca redirect).
  if (pathname === '/api/admin' || pathname.startsWith('/api/admin/')) {
    if (request.method === 'OPTIONS') {
      return supabaseResponse
    }
    const denied = await requireAdminJson(supabase, user)
    return denied ?? supabaseResponse
  }

  // Rutas de administración: solo rol 'admin'.
  if (pathname.startsWith('/admin')) {
    const redirected = await requireAdminRedirect(supabase, request, user)
    if (redirected) return redirected
  }

  // APIs de configuración: solo rol 'admin' (JSON), excepto GET /api/settings/pricing que usa PublishPanel.
  if (pathname === '/api/settings' || pathname.startsWith('/api/settings/')) {
    const isPublicPricingRead =
      request.method === 'GET' && pathname === '/api/settings/pricing'
    if (request.method === 'OPTIONS' || isPublicPricingRead) {
      return supabaseResponse
    }
    const denied = await requireAdminJson(supabase, user)
    return denied ?? supabaseResponse
  }

  // Páginas de configuración: solo rol 'admin'.
  if (pathname === '/settings' || pathname.startsWith('/settings/')) {
    const redirected = await requireAdminRedirect(supabase, request, user)
    if (redirected) return redirected
  }

  return supabaseResponse
}

export const config = {
  matcher: [
    '/((?!_next/static|_next/image|favicon.ico|api/health(?:/.*)?|api/webhooks/.*|api/worker/.*|api/cron/.*|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)',
  ],
}
