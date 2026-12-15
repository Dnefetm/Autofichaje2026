// =============================================================================
// WORKER OFICIAL Y UNICO (Vercel). Esta es la fuente de verdad para los jobs.
// El worker standalone de Render/Docker (apps/worker) fue RETIRADO y NO se
// reactivara. Ver apps/worker/DEPRECATED.md. Toda la logica de jobs vive aqui.
// =============================================================================
import { NextRequest, NextResponse, after } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';
import { MeliAdapter } from '@gestor/adapters/meli';
import { MeliTokenManager } from '@gestor/adapters/meli-tokens';
import { SKU_Service } from '@gestor/shared/sku-service';
import { AutomationManager } from '@gestor/sync/automations';
import { runReconciliation } from '@gestor/sync/reconciliation';
import { checkPublishDuplicates } from '@/lib/publish-duplicates';
import { normalizeReplicationPolicies, syncReplicationBatchProgress } from '@/lib/replication-batch';
import { getInternalAppUrl } from '@/lib/app-url';
import { registrarAuditoria } from '@/lib/auditoria';
import logger from '@/lib/logger';
import axios from 'axios';

export const dynamic = 'force-dynamic';
export const maxDuration = 60; // Vercel Hobby permite hasta 60s

const BATCH_SIZE = 10;
// V130 (jobs resumibles): tamaños de chunk por fase del catálogo.
const CATALOG_SCAN_PAGES = 20;        // páginas por invocación en la fase scan
const CATALOG_UPSERT_CHUNK = 500;     // ítems por invocación en la fase upsert (bajado de 1000 → 500 para no pasarse de 60s y evitar el 504)
const CATALOG_RECONCILE_CHUNK = 1000; // ítems por invocación en la fase reconcile

export async function GET(req: NextRequest) {
const authHeader = req.headers.get('authorization');
const expectedSecret = process.env.CRON_SECRET;
if (!expectedSecret || authHeader !== `Bearer ${expectedSecret}`) {
return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
}
const startTimeMs = Date.now();

const results: any = {
timestamp: new Date().toISOString(),
ttlCleaned: 0,
tokensRefreshed: false,
jobsProcessed: 0,
jobResults: [] as any[],
errors: [] as string[],
};

try {
const now = new Date();
const currentMinute = now.getMinutes();

const { count } = await supabaseAdmin
.from('jobs')
.select('*', { count: 'exact', head: true })
.eq('status', 'pending')
.lte('scheduled_at', now.toISOString());

const isMaintenanceWindow = (currentMinute % 5 === 0);

// El catálogo, replenishment y reconciliación se evalúan por ventana de tiempo en BD
// (webhook_config) con 1 sola query en el guard de salida rápida:
//   - catalog_sync_last      → cada 12h
//   - replenishment_sync_last → cada 12h
//   - reconciliation_last    → cada 6h (desacoplada de la ventana rígida 0-2 min)
let isCatalogDue = false;
let isReplenishmentDue = false;
let isReconciliationDue = false;
try {
    const { data: rows } = await supabaseAdmin
        .from('webhook_config')
        .select('topic, updated_at')
        .in('topic', ['catalog_sync_last', 'replenishment_sync_last', 'reconciliation_last']);
    const tsPorTopic = new Map<string, number>();
    for (const r of (rows || []) as any[]) {
        tsPorTopic.set(r.topic, r.updated_at ? new Date(r.updated_at).getTime() : 0);
    }
    const catTs = tsPorTopic.get('catalog_sync_last') ?? 0;
    const repTs = tsPorTopic.get('replenishment_sync_last') ?? 0;
    const reconTs = tsPorTopic.get('reconciliation_last') ?? 0;
    isCatalogDue = (Date.now() - catTs) > 12 * 60 * 60 * 1000;
    isReplenishmentDue = (Date.now() - repTs) > 12 * 60 * 60 * 1000;
    isReconciliationDue = (Date.now() - reconTs) > 6 * 60 * 60 * 1000;
} catch { /* silencioso: si la tabla no responde, no bloquear el worker */ }

if (count === 0 && !isMaintenanceWindow && !isReconciliationDue && !isCatalogDue && !isReplenishmentDue) {
return NextResponse.json({ ...results, skipped: true, reason: 'no_jobs', ms: Date.now() - now.getTime() });
}

// Pieza 3: Lease singleton atomico (TTL 45s) para garantizar maximo 1 worker activo simultaneo
const WORKER_LEASE_TTL_MS = 45_000;
const runId = crypto.randomUUID();
let leaseAcquired = false;
let earlyResponse: NextResponse | null = null;

try {
  const leaseCutoff = new Date(Date.now() - WORKER_LEASE_TTL_MS).toISOString();
  const { data: leaseUpdated, error: leaseErr } = await supabaseAdmin
    .from('webhook_config')
    .update({ label: runId, updated_at: new Date().toISOString() })
    .eq('topic', 'worker_active_lease')
    .lt('updated_at', leaseCutoff)
    .select('topic');

  if (!leaseErr) {
    if (leaseUpdated && leaseUpdated.length > 0) {
      leaseAcquired = true;
    } else {
      const { data: existingLease, error: existingErr } = await supabaseAdmin
        .from('webhook_config')
        .select('topic')
        .eq('topic', 'worker_active_lease')
        .maybeSingle();

      if (!existingErr) {
        if (!existingLease) {
          const { error: insertLeaseErr } = await supabaseAdmin
            .from('webhook_config')
            .insert({
              topic: 'worker_active_lease',
              window_seconds: 45,
              dispatch_immediate: false,
              enabled: true,
              label: runId,
              updated_at: new Date().toISOString(),
            });
          if (!insertLeaseErr) {
            leaseAcquired = true;
          } else {
            return NextResponse.json({ ...results, skipped: true, reason: 'worker_already_running', ms: Date.now() - startTimeMs });
          }
        } else {
          return NextResponse.json({ ...results, skipped: true, reason: 'worker_already_running', ms: Date.now() - startTimeMs });
        }
      }
    }
  }
} catch {
  // Si falla la consulta al lease por error transitorio, fallar abierto para no paralizar ventas
}

try {
if (isMaintenanceWindow) {
try {
await MeliTokenManager.refreshExpiringTokens();
results.tokensRefreshed = true;
} catch (tokenErr: any) {
results.errors.push(`Token refresh failed: ${tokenErr.message}`);
}

const { count: cleanedCount } = await supabaseAdmin
.from('jobs')
.delete({ count: 'exact' })
.in('status', ['failed', 'completed'])
.lt('created_at', new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString());
results.ttlCleaned = cleanedCount || 0;

const { data: zombieData } = await supabaseAdmin.rpc('release_zombie_jobs');
if (zombieData && zombieData > 0) {
logger.info({ zombiesReleased: zombieData }, 'Reaper: jobs zombi liberados');
}
}

if (count === 0 && !isReconciliationDue && !isCatalogDue && !isReplenishmentDue) {
earlyResponse = NextResponse.json({ ...results, skipped: true, reason: 'no_jobs_maintenance_done' });
} else {

const meliAdapter = new MeliAdapter();
let totalProcessed = 0;

// Drenar la cola en lotes dentro de UNA invocación, hasta vaciarla o acercarnos
// a maxDuration=60 (margen para devolver y responder). Reemplaza el esquema
// "1 lote + re-dispatch" que no daba abasto.
while (Date.now() - startTimeMs < 25000) {
const { data: batch, error: claimErr } = await supabaseAdmin.rpc('claim_jobs', { batch_size_limit: BATCH_SIZE });
if (claimErr) {
results.errors.push(`claim_jobs RPC error: ${claimErr.message}`);
break;
}
if (!batch || batch.length === 0) break;

const doneIds = new Set<string>();
for (const job of batch) {
if (Date.now() - startTimeMs > 25000) break;
try {
const result = await processOneJob(job, meliAdapter);
if (result.done) {
results.jobResults.push({ id: job.id, type: job.type, status: 'ok' });
} else {
// Continuación (V130): re-encolar con checkpoint, sin cobrar intento si hubo progreso.
const before = JSON.stringify(job.checkpoint ?? null);
const after = JSON.stringify(result.checkpoint ?? null);
const madeProgress = after !== before;
await supabaseAdmin.from('jobs').update({
status: 'pending',
checkpoint: result.checkpoint ?? null,
scheduled_at: new Date().toISOString(),
attempts: madeProgress ? 0 : (job.attempts || 0) + 1,
}).eq('id', job.id);
results.jobResults.push({ id: job.id, type: job.type, status: 'resumed' });
}
} catch (err: any) {
results.jobResults.push({ id: job.id, type: job.type, status: 'error', error: err.message });
}
doneIds.add(job.id);
totalProcessed++;
await new Promise(r => setTimeout(r, 400));
}

// Devolver a 'pending' los jobs de este lote que no alcanzamos a procesar,
// sin cobrar intento (claim_jobs/release_zombie_jobs ya no cobran tras v127).
const unprocessed = batch.filter((j: any) => !doneIds.has(j.id)).map((j: any) => j.id);
if (unprocessed.length > 0) {
await supabaseAdmin.from('jobs').update({ status: 'pending' }).in('id', unprocessed);
}
}

results.jobsProcessed = totalProcessed;

if (isReconciliationDue) {
if (Date.now() - startTimeMs < 15000) {
try {
if (leaseAcquired) {
await supabaseAdmin
  .from('webhook_config')
  .update({ updated_at: new Date().toISOString() })
  .eq('topic', 'worker_active_lease')
  .eq('label', runId);
}
await runReconciliation();
await supabaseAdmin.from('webhook_config').upsert({
  topic: 'reconciliation_last',
  updated_at: new Date().toISOString(),
}, { onConflict: 'topic' });
(results as any).reconciliation = 'executed';
} catch (reconErr: any) {
results.errors.push(`Reconciliation failed: ${reconErr.message}`);
}
} else {
(results as any).reconciliation = 'deferred_budget';
}
}

if (isCatalogDue) {
try {
const { data: cuentas } = await supabaseAdmin
.from('marketplace_configs')
.select('id')
.in('marketplace', ['meli', 'mercadolibre']);
for (const cuenta of (cuentas || [])) {
const { data: existing } = await supabaseAdmin
.from('jobs')
.select('id')
.eq('type', 'sync_account_catalog')
.eq('status', 'pending')
.contains('payload', { marketplace_id: cuenta.id })
.maybeSingle();
if (!existing) {
await supabaseAdmin.from('jobs').insert({
type: 'sync_account_catalog',
payload: { marketplace_id: cuenta.id },
status: 'pending',
priority: 10,
});
}
}
// Marcar el encolado en webhook_config para no re-encolar hasta dentro de 12h.
await supabaseAdmin.from('webhook_config').upsert({
topic: 'catalog_sync_last',
updated_at: new Date().toISOString(),
}, { onConflict: 'topic' });
(results as any).catalog_sync_queued = true;
} catch (catalogErr: any) {
results.errors.push(`sync_account_catalog hook failed: ${catalogErr.message}`);
}
}

// CAMBIO 4+5: sembrar el carrusel de replenishment de forma AUTOMÁTICA cada 12h
// (y la primera vez de inmediato, porque replenishment_sync_last aún no existe).
// No depende del botón ni del catálogo. Una vez sembrado, el propio job se
// re-encola cada 5 min hasta recorrer todos los inventarios rezagados.
if (isReplenishmentDue) {
try {
const { data: pendReplenishment } = await supabaseAdmin
    .from('jobs')
    .select('id')
    .eq('type', 'sync_full_replenishment')
    .eq('status', 'pending')
    .limit(1);
if (!pendReplenishment || pendReplenishment.length === 0) {
    await supabaseAdmin.from('jobs').insert({
        type: 'sync_full_replenishment',
        payload: {},
        status: 'pending',
        priority: 3,
        scheduled_at: new Date().toISOString(),
    });
}
await supabaseAdmin.from('webhook_config').upsert({
    topic: 'replenishment_sync_last',
    updated_at: new Date().toISOString(),
}, { onConflict: 'topic' });
(results as any).replenishment_queued = true;
} catch (repErr: any) {
results.errors.push(`sync_full_replenishment hook failed: ${repErr.message}`);
}
}
} // fin else (procesamiento de lotes)
} finally {
if (leaseAcquired) {
  try {
    await supabaseAdmin
      .from('webhook_config')
      .update({ label: null, updated_at: '1970-01-01T00:00:00.000Z' })
      .eq('topic', 'worker_active_lease')
      .eq('label', runId);
  } catch (_) {}
}
}
if (earlyResponse) {
  return earlyResponse;
}
} catch (err: any) {
results.errors.push(`Fatal: ${err.message}`);
}

    // Auto-drenado (drain-until-empty):
    // Si quedan jobs pendientes, nos auto-despachamos saltando el lock de 10s de dispatchWorker
    // para evitar romper la cadena en lotes rápidos (< 10s).
    try {
      const { count: remaining } = await supabaseAdmin
        .from('jobs')
        .select('*', { count: 'exact', head: true })
        .eq('status', 'pending')
        .lte('scheduled_at', new Date().toISOString());

      if ((remaining || 0) > 0) {
        const baseUrl = getInternalAppUrl();
        // `after(async () => await fetch(...))` DEBE devolver una Promise para que Next.js/Vercel
        // no cierre el lambda antes de que salga la peticion. Timeout corto de 3s para garantizar
        // que el siguiente lambda arranque sin pagar doble Active CPU esperando su respuesta.
        after(async () => {
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(), 3000);
          try {
            await fetch(`${baseUrl}/api/worker/process`, {
              method: 'GET',
              headers: { 'Authorization': `Bearer ${process.env.CRON_SECRET}` },
              signal: controller.signal,
            });
          } catch {
            // AbortError esperado a los 3s o fallo transitorio de red
          } finally {
            clearTimeout(timeout);
          }
        });
      }
    } catch (_) {}

    return NextResponse.json(results);
}

