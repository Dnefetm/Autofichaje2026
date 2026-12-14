import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';
import { MeliAdapter } from '@gestor/adapters/meli';
import { normalizeGtins } from '@/lib/publish-duplicates';
import { evaluateCatalogCongruence } from '@/lib/catalog-congruence';
import { toOriginalMeliUrl } from '@/lib/image-utils';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

async function runPool<T, R>(items: T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
    const results: R[] = new Array(items.length);
    let idx = 0;
    const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
        while (idx < items.length) {
            const current = idx++;
            results[current] = await fn(items[current]);
        }
    });
    await Promise.all(workers);
    return results;
}

function formatCatalogProduct(prod: any) {
    if (!prod || !prod.id) return null;
    const pics: string[] = Array.isArray(prod.pictures)
        ? prod.pictures.map((p: any) => toOriginalMeliUrl(p?.url || p?.secure_url)).filter(Boolean)
        : [];
    const attrs: Array<{ id: string; name: string; value_name: string }> = Array.isArray(prod.attributes)
        ? prod.attributes
            .filter((a: any) => a?.id && a?.value_name != null && String(a.value_name).trim() !== '')
            .map((a: any) => ({
                id: String(a.id),
                name: String(a.name || a.id),
                value_name: String(a.value_name),
            }))
        : [];

    const attrMap = new Map(attrs.map((a) => [a.id.toUpperCase(), a.value_name]));
    const rawShortDesc = prod.short_description;
    const shortDescription =
        typeof rawShortDesc === 'string'
            ? rawShortDesc.trim() || null
            : rawShortDesc?.content
                ? String(rawShortDesc.content).trim() || null
                : null;
    const refPriceRaw = prod.buy_box_winner?.price ?? prod.price ?? null;
    const referencePrice = refPriceRaw != null && Number.isFinite(Number(refPriceRaw)) ? Number(refPriceRaw) : null;

    return {
        id: String(prod.id),
        name: String(prod.name || prod.title || ''),
        domain_id: prod.domain_id ? String(prod.domain_id) : null,
        permalink: prod.permalink ? String(prod.permalink) : `https://www.mercadolibre.com.mx/p/${encodeURIComponent(String(prod.id))}`,
        picture: pics[0] || null,
        pictures: pics.slice(0, 6),
        short_description: shortDescription,
        reference_price: referencePrice,
        presentation: {
            brand: attrMap.get('BRAND') || null,
            model: attrMap.get('MODEL') || null,
            gtin: attrMap.get('GTIN') || attrMap.get('EAN') || attrMap.get('UPC') || null,
            units_per_pack: attrMap.get('UNITS_PER_PACK') || attrMap.get('UNITS_PER_PACKAGE') || null,
            unit_weight: attrMap.get('UNIT_WEIGHT') || null,
            net_weight: attrMap.get('NET_WEIGHT') || attrMap.get('WEIGHT') || attrMap.get('PACKAGE_WEIGHT') || null,
            volume: attrMap.get('VOLUME_CAPACITY') || attrMap.get('NET_VOLUME') || attrMap.get('UNIT_VOLUME') || null,
            sales_format: attrMap.get('SALES_FORMAT') || null,
        },
        attributes: attrs,
    };
}

/**
 * GET /api/catalog/replicar/catalog-candidates?marketplace_id=...&q=...
 * Buscador de fichas de catálogo en MeLi para "Corregir catálogo" por el operario.
 */
export async function GET(req: NextRequest) {
    try {
        const sp = req.nextUrl.searchParams;
        const marketplaceId = sp.get('marketplace_id')?.trim() || '';
        const rawQ = sp.get('q')?.trim() || '';

        if (!marketplaceId || !rawQ) {
            return NextResponse.json({ ok: false, error: 'Se requieren marketplace_id y q' }, { status: 400 });
        }

        const meli = new MeliAdapter();
        const urlIdMatch = rawQ.match(/\/p\/(MLM\d+)/i) || rawQ.match(/^(MLM\d+)$/i);
        const rawResults: any[] = [];

        if (urlIdMatch) {
            const direct = await meli.getCatalogProduct(marketplaceId, urlIdMatch[1].toUpperCase());
            if (direct?.id) rawResults.push(direct);
        } else {
            const searched = await meli.searchCatalog(marketplaceId, rawQ);
            const list = Array.isArray(searched?.results) ? searched.results.slice(0, 6) : [];
            const enriched = await runPool(list, 4, async (item: any) => {
                if (!item?.id) return item;
                const full = await meli.getCatalogProduct(marketplaceId, String(item.id));
                return full?.id ? full : item;
            });
            rawResults.push(...enriched.filter(Boolean));
        }

        return NextResponse.json({
            ok: true,
            results: rawResults.map(formatCatalogProduct).filter(Boolean),
        });
    } catch (err: any) {
        return NextResponse.json({ ok: false, error: err?.message || 'Error buscando catálogos en MeLi' }, { status: 500 });
    }
}

/**
 * POST /api/catalog/replicar/catalog-candidates
 * Analiza en modo lectura las candidatas de catálogo para hasta 50 publicaciones
 * comparando presentación, peso, volumen y piezas vs la publicación origen.
 */
