import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';
import { dispatchWorker } from '@/lib/dispatch-worker';

export const dynamic = 'force-dynamic';

/**
 * POST /api/publish/batch
 * Encola una publicación por ítem (job type 'publish_item') y dispara el worker
 * inmediatamente (con fallback del cron cada 5 min).
 *
 * GET /api/publish/batch?account_id=...&articulo_ids=...
 * Devuelve los últimos 30 jobs `publish_item`, conteos por estado (pending/processing/
 * completed/failed), y opcionalmente qué `articulo_ids` ya tienen publicación activa
 * en `publicaciones_externas` para la cuenta seleccionada.
 *
 * Body POST: { items: [ { articulo_id, marketplace_id, stock_override?, compatibilities?, ... } ] }
 */
export const maxDuration = 60;

export async function GET(req: NextRequest) {
    try {
        const accountId = (req.nextUrl.searchParams.get('account_id') || '').trim();
        const rawAccounts = (req.nextUrl.searchParams.get('account_ids') || '').trim();
        const accountIds = Array.from(
            new Set([
                ...(accountId ? [accountId] : []),
                ...(rawAccounts ? rawAccounts.split(',').map((s) => s.trim()).filter(Boolean) : []),
            ]),
        ).slice(0, 20);
        const rawIds = (req.nextUrl.searchParams.get('articulo_ids') || '').trim();
        const articuloIds = rawIds
            ? rawIds.split(',').map((s) => s.trim()).filter(Boolean).slice(0, 200)
            : [];

        const sinceIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

        const [recentRes, pendingRes, processingRes, completedRes, failedRes] = await Promise.all([
            supabaseAdmin
                .from('jobs')
                .select('id, status, payload, attempts, error_log, created_at, processed_at')
                .eq('type', 'publish_item')
                .gte('created_at', sinceIso)
                .order('created_at', { ascending: false })
                .limit(50),
            supabaseAdmin
                .from('jobs')
                .select('id', { count: 'exact', head: true })
                .eq('type', 'publish_item')
                .eq('status', 'pending'),
            supabaseAdmin
                .from('jobs')
                .select('id', { count: 'exact', head: true })
                .eq('type', 'publish_item')
                .eq('status', 'processing'),
            supabaseAdmin
                .from('jobs')
                .select('id, status, payload, created_at')
                .eq('type', 'publish_item')
                .eq('status', 'completed')
                .gte('created_at', sinceIso)
                .limit(200),
            supabaseAdmin
                .from('jobs')
                .select('id', { count: 'exact', head: true })
                .eq('type', 'publish_item')
                .eq('status', 'failed')
                .gte('created_at', sinceIso),
        ]);

        if (recentRes.error) {
            return NextResponse.json({ ok: false, error: recentRes.error.message }, { status: 500 });
        }

        const recentJobs = (recentRes.data || []) as any[];
        const completed24h = (completedRes.data || []) as any[];
        const jobArtIds = Array.from(
            new Set(
                [...recentJobs, ...completed24h]
                    .map((j) => String(j?.payload?.articulo_id || '').trim())
                    .filter(Boolean),
            ),
        );

        const skuPorArt = new Map<string, string>();
        const alivePairSet = new Set<string>(); // `${articulo_id}||${marketplace_id}`
        const closedPairLatest = new Map<string, { ts: number; deletedSub: boolean }>();
        const closedByItemId = new Set<string>();

        if (jobArtIds.length > 0) {
            const [{ data: arts }, { data: pubMaps }] = await Promise.all([
                supabaseAdmin
                    .from('articulos')
                    .select('articulo_id, modelo')
                    .in('articulo_id', jobArtIds),
                supabaseAdmin
                    .from('mapeo_publicacion_articulo')
                    .select('articulo_id, publicaciones_externas!inner(external_item_id, marketplace_id, status_externo, sub_status, actualizado_el)')
                    .in('articulo_id', jobArtIds),
            ]);

            for (const a of (arts || []) as any[]) {
                if (a?.articulo_id && a?.modelo) skuPorArt.set(String(a.articulo_id), String(a.modelo));
            }
            for (const m of (pubMaps || []) as any[]) {
                const pe = m?.publicaciones_externas;
                const artId = String(m?.articulo_id || '');
                const mktId = String(pe?.marketplace_id || '');
                const extId = String(pe?.external_item_id || '');
                const st = String(pe?.status_externo || '');
                const sub: string[] = Array.isArray(pe?.sub_status) ? pe.sub_status : [];
                if (!artId || !mktId) continue;
                const pair = `${artId}||${mktId}`;
                if (['active', 'paused', 'under_review'].includes(st)) {
                    alivePairSet.add(pair);
                } else if (st === 'closed') {
                    if (extId) closedByItemId.add(extId);
                    const ts = pe?.actualizado_el ? new Date(pe.actualizado_el).getTime() : 0;
                    const prev = closedPairLatest.get(pair);
                    const isDel = sub.includes('deleted');
                    if (!prev || ts >= prev.ts) {
                        closedPairLatest.set(pair, { ts, deletedSub: isDel || Boolean(prev?.deletedSub) });
                    }
                }
            }
        }

        const isDeletedJob = (j: any): boolean => {
            if (j?.status !== 'completed') return false;
            const pl = j?.payload || {};
            if (pl._deleted_at) return true;
            const resItemId = pl?._result?.item_id ? String(pl._result.item_id) : '';
            if (resItemId && closedByItemId.has(resItemId)) return true;
            const artId = String(pl?.articulo_id || '');
            const mktId = String(pl?.marketplace_id || '');
            if (!artId || !mktId) return false;
            const pair = `${artId}||${mktId}`;
            if (alivePairSet.has(pair)) return false;
            const closedInfo = closedPairLatest.get(pair);
            if (!closedInfo) return false;
            const jobTs = j?.created_at ? new Date(j.created_at).getTime() : 0;
            return closedInfo.deletedSub || closedInfo.ts >= jobTs;
        };

        const visibleJobs = recentJobs
            .filter((j) => !isDeletedJob(j))
            .slice(0, 30)
            .map((j) => {
                const artId = String(j?.payload?.articulo_id || '');
                return {
                    ...j,
                    sku: (artId && skuPorArt.get(artId)) || null,
                };
            });
        const aliveCompletedCount = completed24h.filter((j) => !isDeletedJob(j)).length;

        const publicados: Record<string, string[]> = {};
        const publicados_detalle: Record<string, Array<{ id: string; external_item_id: string; marketplace_id: string }>> = {};
        if (accountIds.length > 0 && articuloIds.length > 0) {
            const { data: maps } = await supabaseAdmin
                .from('mapeo_publicacion_articulo')
                .select('articulo_id, publicaciones_externas!inner(id, external_item_id, status_externo, marketplace_id)')
                .in('articulo_id', articuloIds)
                .in('publicaciones_externas.marketplace_id', accountIds);

            for (const m of (maps || []) as any[]) {
                const st = m?.publicaciones_externas?.status_externo;
                const pubId = m?.publicaciones_externas?.id;
                const extId = m?.publicaciones_externas?.external_item_id;
                const mktId = m?.publicaciones_externas?.marketplace_id || '';
                const artId = m?.articulo_id;
                if (!artId || !extId) continue;
                if (['active', 'paused', 'under_review'].includes(st)) {
                    if (!publicados[artId]) publicados[artId] = [];
                    if (!publicados[artId].includes(extId)) publicados[artId].push(extId);
                    if (pubId) {
                        if (!publicados_detalle[artId]) publicados_detalle[artId] = [];
                        if (!publicados_detalle[artId].some((x) => x.external_item_id === extId)) {
                            publicados_detalle[artId].push({
                                id: String(pubId),
                                external_item_id: String(extId),
                                marketplace_id: String(mktId),
                            });
                        }
                    }
                }
            }
        }

        return NextResponse.json({
            ok: true,
            counts: {
                pending: pendingRes.count ?? 0,
                processing: processingRes.count ?? 0,
                completed: aliveCompletedCount,
                failed: failedRes.count ?? 0,
            },
            jobs: visibleJobs,
            publicados,
            publicados_detalle,
        });
    } catch (e: any) {
        return NextResponse.json({ ok: false, error: e?.message || 'Error consultando cola' }, { status: 500 });
    }
}