async function handlePublishItem(job: any): Promise<void> {
    // Llama al motor de publicación EN MEMORIA (no HTTP externo): evita duplicar
    // la función serverless en Vercel y el doble cobro de Active CPU.
    const { POST: publishPost } = await import('@/app/api/publish/route');
    const req = new NextRequest('http://localhost/api/publish', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(job.payload || {}),
    });
    const res = await publishPost(req);
    const json = await res.json().catch(() => ({}));
    if (res.status >= 400) {
        throw new Error(`PUBLISH_FAILED status=${res.status}: ${json?.error || json?.message || 'error desconocido'}`);
    }
    const _result = {
        item_id: json?.item_id || json?.trace?.paso_12_creacion?.item_id || null,
        user_product_id: json?.user_product_id || null,
        precio:
            json?.price ??
            json?.trace?.paso_11_body_final?.price ??
            json?.trace?.paso_5_1_precio_prepublicacion?.sale_price ??
            null,
        stock:
            json?.stock ??
            json?.trace?.paso_12_meli_raw?.available_quantity ??
            json?.trace?.paso_11_body_final?.available_quantity ??
            json?.trace?.paso_4_stock?.stock ??
            null,
        compat_enviadas: json?.trace?.paso_12_5_compatibilidades?.enviadas ?? 0,
        compat_creadas: json?.trace?.paso_12_5_compatibilidades?.created_compatibilities_count ?? null,
        compat_error: json?.trace?.paso_12_5_compatibilidades?.error ?? null,
        compat_warnings: json?.trace?.paso_12_5_compatibilidades?.warnings ?? [],
    };
    try {
        await supabaseAdmin
            .from('jobs')
            .update({ payload: { ...(job.payload || {}), _result } })
            .eq('id', job.id);
    } catch {
        // Best-effort: nunca fallar un job publicado por guardar _result
    }
}

// Fase 1 (catálogo): reintenta el optin cuando la tradicional estaba en paused
// (picture_download_pending) al publicar. Escala de backoff 3min → 8min → 20min.
async function handleCatalogOptin(job: any, meli: MeliAdapter): Promise<{ done: boolean; rescheduled?: boolean }> {
    const { publicacion_id, item_id, marketplace_id, catalog_product_id } = job.payload || {};
    if (!item_id || !catalog_product_id) {
        throw new Error('catalog_optin: item_id o catalog_product_id faltante');
    }

    // 1. Estado actual de la tradicional.
    const item = await (meli as any).getItem(marketplace_id, item_id);

    if (!item || item.status !== 'active') {
        // Aún en paused: reprogramar con backoff progresivo (no usar la lógica
        // genérica de reintentos, que pisaría el scheduled_at).
        const intento = Number(job.payload.intento || 0);
        const backoffNext = [180_000, 480_000, 1_200_000]; // 3min, 8min, 20min
        if (intento >= backoffNext.length) {
            const failMsg = `Optin de catálogo: la tradicional ${item_id} sigue sin activarse tras ${intento + 1} reintentos.`;
            await supabaseAdmin.from('jobs').update({
                status: 'failed',
                error_log: failMsg,
            }).eq('id', job.id);
            try {
                const { data: rbRows } = await supabaseAdmin
                    .from('replication_batch_items')
                    .update({
                        status: 'optin_failed',
                        error_code: 'optin_timeout',
                        error_message: 'Tradicional creada y viva; MeLi no activó imágenes a tiempo para optin de catálogo tras 4 intentos',
                        updated_at: new Date().toISOString(),
                    })
                    .eq('target_item_id', item_id)
                    .eq('status', 'waiting_optin')
                    .select('batch_id');
                for (const bid of new Set((rbRows || []).map((r: any) => r.batch_id).filter(Boolean))) {
                    await syncReplicationBatchProgress(supabaseAdmin, bid as string);
                }
            } catch { /* no bloqueante */ }
            return { done: true, rescheduled: true };
        }
        await supabaseAdmin.from('jobs').update({
            status: 'pending',
            payload: { ...(job.payload || {}), intento: intento + 1 },
            scheduled_at: new Date(Date.now() + backoffNext[intento]).toISOString(),
        }).eq('id', job.id);
        return { done: true, rescheduled: true };
    }

    // 2. Tradicional activa → ejecutar optin.
    let createdCatalog: any = null;
    try {
        createdCatalog = await (meli as any).optinCatalogListing(marketplace_id, {
            item_id,
            catalog_product_id,
        });
    } catch (optinErr: any) {
        const msg = String(optinErr?.message || optinErr || '');
        const isTransient = /must be active|picture_download_pending|429|(?:\b(?:500|502|503|504)\b|status\s*code\s*5\d\d|http\s*5\d\d)|timeout|ECONNRESET|ETIMEDOUT|fetch failed/i.test(msg);
        if (isTransient) {
            throw optinErr;
        }
        // Rechazo definitivo 400 (ej. catalog_product_id.invalid / domain mismatch): no reintentar ni dejar waiting_optin.
        await supabaseAdmin.from('jobs').update({
            status: 'failed',
            attempts: (job.attempts || 0) + 1,
            processed_at: new Date().toISOString(),
            error_log: `Optin catálogo rechazado definitivo: ${msg}`.slice(0, 1500),
        }).eq('id', job.id);
        try {
            const { data: rbRows } = await supabaseAdmin
                .from('replication_batch_items')
                .update({
                    status: 'optin_failed',
                    error_code: /domain|catalog_product_id\.invalid/i.test(msg) ? 'catalog_domain_mismatch' : 'optin_rejected',
                    error_message: `Tradicional creada; catálogo rechazado por MeLi: ${msg}`.slice(0, 1500),
                    updated_at: new Date().toISOString(),
                })
                .eq('target_item_id', item_id)
                .eq('status', 'waiting_optin')
                .select('batch_id');
            for (const bid of new Set((rbRows || []).map((r: any) => r.batch_id).filter(Boolean))) {
                await syncReplicationBatchProgress(supabaseAdmin, bid as string);
            }
        } catch { /* no bloqueante */ }
        if (job.payload?.pause_after_optin) {
            if (job.payload?.zero_stock_after_optin) {
                try { await meli.updateStock(marketplace_id, [{ itemId: item_id, quantity: 0 }]); } catch { /* best-effort */ }
            }
            try { await meli.pauseListing(marketplace_id, item_id); } catch { /* best-effort */ }
        }
        return { done: true };
    }

    // 3. Persistir el catálogo (pasos que se saltaron al diferir el optin).
    const { data: tradPub } = await supabaseAdmin
        .from('publicaciones_externas')
        .select('marketplace_id, titulo, precio_venta, stock_publicado, listing_type_id, category_id, free_shipping, shipping_mode, seller_sku, external_item_id')
        .eq('id', publicacion_id)
        .single();

    const catItemId = createdCatalog?.item_id || createdCatalog?.id;
    if (catItemId) {
        const { data: catPub } = await supabaseAdmin
            .from('publicaciones_externas')
            .upsert({
                marketplace_id,
                external_item_id: catItemId,
                user_product_id: createdCatalog.user_product_id ?? null,
                external_variation_id: '0',
                titulo: createdCatalog.title ?? tradPub?.titulo ?? null,
                precio_venta: tradPub?.precio_venta ?? null,
                stock_publicado: tradPub?.stock_publicado ?? 0,
                status_externo: createdCatalog.status ?? 'active',
                permalink: createdCatalog.permalink ?? null,
                listing_type_id: tradPub?.listing_type_id ?? null,
                category_id: tradPub?.category_id ?? null,
                tipo_publicacion: 'catalogo',
                id_publicacion_padre: tradPub?.external_item_id ?? item_id,
                id_producto_catalogo: catalog_product_id,
                par_item_id: item_id,
                es_fuente_stock: false,
                free_shipping: !!(tradPub?.free_shipping),
                shipping_mode: tradPub?.shipping_mode ?? null,
                seller_sku: tradPub?.seller_sku ?? null,
                condition: 'new',
                actualizado_el: new Date().toISOString(),
            }, { onConflict: 'marketplace_id,external_item_id,external_variation_id' })
            .select('id')
            .single();

        // Copiar el mapeo del padre al catálogo.
        const { data: mapeoPadre } = await supabaseAdmin
            .from('mapeo_publicacion_articulo')
            .select('articulo_id, cantidad_requerida, sincronizar_stock')
            .eq('publicacion_id', publicacion_id);
        if (catPub?.id && mapeoPadre?.length) {
            for (const m of mapeoPadre) {
                await supabaseAdmin.from('mapeo_publicacion_articulo').upsert({
                    publicacion_id: catPub.id,
                    articulo_id: m.articulo_id,
                    cantidad_requerida: m.cantidad_requerida,
                    sincronizar_stock: m.sincronizar_stock,
                }, { onConflict: 'publicacion_id,articulo_id' });
            }
        }

        // Vincular par_item_id en la tradicional padre.
        await supabaseAdmin.from('publicaciones_externas')
            .update({ par_item_id: catItemId })
            .eq('id', publicacion_id);

        // Recalcular contadores de catálogo/asociadas (no bloqueante)
        try {
            const pairIds = [item_id, catItemId];
            await supabaseAdmin.rpc('recalcular_catalog_count', { p_account_id: marketplace_id, p_item_ids: pairIds });
            await supabaseAdmin.rpc('recalcular_associated_count', { p_account_id: marketplace_id, p_item_ids: pairIds });
        } catch { /* no bloqueante */ }

        // Sincronizar lote de replicación si venía esperando optin
        try {
            const { data: rbRows } = await supabaseAdmin
                .from('replication_batch_items')
                .update({
                    status: 'completed',
                    target_catalog_item_id: catItemId,
                    updated_at: new Date().toISOString(),
                })
                .eq('target_item_id', item_id)
                .eq('status', 'waiting_optin')
                .select('batch_id');
            for (const bid of new Set((rbRows || []).map((r: any) => r.batch_id).filter(Boolean))) {
                await syncReplicationBatchProgress(supabaseAdmin, bid as string);
            }
        } catch { /* no bloqueante */ }
    }

    // Si la publicación se solicitó pausada / con stock 0, aplicarlo ahora que terminó el optin.
    const pauseAfter = Boolean(job.payload?.pause_after_optin);
    const zeroStockAfter = Boolean(job.payload?.zero_stock_after_optin);
    if (pauseAfter) {
        try {
            let finalStock: number | null = null;
            if (zeroStockAfter) {
                try {
                    const stRes = await meli.updateStock(marketplace_id, [{ itemId: item_id, quantity: 0 }]);
                    if (stRes?.[0]?.status === 'success') finalStock = 0;
                } catch { /* best-effort antes de pauseListing */ }
            }
            try { await meli.pauseListing(marketplace_id, item_id); } catch { /* puede estar ya pausada por stock 0 */ }
            if (catItemId) {
                try { await meli.pauseListing(marketplace_id, catItemId); } catch { /* best-effort */ }
            }
            const targetIds = [item_id, ...(catItemId ? [catItemId] : [])];
            await supabaseAdmin
                .from('publicaciones_externas')
                .update({
                    status_externo: 'paused',
                    ...(finalStock === 0 ? { stock_publicado: 0 } : {}),
                    actualizado_el: new Date().toISOString(),
                })
                .eq('marketplace_id', marketplace_id)
                .in('external_item_id', targetIds);
        } catch { /* no bloqueante: el optin ya quedó hecho */ }
    }

    return { done: true };
}

