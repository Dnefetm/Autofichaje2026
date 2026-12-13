import { NextResponse, type NextRequest } from 'next/server'

export interface AuthContext {
  userId: string
  orgId: string
  role: string | null
}

export type AuthContextResult =
  | { ok: true; context: AuthContext }
  | { ok: false; status: 401 | 503; error: string }

export interface AuthSupabaseLike {
  auth: {
    getUser: () => Promise<{ data: { user: { id: string } | null } }>
  }
  rpc: (fn: string) => PromiseLike<{ data: unknown; error: unknown }>
}

/**
 * Resuelve `{ userId, orgId, role }` sobre la sesión actual (`auth.getUser()` + `current_rol()`).
 * Mantiene `orgId: 'default'` durante H1–H3 y prepara el contrato H4 sin alterar rutas existentes.
 */
export async function resolveAuthContext(
  supabase: AuthSupabaseLike,
  preloadedUser?: { id: string } | null
): Promise<AuthContextResult> {
  const user =
    preloadedUser !== undefined
      ? preloadedUser
      : (await supabase.auth.getUser()).data.user

  if (!user) {
    return { ok: false, status: 401, error: 'No autorizado' }
  }

  const { data: rol, error: rolError } = await supabase.rpc('current_rol')
  if (rolError) {
    return { ok: false, status: 503, error: 'No se pudo verificar el rol' }
  }

  return {
    ok: true,
    context: {
      userId: user.id,
      orgId: 'default',
      role: typeof rol === 'string' ? rol : null,
    },
  }
}

/**
 * Exige rol `admin` en rutas API devolviendo JSON (`401`/`503`/`403`) o `null` si procede.
 */
export async function requireAdminJson(
  supabase: AuthSupabaseLike,
  preloadedUser?: { id: string } | null
): Promise<NextResponse | null> {
  const auth = await resolveAuthContext(supabase, preloadedUser)
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status })
  }
  if (auth.context.role !== 'admin') {
    return NextResponse.json(
      { error: 'Prohibido: se requiere rol admin' },
      { status: 403 }
    )
  }
  return null
}

/**
 * Exige rol `admin` en páginas SSR devolviendo redirect (`/login` o `/`) o `null` si procede.
 */
export async function requireAdminRedirect(
  supabase: AuthSupabaseLike,
  request: NextRequest,
  preloadedUser?: { id: string } | null
): Promise<NextResponse | null> {
  const auth = await resolveAuthContext(supabase, preloadedUser)
  if (!auth.ok && auth.status === 401) {
    const url = request.nextUrl.clone()
    url.pathname = '/login'
    url.searchParams.set('next', request.nextUrl.pathname)
    return NextResponse.redirect(url)
  }
  if (!auth.ok || auth.context.role !== 'admin') {
    const url = request.nextUrl.clone()
    url.pathname = '/'
    return NextResponse.redirect(url)
  }
  return null
}
