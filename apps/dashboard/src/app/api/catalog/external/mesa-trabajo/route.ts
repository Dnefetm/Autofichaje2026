import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';

const VALID_STAGES = new Set([
    'all',
    'ready_to_replicate',
    'missing_mapping',
    'missing_price',
    'missing_sat',
    'missing_catalog',
    'missing_conditions',
    'under_review',
]);

/**
 * GET /api/catalog/external/mesa-trabajo
 *
 * Cola priorizada de trabajo operativo de 6 estaciones:
 * 1) Mapeo -> 2) Calidad/SAT -> 3) Precio -> 4) Catálogo MeLi -> 5) Réplica -> 6) Condiciones UP.
 *
 * También soporta `?detail_pub_id=<uuid>` para hidratar `publication_pricing_drafts`
 * y `stock_calculado` cuando el operador abre el drawer de una publicación.
 */
export async function GET(req: NextRequest) {
    try {
        const sp = req.nextUrl.searchParams;
        const detailPubId = (sp.get('detail_pub_id') || '').trim();

        if (detailPubId) {
            const [{ data: pub, error: pubErr }, { data: draft, error: draftErr }] = await Promise.all([
                supabaseAdmin
                    .from('publicaciones_externas')
                    .select('id, marketplace_id, external_item_id, titulo, seller_sku, seller_custom_field, ean, gtin, precio_venta, sale_price_calculated, pricing_status, last_calc_at, logistic_type, status_externo, ultima_auditoria_precio_el, ultima_auditoria_pub_el')
                    .eq('id', detailPubId)
                    .maybeSingle(),
                supabaseAdmin
                    .from('publication_pricing_drafts')
                    .select('draft_cost, draft_price, pricing_status, pricing_review_status, details, created_at')
                    .eq('publicacion_id', detailPubId)
                    .maybeSingle(),
            ]);

            if (pubErr) {
                return NextResponse.json({ ok: false, error: pubErr.message }, { status: 500 });
            }
            if (!pub) {
                return NextResponse.json({ ok: false, error: 'Publicación no encontrada' }, { status: 404 });
            }

            return NextResponse.json({
                ok: true,
                pub,
                pricingDraft: draftErr ? null : (draft || null),
            });
        }

        const rawStage = (sp.get('stage') || 'all').trim();
        const stage = VALID_STAGES.has(rawStage) ? rawStage : 'all';
        const onlyWithStock = sp.get('only_with_stock') === 'true';
        const search = (sp.get('search') || '').trim();
        const limitRaw = parseInt(sp.get('limit') || '50', 10);
        const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 100) : 50;
        const offsetRaw = parseInt(sp.get('offset') || '0', 10);
        const offset = Number.isFinite(offsetRaw) ? Math.max(offsetRaw, 0) : 0;

        const { data: accounts, error: acctErr } = await supabaseAdmin
            .from('marketplace_configs')
            .select('id, account_name')
            .eq('marketplace', 'mercadolibre')
            .eq('is_active', true)
            .order('account_name', { ascending: true });

        if (acctErr) {
            return NextResponse.json({ ok: false, error: acctErr.message }, { status: 500 });
        }

        const list = accounts || [];
        let sourceId = (sp.get('source_marketplace_id') || '').trim();
        let targetId = (sp.get('target_marketplace_id') || '').trim();

        if (!sourceId) {
            const histo = list.find((a: any) => String(a.account_name || '').toLowerCase().includes('histofarma'));
            sourceId = histo?.id || list[0]?.id || '';
        }
        if (!targetId) {
            const mejor = list.find((a: any) => {
                const lower = String(a.account_name || '').toLowerCase();
                return a.id !== sourceId && !lower.includes('histofarma') && lower.includes('mejor');
            });
            const fallbackTarget = list.find((a: any) => a.id !== sourceId);
            targetId = mejor?.id || fallbackTarget?.id || '';
        }

        if (!sourceId || !targetId) {
            return NextResponse.json({
                ok: true,
                accounts: list,
                source_marketplace_id: sourceId,
                target_marketplace_id: targetId,
                summary: {
                    total: 0,
                    ready_to_replicate: 0,
                    missing_mapping: 0,
                    missing_price: 0,
                    missing_sat: 0,
                    missing_catalog: 0,
                    missing_conditions: 0,
                    under_review: 0,
                },
                total_count: 0,
                items: [],
            });
        }

        const { data: rows, error: rpcErr } = await supabaseAdmin.rpc('fn_mesa_trabajo_publicaciones', {
            p_source_marketplace_id: sourceId,
            p_target_marketplace_id: targetId,
            p_stage_filter: stage,
            p_only_with_stock: onlyWithStock,
            p_search: search || null,
            p_limit: limit,
            p_offset: offset,
        });

        if (rpcErr) {
            return NextResponse.json({ ok: false, error: rpcErr.message }, { status: 500 });
        }

        const safeRows = Array.isArray(rows) ? rows : [];
        const first = safeRows[0];
        const summary = first
            ? {
                  total: Number(first.kpi_total ?? 0),
                  ready_to_replicate: Number(first.kpi_ready_to_replicate ?? 0),
                  missing_mapping: Number(first.kpi_missing_mapping ?? 0),
                  missing_price: Number(first.kpi_missing_price ?? 0),
                  missing_sat: Number(first.kpi_missing_sat ?? 0),
                  missing_catalog: Number(first.kpi_missing_catalog ?? 0),
                  missing_conditions: Number(first.kpi_missing_conditions ?? 0),
                  under_review: Number(first.kpi_under_review ?? 0),
              }
            : {
                  total: 0,
                  ready_to_replicate: 0,
                  missing_mapping: 0,
                  missing_price: 0,
                  missing_sat: 0,
                  missing_catalog: 0,
                  missing_conditions: 0,
                  under_review: 0,
              };

        return NextResponse.json({
            ok: true,
            accounts: list,
            source_marketplace_id: sourceId,
            target_marketplace_id: targetId,
            stage,
            summary,
            total_count: Number(first?.total_count ?? 0),
            items: safeRows,
        });
    } catch (err: any) {
        return NextResponse.json({ ok: false, error: err?.message || 'Error en Mesa de Trabajo' }, { status: 500 });
    }
}