function extractDuplicateItemIdFromMeli(json: any): string | null {
    if (json?.publicacion_existente) return String(json.publicacion_existente);
    const causes = Array.isArray(json?.meli_error?.cause) ? json.meli_error.cause : [];
    for (const c of causes) {
        const refs = Array.isArray(c?.references) ? c.references : [];
        for (const r of refs) {
            const m = String(r || '').match(/MLM\d+/i);
            if (m) return m[0].toUpperCase();
        }
        const msgMatch = String(c?.message || '').match(/MLM\d+/i);
        if (msgMatch) return msgMatch[0].toUpperCase();
    }
    return null;
}

async function handleReplicateItem(
    job: any,
    meli: MeliAdapter,
): Promise<{ done: boolean; rescheduled?: boolean }> {
    const { batch_id, batch_item_id } = job.payload || {};
    if (!batch_id || !batch_item_id) {
        throw new Error('replicate_item: batch_id o batch_item_id faltante');
    }

    const [{ data: batch }, { data: batchItem }] = await Promise.all([
        supabaseAdmin.from('replication_batches').select('*').eq('id', batch_id).maybeSingle(),
        supabaseAdmin.from('replication_batch_items').select('*').eq('id', batch_item_id).maybeSingle(),
    ]);

    if (!batch || !batchItem) {
        return { done: true };
    }

    // Guardia de parada / pausa / cancelación del lote
    if (batch.status !== 'running') {
        if ((batch.status === 'cancelled' || batch.status === 'rolled_back') && batchItem.status === 'pending') {
            await supabaseAdmin
                .from('replication_batch_items')
                .update({ status: 'cancelled', updated_at: new Date().toISOString() })
                .eq('id', batchItem.id);
        }
        await syncReplicationBatchProgress(supabaseAdmin, batch.id);
        return { done: true };
    }

    if (batchItem.status !== 'pending' && batchItem.status !== 'processing') {
        await syncReplicationBatchProgress(supabaseAdmin, batch.id);
        return { done: true };
    }

    await supabaseAdmin
        .from('replication_batch_items')
        .update({ status: 'processing', updated_at: new Date().toISOString() })
        .eq('id', batchItem.id);

    const policies = normalizeReplicationPolicies(batch.policies);
    const meta = (batchItem.metadata && typeof batchItem.metadata === 'object') ? batchItem.metadata : {};

    // 1. Verificación idempotente antes de llamar a MeLi
    let sourceComponents: Array<{ articulo_id: string; cantidad_requerida: number }> = [];
    if (batchItem.source_publicacion_id) {
        const { data: srcComps } = await supabaseAdmin
            .from('mapeo_publicacion_articulo')
            .select('articulo_id, cantidad_requerida')
            .eq('publicacion_id', batchItem.source_publicacion_id);
        sourceComponents = (srcComps || [])
            .filter((c: any) => Boolean(c?.articulo_id))
            .map((c: any) => ({
                articulo_id: String(c.articulo_id),
                cantidad_requerida: Math.max(1, Number(c.cantidad_requerida || 1)),
            }));
    }

    if (!meta.force_duplicate) {
        const gtinList = meta.gtin && /^\d{8,14}$/.test(String(meta.gtin).trim()) ? [String(meta.gtin).trim()] : [];
        const dupMap = await checkPublishDuplicates(supabaseAdmin, {
            marketplace_ids: [batch.target_marketplace_id],
            articulo_id: batchItem.articulo_id || null,
            seller_sku: meta.seller_sku || null,
            gtins: gtinList,
            listing_type_id: meta.listing_type_id || 'gold_special',
            cantidad_requerida: batchItem.cantidad_requerida || 1,
            ...(sourceComponents.length > 0 ? { components: sourceComponents } : {}),
        });
        const dupStatus = dupMap[batch.target_marketplace_id];
        if (dupStatus?.level === 'exact') {
            const top = dupStatus.matches[0];
            let targetPubId: string | null = null;
            if (top?.external_item_id) {
                const { data: pRow } = await supabaseAdmin
                    .from('publicaciones_externas')
                    .select('id')
                    .eq('marketplace_id', batch.target_marketplace_id)
                    .eq('external_item_id', top.external_item_id)
                    .eq('external_variation_id', '0')
                    .maybeSingle();
                targetPubId = pRow?.id ?? null;
            }
            await supabaseAdmin
                .from('replication_batch_items')
                .update({
                    status: 'linked_existing',
                    target_publicacion_id: targetPubId,
                    target_item_id: top?.external_item_id ?? null,
                    error_message: 'Ya existía en la cuenta destino; vinculada sin duplicar',
                    updated_at: new Date().toISOString(),
                })
                .eq('id', batchItem.id);
            await syncReplicationBatchProgress(supabaseAdmin, batch.id);
            return { done: true };
        }
    }

    // 2. Buffer anti-race (stock en packs ≤ 1 -> pausar con stock 0 en secundaria)
    let forcePausedBuffer = false;
    let forceZeroStock = false;
    if (policies.stock_buffer_two_accounts && batchItem.articulo_id && !meta.force_active_single_unit) {
        const { data: inv } = await supabaseAdmin
            .from('inventory_snapshot')
            .select('physical_stock, dropship_stock, reserved_stock')
            .eq('sku', batchItem.articulo_id)
            .maybeSingle();
        if (inv) {
            const avail = Math.max(0, Number(inv.physical_stock || 0) + Number(inv.dropship_stock || 0) - Number(inv.reserved_stock || 0));
            const packQty = Math.max(1, Number(batchItem.cantidad_requerida || 1));
            const availPacks = Math.floor(avail / packQty);
            if (availPacks <= 1) {
                forcePausedBuffer = true;
                forceZeroStock = true;
            }
        }
    }

    // Throttling cortés entre ítems (anti-429)
    await new Promise(r => setTimeout(r, 250));

    // 3. Construir body para /api/publish en memoria
    const publishBody: Record<string, any> = {
        marketplace_id: batch.target_marketplace_id,
        source_marketplace_id: batch.source_marketplace_id,
        source_item_id: batchItem.source_item_id,
        ...(batchItem.articulo_id ? { articulo_id: batchItem.articulo_id } : {}),
        cantidad_requerida: batchItem.cantidad_requerida || 1,
        listing_type_id: meta.listing_type_id || 'gold_special',
        free_shipping: Boolean(meta.free_shipping),
        dry_run: false,
        force_duplicate: Boolean(meta.force_duplicate),
    };

    if (policies.price_policy === 'keep_source' && meta.source_price != null && Number(meta.source_price) > 0) {
        publishBody.price_override = Number(meta.source_price);
    }

    const overrides = (meta.overrides && typeof meta.overrides === 'object') ? meta.overrides : null;
    const approvedCatalogId = (
        overrides?.catalog_decision === 'approve' && overrides?.approved_catalog_product_id
            ? String(overrides.approved_catalog_product_id).trim()
            : null
    ) || (meta.approved_catalog_product_id ? String(meta.approved_catalog_product_id).trim() : null);

    const catalogBlockedByDecision = policies.catalog_policy === 'traditional_only'
        || overrides?.skip_catalog === true
        || overrides?.catalog_decision === 'discard';

    if (!catalogBlockedByDecision && approvedCatalogId) {
        publishBody.catalog_product_id = approvedCatalogId;
        publishBody.catalog_listing = true;
        publishBody.auto_search_catalog = false;
    } else {
        publishBody.catalog_listing = false;
        publishBody.auto_search_catalog = false;
    }

    if (policies.title_policy === 'keep_source' && batchItem.source_title) {
        publishBody.family_name_override = String(batchItem.source_title).slice(0, 60);
    }

    if (policies.initial_state_policy === 'paused' || forcePausedBuffer || Boolean(meta.create_paused)) {
        publishBody.create_paused = true;
    }
    if (forceZeroStock) {
        publishBody.stock_override = 0;
    }

    // Overrides explícitos aprobados por el operador + preservación exacta de SELLER_SKU origen
    const attrOverrides: Array<{ id: string; value_name?: string; value_id?: string }> = Array.isArray(overrides?.attribute_overrides)
        ? overrides.attribute_overrides.map((a: any) => ({ ...a }))
        : [];
    const upsertOvAttr = (id: string, valueName: string) => {
        const clean = String(valueName || '').trim();
        if (!clean) return;
        const idx = attrOverrides.findIndex(a => a.id === id);
        if (idx !== -1) attrOverrides[idx] = { id, value_name: clean };
        else attrOverrides.push({ id, value_name: clean });
    };
    if (overrides?.gtin != null && String(overrides.gtin).trim()) upsertOvAttr('GTIN', String(overrides.gtin));
    if (overrides?.brand != null && String(overrides.brand).trim()) upsertOvAttr('BRAND', String(overrides.brand));
    if (overrides?.model != null && String(overrides.model).trim()) upsertOvAttr('MODEL', String(overrides.model));
    if (overrides?.seller_sku != null && String(overrides.seller_sku).trim()) {
        upsertOvAttr('SELLER_SKU', String(overrides.seller_sku));
    } else if (!attrOverrides.some(a => a.id === 'SELLER_SKU') && meta.seller_sku && !/^[0-9a-f]{8}$/i.test(String(meta.seller_sku).trim())) {
        upsertOvAttr('SELLER_SKU', String(meta.seller_sku));
    }
    if (attrOverrides.length > 0) {
        publishBody.attribute_overrides = attrOverrides;
    }
    if (Array.isArray(overrides?.pictures) && overrides.pictures.length > 0) {
        publishBody.pictures = overrides.pictures;
    }
    if (overrides?.family_name && String(overrides.family_name).trim()) {
        publishBody.family_name_override = String(overrides.family_name).trim().slice(0, 60);
    }
    if (overrides?.category_id && String(overrides.category_id).trim()) {
        publishBody.category_id = String(overrides.category_id).trim();
    }
    if (overrides?.description != null && String(overrides.description).trim()) {
        publishBody.description_override = String(overrides.description);
    }
    if (overrides?.empty_gtin_reason && String(overrides.empty_gtin_reason).trim()) {
        publishBody.empty_gtin_reason = String(overrides.empty_gtin_reason).trim();
    }
    if (overrides?.is_kit === true) {
        publishBody.is_kit = true;
    }
    if (overrides?.skip_catalog === true) {
        publishBody.catalog_listing = false;
        publishBody.auto_search_catalog = false;
        delete publishBody.catalog_product_id;
    }

    const invokePublish = async (): Promise<{ res: { status: number }; json: any }> => {
        try {
            const { POST: publishPost } = await import('@/app/api/publish/route');
            const req = new NextRequest('http://localhost/api/publish', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(publishBody),
            });
            const res = await publishPost(req);
            const json = await res.json().catch(() => ({}));
            return { res, json };
        } catch (err: any) {
            return {
                res: { status: 500 },
                json: { ok: false, error: err?.message || String(err) },
            };
        }
    };

    let attemptRes = await invokePublish();

    // Manejo de token 401/403 con 1 refresh automático
    const rawErrText = `${attemptRes.json?.error || ''} ${attemptRes.json?.message || ''} ${(attemptRes.json?.errores || []).join(' ')}`.toLowerCase();
    const isAuth = attemptRes.res.status === 401 || attemptRes.res.status === 403 || rawErrText.includes('token') || rawErrText.includes('unauthorized');
    if (attemptRes.res.status >= 400 && isAuth) {
        try {
            await meli.refreshToken(batch.target_marketplace_id);
            attemptRes = await invokePublish();
        } catch {
            // sigue al bloqueo de auth del lote abajo
        }
        if (attemptRes.res.status >= 400) {
            await supabaseAdmin
                .from('replication_batch_items')
                .update({
                    status: 'failed_error',
                    error_code: 'auth_401',
                    error_message: attemptRes.json?.error || 'Error de autenticación/token en cuenta destino',
                    updated_at: new Date().toISOString(),
                })
                .eq('id', batchItem.id);
            await supabaseAdmin
                .from('replication_batches')
                .update({ status: 'paused_auth_error', updated_at: new Date().toISOString() })
                .eq('id', batch.id);
            await syncReplicationBatchProgress(supabaseAdmin, batch.id);
            return { done: true };
        }
    }

    // Manejo de 429 rate-limit con backoff exponencial + jitter (no cae como poison pill)
    const errAfterAuth = `${attemptRes.json?.error || ''} ${attemptRes.json?.message || ''} ${JSON.stringify(attemptRes.json?.meli_error || {})}`.toLowerCase();
    const is429 = attemptRes.res.status === 429 || errAfterAuth.includes('too_many_requests') || errAfterAuth.includes('rate limit') || errAfterAuth.includes('429');
    if (attemptRes.res.status >= 400 && is429) {
        const nextAttempt = (job.attempts || 0) + 1;
        if (nextAttempt <= 4) {
            const jitter = 100 + Math.floor(Math.random() * 400);
            const delayMs = 15_000 * Math.pow(2, nextAttempt - 1) + jitter;
            await supabaseAdmin.from('jobs').update({
                status: 'pending',
                attempts: nextAttempt,
                scheduled_at: new Date(Date.now() + delayMs).toISOString(),
                error_log: `Replicación 429: reintento ${nextAttempt}/4 en ${Math.round(delayMs / 1000)}s`,
            }).eq('id', job.id);
            await supabaseAdmin
                .from('replication_batch_items')
                .update({ status: 'pending', updated_at: new Date().toISOString() })
                .eq('id', batchItem.id);
            return { done: true, rescheduled: true };
        }
    }

    // Manejo de 409 / ítem existente referenciado
    const existingItemId = (attemptRes.res.status === 409 || attemptRes.res.status === 422)
        ? extractDuplicateItemIdFromMeli(attemptRes.json)
        : null;
    if (attemptRes.res.status === 409 && existingItemId) {
        await supabaseAdmin
            .from('replication_batch_items')
            .update({
                status: 'linked_existing',
                target_item_id: existingItemId,
                error_message: attemptRes.json?.error || 'Publicación ya existente en cuenta destino (409)',
                updated_at: new Date().toISOString(),
            })
            .eq('id', batchItem.id);
        await syncReplicationBatchProgress(supabaseAdmin, batch.id);
        return { done: true };
    }

    // Poison-pill isolation (400/422): NO reintenta ni tumba el lote
    if (attemptRes.res.status >= 400 || !attemptRes.json?.ok) {
        const errs = Array.isArray(attemptRes.json?.errores) ? attemptRes.json.errores.join(' | ') : '';
        const msg = [attemptRes.json?.error, errs].filter(Boolean).join(': ') || `HTTP ${attemptRes.res.status}`;
        const isValidation = attemptRes.res.status === 400 || attemptRes.res.status === 422;
        await supabaseAdmin
            .from('replication_batch_items')
            .update({
                status: isValidation ? 'failed_validation' : 'failed_error',
                error_code: `http_${attemptRes.res.status}`,
                error_message: msg.slice(0, 1500),
                updated_at: new Date().toISOString(),
            })
            .eq('id', batchItem.id);
        await syncReplicationBatchProgress(supabaseAdmin, batch.id);
        return { done: true };
    }

    // Éxito
    const okJson = attemptRes.json;
    const optinDeferred = Boolean(okJson.optin_pendiente ?? okJson.trace?.paso_14c_optin_diferido?.encolado);
    const optinPermanentErr = okJson.optin_error ? String(okJson.optin_error) : null;
    let targetPubId: string | null = null;
    if (okJson.item_id) {
        const { data: pRow } = await supabaseAdmin
            .from('publicaciones_externas')
            .select('id')
            .eq('marketplace_id', batch.target_marketplace_id)
            .eq('external_item_id', okJson.item_id)
            .eq('external_variation_id', '0')
            .maybeSingle();
        targetPubId = pRow?.id ?? null;
    }

    const appliedPrice = okJson.trace?.paso_9_titulo?.price_final ?? okJson.trace?.paso_3_precio?.sale_price ?? null;
    const appliedTitle = okJson.trace?.paso_9_titulo?.family_name_up || okJson.trace?.paso_9_titulo?.title_legacy || okJson.title || null;

    const finalItemStatus = optinPermanentErr ? 'optin_failed' : (optinDeferred ? 'waiting_optin' : 'completed');
    const finalErrCode = optinPermanentErr ? (/domain|catalog_product_id\.invalid/i.test(optinPermanentErr) ? 'catalog_domain_mismatch' : 'optin_rejected') : null;
    const finalErrMsg = optinPermanentErr
        ? `Tradicional creada; catálogo rechazado por MeLi: ${optinPermanentErr}`.slice(0, 1500)
        : (optinDeferred ? 'Tradicional creada; catálogo diferido en cola de optin' : null);

    await supabaseAdmin
        .from('replication_batch_items')
        .update({
            status: finalItemStatus,
            target_publicacion_id: targetPubId,
            target_item_id: okJson.item_id ?? null,
            target_catalog_item_id: okJson.item_id_catalogo ?? null,
            applied_price: appliedPrice != null ? Number(appliedPrice) : null,
            applied_title: appliedTitle,
            error_code: finalErrCode,
            error_message: finalErrMsg,
            updated_at: new Date().toISOString(),
        })
        .eq('id', batchItem.id);

    // Encolar condiciones de venta secundarias aprobadas (mismo user_product_id en destino)
    const rawLinkedConds: any[] = Array.isArray(meta.linked_conditions)
        ? meta.linked_conditions
        : (Array.isArray(overrides?.linked_conditions) ? overrides.linked_conditions : []);
    if (okJson.item_id && rawLinkedConds.length > 0) {
        const baseLt = String(publishBody.listing_type_id || 'gold_special');
        const baseFs = Boolean(publishBody.free_shipping);
        const seenCombo = new Set<string>();
        const secondaryJobs: any[] = [];
        for (const c of rawLinkedConds) {
            const lt = c?.listing_type_id === 'gold_pro' ? 'gold_pro' : (c?.listing_type_id === 'gold_special' ? 'gold_special' : null);
            if (!lt) continue;
            const fs = Boolean(c?.free_shipping);
            if (lt === baseLt && fs === baseFs) continue;
            const key = `${lt}|${fs ? '1' : '0'}`;
            if (seenCombo.has(key)) continue;
            seenCombo.add(key);

            secondaryJobs.push({
                type: 'create_linked_condition',
                status: 'pending',
                priority: 2,
                scheduled_at: new Date(Date.now() + (secondaryJobs.length + 1) * 3000).toISOString(),
                payload: {
                    marketplace_id: batch.target_marketplace_id,
                    base_item_id: okJson.item_id,
                    listing_type_id: lt,
                    free_shipping: fs,
                    price_override: c?.price_override != null && Number(c.price_override) > 0
                        ? Number(c.price_override)
                        : (appliedPrice != null && Number(appliedPrice) > 0 ? Number(appliedPrice) : undefined),
                    articulo_id: batchItem.articulo_id || undefined,
                    cantidad_requerida: batchItem.cantidad_requerida || 1,
                    batch_id: batch.id,
                    batch_item_id: batchItem.id,
                    create_paused: Boolean(forcePausedBuffer || publishBody.create_paused),
                    ...(forceZeroStock ? { stock_override: 0 } : {}),
                },
            });
            if (secondaryJobs.length >= 4) break;
        }
        if (secondaryJobs.length > 0) {
            await supabaseAdmin.from('jobs').insert(secondaryJobs);
        }
    }

    await syncReplicationBatchProgress(supabaseAdmin, batch.id);
    return { done: true };
}