export async function DELETE() {
    try {
        const { data, error } = await supabaseAdmin
            .from('jobs')
            .delete()
            .eq('type', 'publish_item')
            .in('status', ['completed', 'failed'])
            .select('id');
        if (error) {
            return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
        }
        return NextResponse.json({ ok: true, cleared: (data || []).length });
    } catch (e: any) {
        return NextResponse.json({ ok: false, error: e?.message || 'Error limpiando historial' }, { status: 500 });
    }
}

export async function POST(req: NextRequest) {
    const body = await req.json().catch(() => null);
    const items: any[] = body?.items;

    if (!Array.isArray(items) || items.length === 0) {
        return NextResponse.json({ ok: false, error: 'Se requiere items[] con al menos un elemento' }, { status: 400 });
    }

    // Validación mínima por ítem (misma regla que /api/publish)
    const invalidos = items
        .map((it, i) => {
            const tieneFuente = !!(it && it.source_marketplace_id && it.source_item_id);
            const motivo = !it?.articulo_id && !tieneFuente ? 'falta articulo_id (o fuente)' : !it?.marketplace_id ? 'falta marketplace_id' : null;
            return motivo ? { indice: i, motivo } : null;
        })
        .filter(Boolean);

    if (invalidos.length > 0) {
        return NextResponse.json({ ok: false, error: 'Ítems inválidos', invalidos }, { status: 400 });
    }

    const rows = items.map((it) => ({
        type: 'publish_item',
        payload: it,
        status: 'pending',
        priority: 1,
    }));

    const { data, error } = await supabaseAdmin.from('jobs').insert(rows).select('id');
    if (error) {
        return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
    }

    await dispatchWorker().catch(() => {});

    return NextResponse.json({ ok: true, enqueued: rows.length, job_ids: (data || []).map((r: any) => r.id) });
}
