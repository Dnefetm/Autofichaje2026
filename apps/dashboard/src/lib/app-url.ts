/**
 * Resuelve la URL base interna de la aplicación para auto-llamadas servidor→servidor
 * (p.ej. dispatchWorker y encadenamiento after() en /api/worker/process).
 *
 * Prioridad:
 * 1. INTERNAL_APP_URL (entornos VPS/Coolify o explícitos; valida/normaliza esquema http(s)://)
 * 2. VERCEL_PROJECT_PRODUCTION_URL (dominio estable de producción en Vercel, evita Deployment Protection)
 * 3. VERCEL_URL (fallback de preview/deploy en Vercel)
 * 4. http://127.0.0.1:${PORT || 3000} en Linux/Docker (o localhost en Windows)
 *
 * Nota: 100% JS puro sin imports de Node porque dispatch-worker.ts es importado
 * transitivamente por Client Components.
 */
function normalizeBaseUrl(raw: string, defaultScheme: 'http' | 'https'): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  return `${defaultScheme}://${trimmed}`;
}

export function getInternalAppUrl(): string {
  const internal = process.env.INTERNAL_APP_URL?.trim();
  if (internal) {
    return normalizeBaseUrl(internal, 'http');
  }

  const vercelProd = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
  if (vercelProd) {
    return normalizeBaseUrl(vercelProd, 'https');
  }

  const vercelUrl = process.env.VERCEL_URL?.trim();
  if (vercelUrl) {
    return normalizeBaseUrl(vercelUrl, 'https');
  }

  const port = process.env.PORT || '3000';
  const host =
    typeof process !== 'undefined' && process.platform === 'win32'
      ? 'localhost'
      : '127.0.0.1';
  return `http://${host}:${port}`;
}