async function recordLinkedConditionOutcome(
    batchItemId: string | undefined,
    entry: Record<string, any>,
): Promise<void> {
    if (!batchItemId) return;
    try {
        const { data: row } = await supabaseAdmin
            .from('replication_batch_items')
            .select('metadata')
            .eq('id', batchItemId)
            .maybeSingle();
        const meta = row?.metadata && typeof row.metadata === 'object' ? { ...row.metadata } : {};
        const prev = Array.isArray(meta.linked_conditions_results) ? meta.linked_conditions_results : [];
        meta.linked_conditions_results = [...prev.slice(-9), { ...entry, at: new Date().toISOString() }];
        await supabaseAdmin
            .from('replication_batch_items')
            .update({ metadata: meta, updated_at: new Date().toISOString() })
            .eq('id', batchItemId);
    } catch { /* trazabilidad best-effort */ }
}

async function handleCreateLinkedCondition(
    job: any,
    meli: MeliAdapter,
): Promise<{ done: boolean; rescheduled?: boolean }> {
    const p = job.payload || {};
    const {
        marketplace_id,
        base_item_id,
        listing_type_id,
        free_shipping,
        price_override,
        articulo_id,
        cantidad_requerida,
        batch_item_id,
        create_paused = false,
        stock_override,
    } = p;

    if (!marketplace_id || !base_item_id || !listing_type_id) {
        throw new Error('create_linked_condition requiere marketplace_id, base_item_id y listing_type_id');
    }

    const reqBody: Record<string, any> = {
        marketplace_id,
        item_id: base_item_id,
        listing_type_id,
        free_shipping: Boolean(free_shipping),
        ...(price_override != null && Number(price_override) > 0 ? { price_override: Number(price_override) } : {}),
        ...(articulo_id ? { articulo_id } : {}),
        ...(cantidad_requerida ? { cantidad_requerida: Number(cantidad_requerida) } : {}),
        ...(stock_override != null && Number(stock_override) > 0 ? { stock_override: Number(stock_override) } : {}),
        dry_run: false,
    };

    const invokeNewCondition = async (): Promise<{ status: number; json: any }> => {
        try {
            const { POST: newCondPost } = await import('@/app/api/publish/new-condition/route');
            const req = new NextRequest('http://localhost/api/publish/new-condition', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(reqBody),
            });
            const res = await newCondPost(req);
            const json = await res.json().catch(() => ({}));
            return { status: res.status, json };
        } catch (err: any) {
            return { status: 500, json: { ok: false, error: err?.message || String(err) } };
        }
    };

    let attemptRes = await invokeNewCondition();

    const rawErr = `${attemptRes.json?.error || ''} ${attemptRes.json?.message || ''}`.toLowerCase();
    const isAuth = attemptRes.status === 401 || attemptRes.status === 403 || rawErr.includes('token') || rawErr.includes('unauthorized');
    if (attemptRes.status >= 400 && isAuth) {
        try {
            await meli.refreshToken(marketplace_id);
            attemptRes = await invokeNewCondition();
        } catch { /* handled below */ }
    }

    const errAfterAuth = `${attemptRes.json?.error || ''} ${attemptRes.json?.message || ''}`.toLowerCase();
    const is429 = attemptRes.status === 429 || errAfterAuth.includes('too_many_requests') || errAfterAuth.includes('rate limit') || errAfterAuth.includes('429');
    if (attemptRes.status >= 400 && is429) {
        const nextAttempt = (job.attempts || 0) + 1;
        if (nextAttempt <= 4) {
            const jitter = 150 + Math.floor(Math.random() * 400);
            const delayMs = 15_000 * Math.pow(2, nextAttempt - 1) + jitter;
            await supabaseAdmin.from('jobs').update({
                status: 'pending',
                attempts: nextAttempt,
                scheduled_at: new Date(Date.now() + delayMs).toISOString(),
                error_log: `Condición enlazada 429: reintento ${nextAttempt}/4`,
            }).eq('id', job.id);
            return { done: true, rescheduled: true };
        }
    }

    if (attemptRes.status >= 400 || !attemptRes.json?.ok) {
        const errMsg = String(attemptRes.json?.error || `HTTP ${attemptRes.status}`).slice(0, 600);
        await recordLinkedConditionOutcome(batch_item_id, {
            ok: false,
            base_item_id,
            listing_type_id,
            free_shipping: Boolean(free_shipping),
            error: errMsg,
        });
        if (attemptRes.status === 400 || attemptRes.status === 422 || attemptRes.status === 409) {
            // Aislamiento poison pill: no reintentar indefinidamente
            await supabaseAdmin.from('jobs').update({
                status: 'failed',
                attempts: (job.attempts || 0) + 1,
                processed_at: new Date().toISOString(),
                error_log: `Condición rechazada (${attemptRes.status}): ${errMsg}`,
            }).eq('id', job.id);
            return { done: true, rescheduled: true };
        }
        throw new Error(errMsg);
    }

    const createdItemId = attemptRes.json.item_id;
    const createdUpId = attemptRes.json.user_product_id ?? null;
    const linkedSameUp = Boolean(attemptRes.json.linked_same_up);
    const wantsZero = stock_override != null && Number(stock_override) === 0;
    let allowZeroStock = wantsZero && !linkedSameUp;

    // Blindaje UP: nunca bajar stock a 0 si el user_product_id comparte otra condición activa
    if (allowZeroStock && createdUpId) {
        const { count: activeSiblings } = await supabaseAdmin
            .from('publicaciones_externas')
            .select('id', { count: 'exact', head: true })
            .eq('marketplace_id', marketplace_id)
            .eq('user_product_id', createdUpId)
            .eq('status_externo', 'active')
            .neq('external_item_id', createdItemId);
        if ((activeSiblings ?? 0) > 0) {
            allowZeroStock = false;
        }
    }

    if (createdItemId && (create_paused || allowZeroStock)) {
        try {
            if (allowZeroStock) {
                await meli.updateStock(marketplace_id, [{ itemId: createdItemId, quantity: 0 }]);
            }
            await meli.pauseListing(marketplace_id, createdItemId);
            await supabaseAdmin
                .from('publicaciones_externas')
                .update({
                    status_externo: 'paused',
                    ...(allowZeroStock ? { stock_publicado: 0 } : {}),
                    actualizado_el: new Date().toISOString(),
                })
                .eq('marketplace_id', marketplace_id)
                .eq('external_item_id', createdItemId);
        } catch { /* best-effort */ }
    }

    await recordLinkedConditionOutcome(batch_item_id, {
        ok: true,
        base_item_id,
        item_id: createdItemId,
        user_product_id: attemptRes.json.user_product_id ?? null,
        linked_same_up: Boolean(attemptRes.json.linked_same_up),
        listing_type_id,
        free_shipping: Boolean(free_shipping),
    });
    return { done: true };
}