export async function POST(req: NextRequest) {
    try {
        const body = await req.json().catch(() => null);
        const sourceId = body?.source_marketplace_id?.trim() || '';
        const targetId = body?.target_marketplace_id?.trim() || '';
        const rawIds: string[] = Array.isArray(body?.publicacion_ids) ? body.publicacion_ids : [];
        const pubIds = Array.from(new Set(rawIds.map((s) => String(s || '').trim()).filter(Boolean)));

        if (!sourceId || !targetId) {
            return NextResponse.json({ ok: false, error: 'Se requieren source_marketplace_id y target_marketplace_id' }, { status: 400 });
        }
        if (pubIds.length === 0 || pubIds.length > 50) {
            return NextResponse.json({ ok: false, error: 'Selecciona entre 1 y 50 publicaciones' }, { status: 400 });
        }

        const [{ data: pubs, error: pubErr }, { data: maps }, { data: stateRows }] = await Promise.all([
            supabaseAdmin
                .from('publicaciones_externas')
                .select(`
                    id, marketplace_id, external_item_id, titulo, url_imagen, permalink,
                    precio_venta, seller_sku, seller_custom_field, brand, model, gtin, ean,
                    es_bundle, id_producto_catalogo
                `)
                .in('id', pubIds),
            supabaseAdmin
                .from('mapeo_publicacion_articulo')
                .select('publicacion_id, articulo_id, cantidad_requerida, articulos(nombre, marca, modelo, codigo_universal, peso_kg, largo_cm, ancho_cm, alto_cm)')
                .in('publicacion_id', pubIds),
            supabaseAdmin
                .from('replication_item_state')
                .select('source_publicacion_id, overrides_json')
                .eq('target_marketplace_id', targetId)
                .in('source_publicacion_id', pubIds),
        ]);

        if (pubErr) {
            return NextResponse.json({ ok: false, error: pubErr.message }, { status: 500 });
        }

        const pubRows = pubs || [];
        const itemIds = pubRows.map((p: any) => p.external_item_id).filter(Boolean);
        const { data: childRows } = itemIds.length > 0
            ? await supabaseAdmin
                .from('publicaciones_externas')
                .select('par_item_id, id_producto_catalogo')
                .eq('marketplace_id', sourceId)
                .in('par_item_id', itemIds)
                .not('id_producto_catalogo', 'is', null)
                .neq('status_externo', 'closed')
            : { data: [] as any[] };

        const childCatByPar = new Map<string, string>();
        for (const c of childRows || []) {
            if (c.par_item_id && c.id_producto_catalogo && !childCatByPar.has(c.par_item_id)) {
                childCatByPar.set(c.par_item_id, c.id_producto_catalogo);
            }
        }

        const compsByPub = new Map<string, any[]>();
        for (const m of maps || []) {
            if (!compsByPub.has(m.publicacion_id)) compsByPub.set(m.publicacion_id, []);
            compsByPub.get(m.publicacion_id)!.push(m);
        }

        const stateByPub = new Map<string, any>();
        for (const s of stateRows || []) {
            stateByPub.set(s.source_publicacion_id, s.overrides_json || {});
        }

        const meli = new MeliAdapter();
        let meliWarning: string | null = null;

        // Batch best-effort de fotos y dimensiones/peso reales de las publicaciones origen
        let sourceSnapMap = new Map<string, any>();
        if (itemIds.length > 0) {
            try {
                sourceSnapMap = await meli.getItemsPackageAttributesBatch(sourceId, itemIds);
            } catch { /* best-effort */ }
        }

        const items = await runPool(pubRows, 5, async (p: any) => {
            const ov = stateByPub.get(p.id) || {};
            const comps = compsByPub.get(p.id) || [];
            const primaryMap = comps[0] || null;
            const art = primaryMap?.articulos
                ? (Array.isArray(primaryMap.articulos) ? primaryMap.articulos[0] : primaryMap.articulos)
                : null;
            const packQty = Math.max(1, Number(primaryMap?.cantidad_requerida || 1));

            const sourceCatalogId = p.id_producto_catalogo || childCatByPar.get(p.external_item_id) || null;
            const savedDecision = ov?.catalog_decision === 'approve' || ov?.catalog_decision === 'discard'
                ? ov.catalog_decision
                : (ov?.skip_catalog ? 'discard' : null);
            const approvedCatalogId = ov?.approved_catalog_product_id
                ? String(ov.approved_catalog_product_id).trim()
                : null;

            const rawSku = String(ov?.seller_sku || p.seller_custom_field || p.seller_sku || '').trim();
            const cleanSku = rawSku && !/^[0-9a-f]{8}$/i.test(rawSku) ? rawSku : null;
            const parsedGtin = normalizeGtins(String(ov?.gtin || p.gtin || p.ean || art?.codigo_universal || '').trim());
            const gtin = parsedGtin.list[0] || null;

            const targetCatalogLookup = approvedCatalogId || sourceCatalogId;
            let rawCandidate: any = null;
            let fromSourceCatalog = Boolean(sourceCatalogId) && (!approvedCatalogId || approvedCatalogId === sourceCatalogId);

            try {
                if (targetCatalogLookup) {
                    rawCandidate = await meli.getCatalogProduct(sourceId, targetCatalogLookup);
                } else if (gtin || (p.brand && p.model) || p.titulo) {
                    const query = gtin || [p.brand || art?.marca, p.model || art?.modelo].filter(Boolean).join(' ') || p.titulo;
                    if (query) {
                        const sr = await meli.searchCatalog(sourceId, String(query));
                        const first = Array.isArray(sr?.results) && sr.results.length > 0 ? sr.results[0] : null;
                        if (first?.id) {
                            rawCandidate = await meli.getCatalogProduct(sourceId, String(first.id));
                            if (!rawCandidate) rawCandidate = first;
                        }
                    }
                    fromSourceCatalog = false;
                }
            } catch (err: any) {
                if (!meliWarning) meliWarning = err?.message || 'Error consultando catálogo en MeLi';
            }

            const evaluation = evaluateCatalogCongruence(
                {
                    titulo: String(ov?.family_name || p.titulo || ''),
                    seller_sku: cleanSku,
                    cantidad_requerida: packQty,
                    es_bundle: Boolean(p.es_bundle) || comps.length > 1,
                    components_count: comps.length,
                },
                rawCandidate,
                { from_source_catalog: fromSourceCatalog },
            );

            const srcSnap = sourceSnapMap.get(p.external_item_id) || null;
            const fallbackThumb = toOriginalMeliUrl(p.url_imagen) || null;
            const srcPictures: string[] = Array.isArray(srcSnap?.pictures) && srcSnap.pictures.length > 0
                ? srcSnap.pictures.map((u: string) => toOriginalMeliUrl(u) || u).filter(Boolean)
                : (fallbackThumb ? [fallbackThumb] : []);
            const srcWeightG: number | null =
                srcSnap?.meli_measured?.weight_g
                ?? srcSnap?.seller_package?.weight_g
                ?? (art?.peso_kg != null && Number(art.peso_kg) > 0 ? Math.round(Number(art.peso_kg) * 1000 * packQty) : null);
            const srcHeightCm: number | null =
                srcSnap?.seller_package?.height_cm
                ?? (art?.alto_cm != null && Number(art.alto_cm) > 0 ? Number(art.alto_cm) : null);
            const srcWidthCm: number | null =
                srcSnap?.seller_package?.width_cm
                ?? (art?.ancho_cm != null && Number(art.ancho_cm) > 0 ? Number(art.ancho_cm) : null);
            const srcLengthCm: number | null =
                srcSnap?.seller_package?.length_cm
                ?? (art?.largo_cm != null && Number(art.largo_cm) > 0 ? Number(art.largo_cm) : null);

            return {
                publicacion_id: p.id,
                external_item_id: p.external_item_id,
                source: {
                    titulo: String(ov?.family_name || p.titulo || ''),
                    url_imagen: srcPictures[0] || fallbackThumb,
                    pictures: srcPictures.slice(0, 6),
                    permalink: p.permalink || null,
                    precio_venta: p.precio_venta != null ? Number(p.precio_venta) : null,
                    seller_sku: cleanSku,
                    gtin,
                    brand: String(ov?.brand || p.brand || art?.marca || '').trim() || null,
                    model: String(ov?.model || p.model || art?.modelo || '').trim() || null,
                    cantidad_requerida: packQty,
                    components_count: comps.length,
                    es_bundle: Boolean(p.es_bundle) || comps.length > 1,
                    source_catalog_product_id: sourceCatalogId,
                    weight_g: srcWeightG,
                    height_cm: srcHeightCm,
                    width_cm: srcWidthCm,
                    length_cm: srcLengthCm,
                },
                candidate: formatCatalogProduct(rawCandidate),
                congruence: evaluation,
                decision: savedDecision,
                approved_catalog_product_id: approvedCatalogId,
            };
        });

        const orderMap = new Map(pubIds.map((id, i) => [id, i]));
        items.sort((a, b) => (orderMap.get(a.publicacion_id) ?? 0) - (orderMap.get(b.publicacion_id) ?? 0));

        const summary = {
            total: items.length,
            congruent_inherited: items.filter((i) => i.congruence.level === 'congruent_inherited').length,
            needs_review: items.filter((i) => i.congruence.level === 'needs_review').length,
            mismatch: items.filter((i) => i.congruence.level === 'mismatch').length,
            none: items.filter((i) => i.congruence.level === 'none').length,
            approved: items.filter((i) => i.decision === 'approve').length,
            discarded: items.filter((i) => i.decision === 'discard').length,
            pending_decision: items.filter((i) => i.congruence.level !== 'none' && !i.decision).length,
        };

        return NextResponse.json({
            ok: true,
            meli_warning: meliWarning,
            summary,
            items,
        });
    } catch (err: any) {
        return NextResponse.json({ ok: false, error: err?.message || 'Error analizando candidatos de catálogo' }, { status: 500 });
    }
}