async function handleSyncSellerSku(job: any, meli: MeliAdapter): Promise<void> {
    const { marketplace_id, publicacion_id, external_item_id, seller_sku } = job.payload || {};
    const cleanSku = String(seller_sku ?? '').trim();
    if (!marketplace_id || !publicacion_id || !external_item_id || !cleanSku) {
        throw new Error('sync_seller_sku requiere marketplace_id, publicacion_id, external_item_id y seller_sku');
    }
    await (meli as any).updateItem(marketplace_id, external_item_id, {
        attributes: [{ id: 'SELLER_SKU', value_name: cleanSku }],
    });
    const { error: dbErr } = await supabaseAdmin
        .from('publicaciones_externas')
        .update({ seller_sku: cleanSku, actualizado_el: new Date().toISOString() })
        .eq('id', publicacion_id);
    if (dbErr) throw new Error(`Error actualizando seller_sku local: ${dbErr.message}`);
}

async function handleCloseDeleteListingPair(job: any, meli: MeliAdapter): Promise<void> {
    const {
        marketplace_id,
        traditional_item_id = null,
        catalog_item_id = null,
        reason = 'Cierre y eliminación controlada de par tradicional/catálogo',
    } = job.payload || {};

    if (!marketplace_id || (!traditional_item_id && !catalog_item_id)) {
        throw new Error('close_delete_listing_pair requiere marketplace_id y al menos un item_id');
    }

    const processedIds: string[] = [];

    // Orden estricto MeLi: 1.º cerrar y eliminar la tradicional asociada, 2.º la de catálogo.
    if (traditional_item_id) {
        await (meli as any).closeAndDeleteListing(marketplace_id, String(traditional_item_id).trim());
        processedIds.push(String(traditional_item_id).trim());
        if (catalog_item_id) {
            await new Promise(r => setTimeout(r, 800));
        }
    }

    if (catalog_item_id) {
        await (meli as any).closeAndDeleteListing(marketplace_id, String(catalog_item_id).trim());
        processedIds.push(String(catalog_item_id).trim());
    }

    const { data: updatedPubs } = await supabaseAdmin
        .from('publicaciones_externas')
        .update({
            status_externo: 'closed',
            stock_publicado: 0,
            actualizado_el: new Date().toISOString(),
        })
        .eq('marketplace_id', marketplace_id)
        .in('external_item_id', processedIds)
        .select('id, external_item_id');

    for (const p of updatedPubs || []) {
        await registrarAuditoria(p.id, 'publicacion', 'cerrada_eliminada_controlada', {
            reason,
            traditional_item_id,
            catalog_item_id,
        });
    }
}

async function markReplicateItemFailedOnJobExhausted(job: any, errMsg: string): Promise<void> {
    if (job?.type === 'catalog_optin' && job?.payload?.item_id) {
        if (job.payload?.pause_after_optin && job.payload?.marketplace_id) {
            try {
                const meli = new MeliAdapter();
                if (job.payload?.zero_stock_after_optin) {
                    try { await meli.updateStock(job.payload.marketplace_id, [{ itemId: job.payload.item_id, quantity: 0 }]); } catch { /* best-effort */ }
                }
                try { await meli.pauseListing(job.payload.marketplace_id, job.payload.item_id); } catch { /* best-effort */ }
                await supabaseAdmin
                    .from('publicaciones_externas')
                    .update({
                        status_externo: 'paused',
                        ...(job.payload?.zero_stock_after_optin ? { stock_publicado: 0 } : {}),
                        actualizado_el: new Date().toISOString(),
                    })
                    .eq('marketplace_id', job.payload.marketplace_id)
                    .eq('external_item_id', job.payload.item_id);
            } catch { /* no bloqueante */ }
        }
        try {
            const { data: rbRows } = await supabaseAdmin
                .from('replication_batch_items')
                .update({
                    status: 'optin_failed',
                    error_code: /domain|catalog_product_id\.invalid/i.test(String(errMsg || '')) ? 'catalog_domain_mismatch' : 'optin_job_exhausted',
                    error_message: `Tradicional creada; optin falló tras reintentos: ${String(errMsg || 'Job agotó reintentos')}`.slice(0, 1500),
                    updated_at: new Date().toISOString(),
                })
                .eq('target_item_id', job.payload.item_id)
                .eq('status', 'waiting_optin')
                .select('batch_id');
            for (const bid of new Set((rbRows || []).map((r: any) => r.batch_id).filter(Boolean))) {
                await syncReplicationBatchProgress(supabaseAdmin, bid as string);
            }
        } catch { /* no bloqueante */ }
        return;
    }
    if (job?.type !== 'replicate_item' || !job?.payload?.batch_item_id || !job?.payload?.batch_id) return;
    try {
        await supabaseAdmin
            .from('replication_batch_items')
            .update({
                status: 'failed_error',
                error_code: 'job_failed',
                error_message: String(errMsg || 'Job agotó reintentos').slice(0, 1500),
                updated_at: new Date().toISOString(),
            })
            .eq('id', job.payload.batch_item_id)
            .in('status', ['pending', 'processing']);
        await syncReplicationBatchProgress(supabaseAdmin, job.payload.batch_id);
    } catch { /* no bloqueante */ }
}

async function processOneJob(job: any, meli: MeliAdapter): Promise<{ done: boolean; checkpoint?: any; rescheduled?: boolean }> {
const maxAttempts = job.max_attempts || 3;
if ((job.attempts || 0) >= maxAttempts) {
// Preservar el error real del intento anterior (no pisarlo con "Zombie killed").
const errorLog = (job.error_log && !String(job.error_log).startsWith('Zombie killed'))
? job.error_log
: `Agotados ${maxAttempts} intentos sin error registrado`;
await supabaseAdmin.from('jobs').update({ status: 'failed', error_log: errorLog }).eq('id', job.id);
await markReplicateItemFailedOnJobExhausted(job, errorLog);
return { done: true };
}

try {
let resume: { done: boolean; checkpoint?: any; rescheduled?: boolean } = { done: true };
switch (job.type) {
case 'sync_stock':
await handleSyncStock(job, meli);
if (job.payload.sku && job.payload.newStock !== undefined) {
await AutomationManager.evaluateStockRules(job.payload.sku, job.payload.newStock);
}
break;
case 'sync_price':
await handleSyncPrice(job, meli);
break;
case 'sync_stock_mapped':
await handleSyncStockMapped(job, meli);
break;
case 'pause_listing':
await meli.pauseListing(job.payload.marketplace_id, job.payload.external_item_id);
break;
case 'activate_listing':
await meli.activateListing(job.payload.marketplace_id, job.payload.external_item_id);
break;
case 'sync_item':
await meli.syncCatalogItem(job.payload.marketplace_id, job.payload.external_item_id);
break;
case 'sync_inventory':
await meli.syncInventoryPuntual(job.payload.accountId, job.payload.inventoryId);
break;
case 'sync_full_replenishment':
await handleSyncFullReplenishment(job, meli);
break;
case 'recalc_pricing_bundle':
await handleRecalcPricingBundle(job);
break;
case 'sync_account_catalog':
resume = await handleSyncAccountCatalog(job, meli);
break;
case 'process_sale':
await handleProcessSale(job, meli);
break;
case 'confirm_matching_batch':
await handleConfirmMatchingBatch(job);
break;
case 'publish_item':
await handlePublishItem(job);
break;
case 'replicate_item':
resume = await handleReplicateItem(job, meli);
break;
case 'catalog_optin':
resume = await handleCatalogOptin(job, meli);
break;
case 'sync_seller_sku':
await handleSyncSellerSku(job, meli);
break;
case 'close_delete_listing_pair':
await handleCloseDeleteListingPair(job, meli);
break;
case 'create_linked_condition':
resume = await handleCreateLinkedCondition(job, meli);
break;
default:
throw new Error(`Tipo de job no soportado: ${job.type}`);
}

if (resume.done && !resume.rescheduled) {
await supabaseAdmin.from('jobs').update({ status: 'completed', processed_at: new Date().toISOString() }).eq('id', job.id);
}
return resume;
} catch (error: any) {
const errMessage = (error.message || JSON.stringify(error)).toLowerCase();

const isAuthError = errMessage.includes('403') || errMessage.includes('forbidden') || errMessage.includes('not authorized') || errMessage.includes('token expirado') || errMessage.includes('no se pudo renovar');
if (isAuthError) {
await supabaseAdmin.from('jobs').update({ status: 'failed', attempts: (job.attempts || 0) + 1, processed_at: new Date().toISOString(), error_log: `AUTH ERROR (requiere re-autenticación en /settings): ${error.message}` }).eq('id', job.id);
return { done: true };
}

const isNotModifiable = errMessage.includes('not_modifiable') || errMessage.includes('not modifiable');
if (isNotModifiable) {
await supabaseAdmin.from('jobs').update({ status: 'failed', attempts: (job.attempts || 0) + 1, processed_at: new Date().toISOString(), error_log: `ITEM NO MODIFICABLE (fulfillment/catálogo): ${error.message}` }).eq('id', job.id);
return { done: true };
}

const isRateLimit = errMessage.includes('rate limit') || errMessage.includes('too_many_requests') || errMessage.includes('429') || errMessage.includes('too many requests');
if (isRateLimit) {
const attempts = (job.attempts || 0) + 1;
const maxRateLimitRetries = 10;
if (attempts >= maxRateLimitRetries) {
await supabaseAdmin.from('jobs').update({ status: 'failed', attempts, processed_at: new Date().toISOString(), error_log: `Rate Limit persistente tras ${attempts} intentos. Abortado.` }).eq('id', job.id);
return { done: true };
}
const backoffMs = Math.min(attempts * 2 * 60 * 1000, 15 * 60 * 1000);
await supabaseAdmin.from('jobs').update({ status: 'pending', attempts, processed_at: new Date().toISOString(), scheduled_at: new Date(Date.now() + backoffMs).toISOString(), error_log: `Rate Limit. Reintento ${attempts}/${maxRateLimitRetries} en ${Math.round(backoffMs/60000)}min.` }).eq('id', job.id);
return { done: true };
}

const isPublishFail = errMessage.includes('publish_failed');
if (isPublishFail) {
await supabaseAdmin.from('jobs').update({ status: 'failed', attempts: (job.attempts || 0) + 1, processed_at: new Date().toISOString(), error_log: error.message }).eq('id', job.id);
return { done: true };
}

const nextAttempt = (job.attempts || 0) + 1;
const isFinal = nextAttempt >= (job.max_attempts || 5);
await supabaseAdmin.from('jobs').update({ status: isFinal ? 'failed' : 'pending', attempts: nextAttempt, processed_at: new Date().toISOString(), error_log: error.message || errMessage, scheduled_at: new Date(Date.now() + Math.pow(2, nextAttempt) * 1000).toISOString() }).eq('id', job.id);

if (isFinal) {
await markReplicateItemFailedOnJobExhausted(job, error.message || errMessage);
try {
await supabaseAdmin.from('system_alerts').insert({ level: 'warning', type: 'job_dlq', message: `Job ${job.id} (${job.type}) fracasó tras ${nextAttempt} intentos.`, metadata: { job_id: job.id, final_error: error.message } });
} catch (_) { /* No fallar si system_alerts no existe */ }
}
throw error;
}
}

// V130: máquina de fases resumible para sync_account_catalog.
// Cada invocación procesa un chunk acotado y guarda su posición en job.checkpoint.
async function handleSyncAccountCatalog(job: any, meli: MeliAdapter): Promise<{ done: boolean; checkpoint?: any }> {
    const accountId = job.payload.marketplace_id;
    const cp = (job.checkpoint && typeof job.checkpoint === 'object') ? job.checkpoint : { phase: 'scan', userId: null, scrollId: null, itemIds: [], offset: 0 };

    if (cp.phase === 'scan') {
        const accessToken = await (meli as any).getAccessToken(accountId);
        let userId = cp.userId;
        if (!userId) {
            const meResp = await axios.get('https://api.mercadolibre.com/users/me', { headers: { Authorization: `Bearer ${accessToken}` } });
            userId = meResp.data.id;
        }
        const scan = await meli.getAccountItemsPage(accountId, accessToken, userId, cp.scrollId, CATALOG_SCAN_PAGES);
        const itemIds = (cp.itemIds || []).concat(scan.itemIds);
        if (scan.done) {
            return { done: false, checkpoint: { phase: 'upsert', itemIds, offset: 0 } };
        }
        return { done: false, checkpoint: { phase: 'scan', userId, scrollId: scan.scrollId, itemIds } };
    }

    if (cp.phase === 'upsert') {
        const accessToken = await (meli as any).getAccessToken(accountId);
        const sliceSize = Math.min(CATALOG_UPSERT_CHUNK, cp.itemIds.length - cp.offset);
        await meli.syncCatalogBatchFast(accountId, accessToken, cp.itemIds, cp.offset, sliceSize);
        const newOffset = cp.offset + sliceSize;
        if (newOffset >= cp.itemIds.length) {
            return { done: false, checkpoint: { phase: 'reconcile', offset: 0 } };
        }
        return { done: false, checkpoint: { phase: 'upsert', itemIds: cp.itemIds, offset: newOffset } };
    }

    if (cp.phase === 'reconcile') {
        const reconcile = await meli.reconcileClosedItems(accountId, cp.offset || 0, CATALOG_RECONCILE_CHUNK);
        const newOffset = (cp.offset || 0) + reconcile.checked;
        if (reconcile.checked < CATALOG_RECONCILE_CHUNK) {
            return { done: true };
        }
        return { done: false, checkpoint: { phase: 'reconcile', offset: newOffset } };
    }

    return { done: true };
}

// ========================================
// Handler sync_full_replenishment (raíz del bug de sugerencias congeladas).
// ========================================
// El replenishment (stock_full_total = aptas + en camino, sales_30d_full,
// shipping_urgency) SOLO se refresca por ítem (webhook) o por sync_inventory puntual.
// Las publicaciones Full de baja rotación nunca reciben webhook → quedan congeladas.
// Este job recorre los inventory_id ÚNICOS (844 en la cuenta principal, no las 2,006
// publicaciones) en un carrusel FIFO: los más rezagados primero (replenishment_updated_at
// ASC NULLS FIRST). Cada ciclo procesa un chunk acotado y se re-encola con
// scheduled_at = now() + 5 min (margen para absorber el jitter de cron-job.org),
// SIN usar after() en cadena (que quemaría la cuota de CPU de Vercel).
//
// Rate-limit medido en vivo (2026-10-22): 40 llamadas sync-uno (≈80 requests MeLi)
// en 66s con 0 errores 429. Un chunk de 20 es conservador y seguro.
const REPLENISHMENT_CHUNK = 20;
const REPLENISHMENT_RESCHEDULE_MIN = 5; // re-encolar con +5 min
const REPLENISHMENT_REZAGO_MS = 10 * 60 * 60 * 1000; // 10h: corte para considerar "rezagado"

async function handleSyncFullReplenishment(job: any, meli: MeliAdapter): Promise<void> {
    // 1. inventory_id únicos Full, más rezagados primero (FIFO por replenishment_updated_at).
    // .limit(5000): PostgREST trunca a 1,000 filas por defecto; sin esto, las ~900
    // publicaciones Full que exceden ese techo quedarían fuera del carrusel para siempre.
    const { data: pubs } = await supabaseAdmin
        .from('publicaciones_externas')
        .select('marketplace_id, inventory_id, replenishment_updated_at')
        .eq('logistic_type', 'fulfillment')
        .not('inventory_id', 'is', null)
        .limit(5000);

    // Deducir el "más rezagado" por inventory_id: si un inventory_id tiene varias
    // listings, usamos el replenishment más viejo de todas (NULL = nunca sincronizado).
    const rezagoPorInv = new Map<string, { accountId: string; inventoryId: string; ts: number }>();
    for (const p of (pubs || []) as any[]) {
        if (!p.inventory_id) continue;
        const key = `${p.marketplace_id}|${p.inventory_id}`;
        const ts = p.replenishment_updated_at ? new Date(p.replenishment_updated_at).getTime() : 0;
        const cur = rezagoPorInv.get(key);
        if (!cur || ts < cur.ts) {
            rezagoPorInv.set(key, { accountId: p.marketplace_id, inventoryId: p.inventory_id, ts });
        }
    }

    // CAMBIO 1: solo entran a la cola los inventarios REALMENTE rezagados:
    // nunca sincronizados (ts === 0) o con >10h de antigüedad. Esto garantiza que
    // la cola SE REDUZCA entre pasadas (845 → 825 → ... → 0) y el carrusel se
    // detenga limpiamente en vez de iterar para siempre (bucle infinito previo).
    const ahora = Date.now();
    const cola = [...rezagoPorInv.values()]
        .filter((inv) => inv.ts === 0 || (ahora - inv.ts) > REPLENISHMENT_REZAGO_MS)
        .sort((a, b) => a.ts - b.ts);
    const chunk = cola.slice(0, REPLENISHMENT_CHUNK);

    if (chunk.length === 0) {
        // Nada por sincronizar: no re-encolar (evita loop infinito).
        logger.info({}, 'sync_full_replenishment: sin inventarios Full rezagados');
        return;
    }

    let ok = 0;
    let errors = 0;
    for (const it of chunk) {
        try {
            await meli.syncInventoryPuntual(it.accountId, it.inventoryId);
            ok++;
        } catch (err: any) {
            errors++;
            logger.warn(
                { accountId: it.accountId, inventoryId: it.inventoryId, error: err?.message },
                'sync_full_replenishment: fallo puntual'
            );
        } finally {
            // CAMBIO 2: sello anti-bloqueo. Aunque syncInventoryPuntual falle o el
            // inventario no tenga upId (variante sin resolver, publicación cerrada),
            // sellamos replenishment_updated_at en TODAS las filas de ese
            // (accountId, inventoryId) para que el inventario avance al final de la
            // cola de 10h y no tape a los demás (head-of-line blocking). Solo toca
            // replenishment_updated_at; NO pisa stock_full_total/replenishment_suggested.
            try {
                await supabaseAdmin
                    .from('publicaciones_externas')
                    .update({ replenishment_updated_at: new Date().toISOString() })
                    .eq('marketplace_id', it.accountId)
                    .eq('inventory_id', it.inventoryId);
            } catch (selladoErr: any) {
                logger.warn(
                    { accountId: it.accountId, inventoryId: it.inventoryId, error: selladoErr?.message },
                    'sync_full_replenishment: fallo sellado anti-bloqueo'
                );
            }
        }
        // Pausa corta entre llamadas: amortigua rate-limit y no revienta el timeout de 25s.
        await new Promise((r) => setTimeout(r, 400));
    }

    // 2. Re-encolar la siguiente pasada con +5 min (solo si quedan rezagados por procesar).
    if (cola.length > chunk.length) {
        const { data: pending } = await supabaseAdmin
            .from('jobs')
            .select('id')
            .eq('type', 'sync_full_replenishment')
            .eq('status', 'pending')
            .limit(1);
        if (!pending || pending.length === 0) {
            await supabaseAdmin.from('jobs').insert({
                type: 'sync_full_replenishment',
                payload: {},
                status: 'pending',
                priority: 3,
                scheduled_at: new Date(Date.now() + REPLENISHMENT_RESCHEDULE_MIN * 60 * 1000).toISOString(),
            });
        }
    }

    logger.info({ ok, errors, restantes: cola.length - chunk.length }, 'sync_full_replenishment: chunk procesado');
}

// ========================================
// Handler recalc_pricing_bundle
// Recalcula el precio de una publicacion en la BD (fn_recalcular_precio_publicacion:
// aplica overrides / regla pricing v3, escribe publicaciones_externas y
// publication_pricing_history) y luego encola sync_price para propagar a MeLi.
// Enqueued por trg_costos_articulo_recalcular_async cuando cambia costos_articulo.
// ========================================
async function handleRecalcPricingBundle(job: any) {
const { publicacion_id } = job.payload;
if (!publicacion_id) {
throw new Error('recalc_pricing_bundle: payload sin publicacion_id');
}

// 1. Recalcular precio en la BD (fuente de verdad del pricing v3)
const { error: rpcErr } = await supabaseAdmin.rpc('fn_recalcular_precio_publicacion', { p_publicacion_id: publicacion_id });
if (rpcErr) {
throw new Error(`fn_recalcular_precio_publicacion fallo para ${publicacion_id}: ${rpcErr.message}`);
}

// 2. Leer resultado del recalculo para decidir si se propaga a MeLi
const { data: pub, error: pubErr } = await supabaseAdmin
.from('publicaciones_externas')
.select('id, pricing_status, sync_disabled')
.eq('id', publicacion_id)
.single();
if (pubErr || !pub) {
throw new Error(`recalc_pricing_bundle: no se pudo leer publicacion ${publicacion_id}: ${pubErr?.message}`);
}

// Solo propagar si el recalculo fue exitoso y la sync no esta deshabilitada
if (pub.sync_disabled === true) {
logger.info({ publicacion_id }, 'recalc_pricing_bundle: sync deshabilitada, no se encola sync_price');
return;
}
if (pub.pricing_status && pub.pricing_status !== 'ok') {
logger.warn({ publicacion_id, pricing_status: pub.pricing_status }, 'recalc_pricing_bundle: precio no valido, no se propaga a MeLi');
return;
}

// 3. Encolar sync_price para propagar a MeLi (dedupe con ON CONFLICT en BD si aplica)
await supabaseAdmin.from('jobs').insert({
type: 'sync_price',
payload: { publicacion_id },
status: 'pending',
priority: 5,
});
logger.info({ publicacion_id }, 'recalc_pricing_bundle: precio recalculado y sync_price encolado');
}

// ========================================
// Handlers
// ========================================
async function handleSyncStock(job: any, meli: MeliAdapter) {
const { sku } = job.payload;
const availableStock = await SKU_Service.calculateAvailableStock(sku);

const { data: mappings } = await supabaseAdmin
.from('mapeo_publicacion_articulo')
.select(`
publicacion_id,
cantidad_requerida,
sincronizar_stock,
publicaciones_externas!inner (id, marketplace_id, external_item_id, external_variation_id, es_fuente_stock, status_externo, sub_status, sync_disabled, logistic_type, tipo_publicacion, par_item_id)
`)
.eq('articulo_id', sku);
if (!mappings || mappings.length === 0) return;

const fuentesStock = mappings.filter((m: any) => m.publicaciones_externas && m.sincronizar_stock !== false);
if (fuentesStock.length === 0) return;

// Fase 1 (N+1 fix): traer todos los componentes de todas las publicaciones en UNA sola query
const pubIds = fuentesStock.map((m: any) => m.publicaciones_externas.id);
const { data: allMapeoRows } = await supabaseAdmin
  .from('mapeo_publicacion_articulo')
  .select('publicacion_id, articulo_id, cantidad_requerida, sincronizar_stock')
  .in('publicacion_id', pubIds);
const componentsByPub = new Map<string, any[]>();
for (const row of (allMapeoRows || [])) {
  if (!componentsByPub.has(row.publicacion_id)) componentsByPub.set(row.publicacion_id, []);
  componentsByPub.get(row.publicacion_id)!.push(row);
}

const failedVitrinas: string[] = [];
let successCount = 0;

for (const mapping of fuentesStock) {
const pub = mapping.publicaciones_externas as any;
try {
if (pub.sync_disabled === true) { successCount++; continue; }
if (pub.logistic_type === 'fulfillment') { successCount++; continue; }

// 1. Omitir publicaciones cerradas o eliminadas en MeLi
if (pub.status_externo === 'closed' || (Array.isArray(pub.sub_status) && pub.sub_status.includes('deleted'))) {
  successCount++;
  continue;
}

// 2. Si es catálogo y tiene par tradicional en las fuentes de este SKU, MeLi hereda el stock desde el par
if ((pub.tipo_publicacion === 'catalogo' || pub.tipo_publicacion === 'catalogo_derivada') && pub.par_item_id) {
  const hasLiveParInSku = fuentesStock.some((f: any) => f.publicaciones_externas?.external_item_id === pub.par_item_id);
  if (hasLiveParInSku) {
    successCount++;
    continue;
  }
}

const allComponents = componentsByPub.get(pub.id) || [];

const syncOnComponents = (allComponents || []).filter((c: any) => c.sincronizar_stock !== false);
if (syncOnComponents.length === 0) { successCount++; continue; }

let maxKits = availableStock;
if (syncOnComponents.length > 0) {
maxKits = 999999;
for (const comp of syncOnComponents) {
const compStock = await SKU_Service.calculateAvailableStock(comp.articulo_id);
maxKits = Math.min(maxKits, Math.floor(compStock / comp.cantidad_requerida));
}
}
const finalStock = Math.max(0, maxKits);

const variationId = pub.external_variation_id && pub.external_variation_id !== '0'
  ? String(pub.external_variation_id)
  : undefined;

const syncResults = await meli.updateStock(pub.marketplace_id, [{
  itemId: pub.external_item_id,
  ...(variationId ? { variationId } : {}),
  quantity: finalStock,
}]);
const errors = syncResults.filter((r: any) => r.status === 'error');
if (errors.length > 0) {
const firstError = errors[0].error;
throw new Error(`MeLi API: ${typeof firstError === 'object' ? JSON.stringify(firstError) : firstError}`);
}

const updateData: any = { stock_publicado: finalStock, actualizado_el: new Date().toISOString() };
if (finalStock > 0 && pub.status_externo === 'paused') {
try { await meli.activateListing(pub.marketplace_id, pub.external_item_id); updateData.status_externo = 'active'; } catch (_) {}
}
if (finalStock === 0 && pub.status_externo === 'active' && !variationId) {
try { await meli.pauseListing(pub.marketplace_id, pub.external_item_id); updateData.status_externo = 'paused'; } catch (_) {}
}
await supabaseAdmin.from('publicaciones_externas').update(updateData).eq('id', pub.id);
successCount++;
} catch (err: any) {
const errMsg = err.message || '';
if (errMsg.toLowerCase().includes('not_modifiable') || errMsg.toLowerCase().includes('not modifiable')) {
if (errMsg.toLowerCase().includes('variation')) {
  logger.warn({ external_item_id: pub.external_item_id, variationId: pub.external_variation_id, errMsg }, 'Variación no modificable en MeLi; se conserva logistic_type intacto');
  failedVitrinas.push(`${pub.external_item_id}: ${errMsg}`);
  continue;
}
if (errMsg.includes('item.catalog_listing') || errMsg.toLowerCase().includes('catalog_listing')) {
  // Publicación de catálogo vinculada a tradicional: MeLi replica stock desde la tradicional.
  // Apagar sincronizar_stock para este mapeo pero NUNCA apagar la vitrina con sync_disabled=true
  await supabaseAdmin.from('mapeo_publicacion_articulo').update({
    sincronizar_stock: false
  }).eq('publicacion_id', pub.id);
  await supabaseAdmin.from('publicaciones_externas').update({
    sync_disabled: false,
    sync_disabled_reason: null,
    actualizado_el: new Date().toISOString()
  }).eq('id', pub.id);
  successCount++;
  continue;
}
// Publicación Full en MeLi: el stock lo gestiona la bodega de MeLi.
// Auto-corregir: marcar logistic_type='fulfillment' y apagar sincronizar_stock en el mapeo.
// NO apagar la vitrina completa con sync_disabled=true para permitir que sigan funcionando precios y estado.
await supabaseAdmin.from('publicaciones_externas').update({
  logistic_type: 'fulfillment',
  sync_disabled: false,
  sync_disabled_reason: null,
  actualizado_el: new Date().toISOString()
}).eq('id', pub.id);
await supabaseAdmin.from('mapeo_publicacion_articulo').update({
  sincronizar_stock: false
}).eq('publicacion_id', pub.id);
successCount++;
continue;
}
failedVitrinas.push(`${pub.external_item_id}: ${errMsg}`);
}
}

if (successCount === 0 && failedVitrinas.length > 0) {
throw new Error(`Todas las vitrinas fallaron: ${failedVitrinas.join(' | ')}`);
}
}

async function handleSyncPrice(job: any, meli: MeliAdapter) {
const { publicacion_id } = job.payload;
const { data: pub } = await supabaseAdmin
.from('publicaciones_externas')
.select('marketplace_id, external_item_id, precio_venta')
.eq('id', publicacion_id)
.single();
if (!pub) return;
const results = await meli.updatePrice(pub.marketplace_id, [{ itemId: pub.external_item_id, price: pub.precio_venta }]);
const errItem = Array.isArray(results) ? results.find((r: any) => r.status === 'error') : null;
if (errItem) {
  throw new Error(`MeLi updatePrice ${pub.external_item_id} falló: ${typeof errItem.error === 'object' ? JSON.stringify(errItem.error) : errItem.error}`);
}
}

async function handleSyncStockMapped(job: any, meli: MeliAdapter) {
const { publicacion_id } = job.payload;
const { data: pub } = await supabaseAdmin
.from('publicaciones_externas')
.select('id, marketplace_id, external_item_id, external_variation_id, es_fuente_stock, logistic_type, status_externo, sub_status, tipo_publicacion, par_item_id')
.eq('id', publicacion_id)
.single();
if (!pub) return;

// 1. Omitir publicaciones cerradas o eliminadas en MeLi
if (pub.status_externo === 'closed' || (Array.isArray(pub.sub_status) && pub.sub_status.includes('deleted'))) {
  return;
}

// 2. Si es catálogo y tiene par tradicional vivo, MeLi sincroniza vía la tradicional
if ((pub.tipo_publicacion === 'catalogo' || pub.tipo_publicacion === 'catalogo_derivada') && pub.par_item_id) {
  const { data: parPub } = await supabaseAdmin
    .from('publicaciones_externas')
    .select('id, status_externo')
    .eq('external_item_id', pub.par_item_id)
    .single();
  if (parPub && parPub.status_externo !== 'closed') {
    return;
  }
}
if (pub.logistic_type === 'fulfillment') {
// Self-healing: verificar en MeLi si sigue Full (pudo cambiar a no-full sin detectarse).
try {
const accessToken = await (meli as any).getAccessToken(pub.marketplace_id);
const resp = await axios.get(`https://api.mercadolibre.com/items/${pub.external_item_id}`, {
headers: { Authorization: `Bearer ${accessToken}` },
});
const currentLogistic = resp.data?.shipping?.logistic_type || null;
if (currentLogistic === 'fulfillment') return; // sigue Full
await supabaseAdmin.from('publicaciones_externas')
.update({ logistic_type: currentLogistic, actualizado_el: new Date().toISOString() })
.eq('id', pub.id);
} catch (_) {
return; // no se pudo verificar; conservador: no pisar stock Full
}
}

const { data: components } = await supabaseAdmin
.from('mapeo_publicacion_articulo')
.select('articulo_id, cantidad_requerida, sincronizar_stock')
.eq('publicacion_id', publicacion_id);
if (!components || components.length === 0) return;

const syncOnComponents = components.filter((c: any) => c.sincronizar_stock !== false);
if (syncOnComponents.length === 0) {
logger.info({ publicacion_id }, 'Todos los mapeos tienen sincronizar_stock=false. Omitiendo sync de stock.');
return;
}

let maxKits = 999999;
for (const comp of syncOnComponents) {
const compStock = await SKU_Service.calculateAvailableStock(comp.articulo_id);
maxKits = Math.min(maxKits, Math.floor(compStock / comp.cantidad_requerida));
}
const finalStock = Math.max(0, maxKits);

const variationId = pub.external_variation_id && pub.external_variation_id !== '0'
  ? String(pub.external_variation_id)
  : undefined;

try {
const syncResults = await meli.updateStock(pub.marketplace_id, [{
  itemId: pub.external_item_id,
  ...(variationId ? { variationId } : {}),
  quantity: finalStock,
}]);
const errors = (syncResults || []).filter((r: any) => r.status === 'error');
if (errors.length > 0) {
const firstError = errors[0].error;
throw new Error(`MeLi API: ${typeof firstError === 'object' ? JSON.stringify(firstError) : firstError}`);
}
await supabaseAdmin.from('publicaciones_externas')
.update({ stock_publicado: finalStock, actualizado_el: new Date().toISOString() })
.eq('id', pub.id);
} catch (err: any) {
const errMsg = err.message || '';
if (errMsg.toLowerCase().includes('not_modifiable') || errMsg.toLowerCase().includes('not modifiable')) {
if (errMsg.toLowerCase().includes('variation')) {
  logger.warn({ external_item_id: pub.external_item_id, variationId: pub.external_variation_id, errMsg }, 'Variación no modificable en MeLi; se conserva logistic_type intacto');
  throw err;
}
if (errMsg.includes('item.catalog_listing') || errMsg.toLowerCase().includes('catalog_listing')) {
  await supabaseAdmin.from('mapeo_publicacion_articulo').update({
    sincronizar_stock: false
  }).eq('publicacion_id', pub.id);
  await supabaseAdmin.from('publicaciones_externas').update({
    sync_disabled: false,
    sync_disabled_reason: null,
    actualizado_el: new Date().toISOString()
  }).eq('id', pub.id);
  return;
}
await supabaseAdmin.from('publicaciones_externas').update({
  logistic_type: 'fulfillment',
  sync_disabled: false,
  sync_disabled_reason: null,
  actualizado_el: new Date().toISOString()
}).eq('id', pub.id);
await supabaseAdmin.from('mapeo_publicacion_articulo').update({
  sincronizar_stock: false
}).eq('publicacion_id', pub.id);
return;
}
throw err;
}

if (finalStock > 0 && pub.status_externo === 'paused') {
try {
await meli.activateListing(pub.marketplace_id, pub.external_item_id);
await supabaseAdmin.from('publicaciones_externas').update({ status_externo: 'active', actualizado_el: new Date().toISOString() }).eq('id', pub.id);
} catch (_) {}
} else if (finalStock === 0 && pub.status_externo !== 'paused' && !variationId) {
try {
await meli.pauseListing(pub.marketplace_id, pub.external_item_id);
await supabaseAdmin.from('publicaciones_externas').update({ status_externo: 'paused', stock_publicado: 0, actualizado_el: new Date().toISOString() }).eq('id', pub.id);
} catch (_) {}
}
}

// ========================================
// T1: acumula una venta por código ML en la tabla diaria (ventas_diarias_ml).
// ========================================
async function acumularVentaML(marketplaceId: string, codigoMl: string, fechaIso: string | null, unidades: number) {
    const fechaDia = fechaIso ? fechaIso.slice(0, 10) : new Date().toISOString().slice(0, 10);
    try {
        await supabaseAdmin.rpc('upsert_venta_diaria_ml', {
            p_marketplace_id: marketplaceId,
            p_codigo_ml: codigoMl,
            p_fecha_dia: fechaDia,
            p_unidades: unidades,
        });
    } catch (e: any) {
        logger.warn({ marketplaceId, codigoMl, error: e?.message }, 'ventas_diarias_ml: no se pudo acumular');
    }
}

// ========================================
// Handler process_sale
// ========================================
async function handleProcessSale(job: any, meli: MeliAdapter) {
const { resource, user_id } = job.payload;
const orderIdMatch = String(resource).match(/\/orders\/(\d+)/);
if (!orderIdMatch) {
logger.warn({ resource }, 'process_sale: no se pudo extraer order_id del resource');
return;
}
const meliOrderId = parseInt(orderIdMatch[1], 10);

const { data: configs } = await supabaseAdmin
.from('marketplace_configs')
.select('id, settings')
.in('marketplace', ['meli', 'mercadolibre']);
const config = (configs || []).find((c: any) => String(c.settings?.seller_id) === String(user_id));
if (!config) {
logger.warn({ user_id }, 'process_sale: no se encontro marketplace_config para meli_user_id');
await supabaseAdmin.from('system_alerts').insert({ level: 'warning', type: 'orders_sync', message: `Orden ${meliOrderId} recibida pero no hay cuenta MeLi configurada para user_id ${user_id}`, metadata: { meli_order_id: meliOrderId, meli_user_id: user_id } });
return;
}
const marketplaceId = config.id;

const accessToken = await (meli as any).getAccessToken(marketplaceId);
const orderResp = await fetch(`https://api.mercadolibre.com/orders/${meliOrderId}`, { headers: { Authorization: `Bearer ${accessToken}` } });
if (!orderResp.ok) {
throw new Error(`MeLi API order fetch failed: HTTP ${orderResp.status}`);
}
const order = await orderResp.json();

const firstItemId = order.order_items?.[0]?.item?.id;
let shippingLogisticType: string | null = null;
if (firstItemId) {
const { data: pub } = await supabaseAdmin
.from('publicaciones_externas')
.select('logistic_type')
.eq('external_item_id', firstItemId)
.eq('marketplace_id', marketplaceId)
.eq('external_variation_id', '0')
.maybeSingle();
shippingLogisticType = pub?.logistic_type ?? null;
}

// Saber si esta orden ya se acumuló (evita duplicar ventas en reintentos del webhook).
const { data: ordenPrevia } = await supabaseAdmin
.from('ordenes')
.select('id, ventas_acumuladas')
.eq('marketplace_id', marketplaceId)
.eq('meli_order_id', order.id)
.maybeSingle();
const yaAcumulada = !!ordenPrevia?.ventas_acumuladas;

const { data: ordenUpserted, error: ordenErr } = await supabaseAdmin
.from('ordenes')
.upsert({
marketplace_id: marketplaceId,
meli_order_id: order.id,
pack_id: order.pack_id ?? null,
status: order.status,
date_created: order.date_created,
date_closed: order.date_closed ?? null,
buyer_id: order.buyer?.id,
total_amount: order.total_amount ?? order.paid_amount ?? 0,
paid_amount: order.paid_amount ?? null,
currency_id: order.currency_id ?? 'MXN',
shipping_id: order.shipping?.id ?? null,
shipping_logistic_type: shippingLogisticType,
buying_mode: order.buying_mode ?? null,
tags: order.tags ?? [],
raw_json: order,
updated_at: new Date().toISOString(),
ventas_acumuladas: yaAcumulada
}, { onConflict: 'marketplace_id,meli_order_id' })
.select('id, status')
.single();
if (ordenErr || !ordenUpserted) {
throw new Error(`Error en upsert de orden ${meliOrderId}: ${ordenErr?.message}`);
}
const ordenId = ordenUpserted.id;
logger.info({ meliOrderId, ordenId, status: order.status }, 'Orden procesada/actualizada');

if (order.status === 'cancelled') {
// Si la orden ya se había acumulado y luego se cancela, se revierte la venta.
if (yaAcumulada) {
for (const item of (order.order_items || [])) {
const meliItemId = item.item?.id;
const variationId = item.item?.variation_id ? String(item.item.variation_id) : null;
const quantity = item.quantity;
if (!meliItemId || !(quantity > 0)) continue;
const { data: pubRow } = await supabaseAdmin
.from('publicaciones_externas')
.select('inventory_id')
.eq('marketplace_id', marketplaceId)
.eq('external_item_id', meliItemId)
.eq('external_variation_id', variationId ?? '0')
.maybeSingle();
const inventoryId = pubRow?.inventory_id ?? null;
if (inventoryId) {
await supabaseAdmin.rpc('revertir_venta_diaria_ml', {
p_marketplace_id: marketplaceId,
p_codigo_ml: inventoryId,
p_fecha_dia: (order.date_created || new Date().toISOString()).slice(0, 10),
p_unidades: quantity,
});
}
}
await supabaseAdmin.from('ordenes').update({ ventas_acumuladas: false }).eq('id', ordenId);
}
const { data: itemsToFree } = await supabaseAdmin
.from('orden_items')
.select('id')
.eq('orden_id', ordenId);
const itemIdsToFree = (itemsToFree || []).map((i: any) => i.id);
if (itemIdsToFree.length > 0) {
await supabaseAdmin
.from('reservaciones_stock')
.update({ estado: 'liberada', updated_at: new Date().toISOString() })
.eq('estado', 'activa')
.in('orden_item_id', itemIdsToFree);
}
logger.info({ ordenId }, 'Reservaciones liberadas por cancelacion');
return;
}

for (const item of (order.order_items || [])) {
const meliItemId = item.item?.id;
const variationId = item.item?.variation_id ? String(item.item.variation_id) : null;
const quantity = item.quantity;
const unitPrice = item.unit_price;
const fullUnitPrice = item.full_unit_price ?? null;
const sellerSku = item.item?.seller_sku || item.item?.seller_custom_field || null;
if (!meliItemId) continue;

const variationQuery = variationId ?? '0';
const variationUpsert = variationId ?? '0';

let publicacionId: string | null = null;
let articuloId: string | null = null;

const { data: pubRow } = await supabaseAdmin
.from('publicaciones_externas')
.select('id, inventory_id')
.eq('marketplace_id', marketplaceId)
.eq('external_item_id', meliItemId)
.eq('external_variation_id', variationQuery)
.maybeSingle();
const pubResult = pubRow ?? (variationId ? (await supabaseAdmin.from('publicaciones_externas').select('id, inventory_id')
.eq('marketplace_id', marketplaceId)
.eq('external_item_id', meliItemId)
.eq('external_variation_id', '0')
.maybeSingle()).data : null);
publicacionId = pubResult?.id ?? null;
const inventoryId = pubResult?.inventory_id ?? null;

// T1: acumular la venta por código ML (demanda de reposición Full).
if (inventoryId && quantity > 0 && !yaAcumulada) {
await acumularVentaML(marketplaceId, inventoryId, order.date_created, quantity);
}

if (publicacionId) {
const { data: mapRow } = await supabaseAdmin
.from('mapeo_publicacion_articulo')
.select('articulo_id')
.eq('publicacion_id', publicacionId)
.maybeSingle();
articuloId = mapRow?.articulo_id ?? null;
}

if (!publicacionId) {
await supabaseAdmin.from('system_alerts').insert({ level: 'info', type: 'orders_sync', message: `Item MeLi ${meliItemId} de orden ${meliOrderId} no tiene publicacion mapeada en el Gestor`, metadata: { meli_item_id: meliItemId, meli_order_id: meliOrderId } });
}

const { data: ordenItem, error: itemErr } = await supabaseAdmin
.from('orden_items')
.upsert({
orden_id: ordenId,
meli_item_id: meliItemId,
meli_variation_id: variationUpsert,
titulo: item.item?.title ?? null,
quantity,
unit_price: unitPrice,
full_unit_price: fullUnitPrice,
seller_sku: sellerSku,
publicacion_id: publicacionId,
articulo_id: articuloId
}, { onConflict: 'orden_id,meli_item_id,meli_variation_id' })
.select('id')
.single();
if (itemErr || !ordenItem) {
logger.error({ meliItemId, itemErr }, 'Error en upsert de orden_item');
continue;
}

const esFulfillment = shippingLogisticType === 'fulfillment';
if (!esFulfillment && articuloId && order.status === 'paid') {
const { data: existingReserv } = await supabaseAdmin
.from('reservaciones_stock')
.select('id')
.eq('orden_item_id', ordenItem.id)
.eq('estado', 'activa')
.maybeSingle();
if (!existingReserv) {
await supabaseAdmin.from('reservaciones_stock').insert({ orden_item_id: ordenItem.id, articulo_id: articuloId, cantidad: quantity, estado: 'activa' });
logger.info({ articuloId, quantity }, 'Reservacion de stock creada');
}
}

const isDelivered = (order.tags || []).includes('delivered');
if (isDelivered && articuloId) {
await supabaseAdmin
.from('reservaciones_stock')
.update({ estado: 'consumida', updated_at: new Date().toISOString() })
.eq('orden_item_id', ordenItem.id)
.eq('estado', 'activa');
logger.info({ articuloId, meliOrderId }, 'Reservacion consumida por entrega de orden MeLi');
}
}
// Marcar la orden como acumulada (idempotente: solo la primera vez).
if (!yaAcumulada) {
await supabaseAdmin.from('ordenes').update({ ventas_acumuladas: true }).eq('id', ordenId);
}
}

const CHUNK_SIZE = 200;

async function handleConfirmMatchingBatch(job: any) {
const confirmJobId = job.payload?.confirm_job_id as string;
if (!confirmJobId) throw new Error('missing confirm_job_id');

// 1) Marcar running (idempotente)
const { data: cj, error: e1 } = await supabaseAdmin
.from('matching_confirm_jobs')
.update({ status: 'running', started_at: new Date().toISOString() })
.eq('id', confirmJobId)
.in('status', ['queued', 'running'])
.select('id, importacion_id, decisiones, processed, total')
.single();

if (e1 || !cj) throw new Error(`confirm_job not claimable: ${e1?.message}`);

const decisiones: Array<{ id: string; articulo_id: string }> = cj.decisiones ?? [];
const startIdx = cj.processed ?? 0;
let totalConfirmadas = 0;
let totalAliases = 0;
const affectedArticulos = new Set<string>();

try {
// 2) Chunkear y llamar RPC — idempotente por UNIQUE(importacion_id, ...)
for (let i = startIdx; i < decisiones.length; i += CHUNK_SIZE) {
const chunk = decisiones.slice(i, i + CHUNK_SIZE);
const { data, error } = await supabaseAdmin.rpc('fn_confirmar_matching_decisiones', {
_importacion_id: cj.importacion_id,
_decisiones: chunk,
});
if (error) throw error;
const row = Array.isArray(data) ? data[0] : data;
totalConfirmadas += row?.decisiones_confirmadas ?? 0;
totalAliases += row?.alias_aprendidos ?? 0;

chunk.forEach((d: any) => affectedArticulos.add(d.articulo_id));
// Checkpoint de progreso
await supabaseAdmin
.from('matching_confirm_jobs')
.update({ processed: i + chunk.length, alias_aprendidos: totalAliases })
.eq('id', confirmJobId);
}

// 3) Expandir a duplicados por GTIN
const { data: dupes } = await supabaseAdmin
.from('articulos')
.select('articulo_id, codigo_universal')
.in('articulo_id', [...affectedArticulos]);
const gtins = [...new Set((dupes ?? []).map((d: any) => d.codigo_universal).filter(Boolean))];

const { data: allDupes } = await supabaseAdmin
.from('articulos')
.select('articulo_id')
.in('codigo_universal', gtins);
(allDupes ?? []).forEach((a: any) => affectedArticulos.add(a.articulo_id));

// 4) Encolar recalc_pricing_bundle
const { data: mappings } = await supabaseAdmin
  .from('mapeo_publicacion_articulo')
  .select('publicacion_id')
  .in('articulo_id', [...affectedArticulos]);

const affectedPublicaciones = new Set(mappings?.map(m => m.publicacion_id));

const recalcRows = [...affectedPublicaciones].map(publicacion_id => ({
type: 'recalc_pricing_bundle',
payload: { publicacion_id },
priority: 3,
status: 'pending'
}));
if (recalcRows.length) {
await supabaseAdmin.from('jobs').insert(recalcRows);
}

// 5) Marcar done
await supabaseAdmin
.from('matching_confirm_jobs')
.update({
status: 'done',
finished_at: new Date().toISOString(),
alias_aprendidos: totalAliases,
})
.eq('id', confirmJobId);

} catch (err: any) {
await supabaseAdmin
.from('matching_confirm_jobs')
.update({
status: 'failed',
error: err?.message ?? String(err),
finished_at: new Date().toISOString()
})
.eq('id', confirmJobId);
throw err;
}
}
