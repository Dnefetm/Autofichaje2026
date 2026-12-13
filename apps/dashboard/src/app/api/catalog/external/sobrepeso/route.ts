import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';
import { MeliAdapter, MeliPackageSnapshot } from '@gestor/adapters/meli';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

type Severity = 'critico' | 'alerta' | 'ok' | 'sin_ref';
type RefSource = 'origen_medido' | 'origen_vitrina' | 'catalogo_pack' | 'catalogo' | 'sin_ref';

const SKU_BASURA_RE = /^[0-9a-f]{8}$/i;

function formatDimsLabel(h: number | null | undefined, w: number | null | undefined, l: number | null | undefined): string | null {
    if (h == null || w == null || l == null || h <= 0 || w <= 0 || l <= 0) return null;
    const fmt = (n: number) => (Number.isInteger(n) ? String(n) : String(Math.round(n * 10) / 10));
    return `${fmt(h)}×${fmt(w)}×${fmt(l)} cm`;
}

function buildRecommendedAction(params: {
    severity: Severity;
    catalogListing: boolean;
    catalogProductId: string | null;
    freeShipping: boolean;
    hasPhysicalMeasurement: boolean;
    logisticType: string | null;
}): string {
    const { severity, catalogListing, catalogProductId, freeShipping, hasPhysicalMeasurement, logisticType } = params;
    if (severity === 'ok') return 'Peso alineado; sin acción requerida';
    if (severity === 'sin_ref') {
        return 'Completar peso/dimensiones en el artículo del catálogo para poder auditar';
    }
    if (hasPhysicalMeasurement) {
        return 'MeLi registró medición física (PACKAGE_*); verificar si el empaque real cambió o apelar en Seller Center';
    }
    if (catalogListing) {
        return 'En catálogo lo impone la ficha de MeLi; revisar si corresponde a otra presentación/pack o reportar ficha en MeLi';
    }
    if (catalogProductId) {
        return freeShipping
            ? 'Publicación tradicional con envío gratis afectado: optar a catálogo validado, enviar a Full/Colecta o apelar peso en Seller Center'
            : 'Optar a catálogo validado o enviar a Full/Colecta para medición física';
    }
    if (logisticType === 'fulfillment') {
        return 'En Full MeLi ajusta peso al recibir inventario; solicitar remedición en Seller Center si sigue inflado';
    }
    return freeShipping
        ? 'Sin catálogo y con envío gratis afectado: vincular a catálogo válido, mandar a Full/Colecta o apelar en Seller Center (la API no permite bajarlo)'
        : 'Sin catálogo: vincular a catálogo válido o despachar por Colecta/Full para que MeLi mida el paquete real';
}

export async function GET(req: NextRequest) {
    try {
        const sp = req.nextUrl.searchParams;
        const requestedMkt = sp.get('marketplace_id')?.trim() || '';
        const statusParam = sp.get('status')?.trim() === 'all' ? 'all' : 'active';
        const limitRaw = parseInt(sp.get('limit') || '300', 10);
        const limit = Math.min(Math.max(Number.isFinite(limitRaw) ? limitRaw : 300, 20), 400);

        const { data: mktRows, error: mktErr } = await supabaseAdmin
            .from('marketplace_configs')
            .select('id, account_name, marketplace, is_active')
            .in('marketplace', ['meli', 'mercadolibre'])
            .eq('is_active', true)
            .order('account_name');

        if (mktErr) {
            return NextResponse.json({ ok: false, error: mktErr.message }, { status: 500 });
        }

        const accounts = (mktRows || []).map((a: any) => ({
            id: String(a.id),
            account_name: String(a.account_name || a.id),
            marketplace: String(a.marketplace),
        }));

        if (accounts.length === 0) {
            return NextResponse.json({ ok: false, error: 'No hay cuentas activas de Mercado Libre configuradas' }, { status: 404 });
        }

        let targetMarketplaceId = requestedMkt;
        if (!targetMarketplaceId || !accounts.some((a) => a.id === targetMarketplaceId)) {
            const mejorisimoAccount = accounts.find((a) => {
                const lower = a.account_name.toLowerCase();
                return !lower.includes('histofarma') && (lower.includes('mejor') || lower.includes('sin tienda'));
            });
            targetMarketplaceId = mejorisimoAccount?.id || accounts[1]?.id || accounts[0].id;
        }

        const statuses = statusParam === 'all' ? ['active', 'paused'] : ['active'];
        const { data: pubRows, error: pubErr } = await supabaseAdmin
            .from('publicaciones_externas')
            .select(`
                id, external_item_id, titulo, url_imagen, permalink, status_externo,
                precio_venta, stock_publicado, listing_type_id, logistic_type,
                free_shipping, sold_quantity, category_id, seller_sku,
                seller_custom_field, brand, model, esta_mapeado,
                tipo_publicacion, id_producto_catalogo, user_product_id, actualizado_el
            `)
            .eq('marketplace_id', targetMarketplaceId)
            .eq('external_variation_id', '0')
            .in('status_externo', statuses)
            .order('free_shipping', { ascending: false })
            .order('sold_quantity', { ascending: false })
            .order('actualizado_el', { ascending: false })
            .limit(limit + 1);

        if (pubErr) {
            return NextResponse.json({ ok: false, error: pubErr.message }, { status: 500 });
        }

        const truncated = (pubRows || []).length > limit;
        const pubs = (pubRows || []).slice(0, limit);

        if (pubs.length === 0) {
            return NextResponse.json({
                ok: true,
                marketplace_id: targetMarketplaceId,
                accounts,
                kpis: {
                    total: 0,
                    critico: 0,
                    alerta: 0,
                    ok: 0,
                    sin_ref: 0,
                    envio_gratis_afectado: 0,
                    sin_catalogo_afectado: 0,
                },
                items: [],
                audited_at: new Date().toISOString(),
                truncated: false,
            });
        }

        const pubIds = pubs.map((p: any) => String(p.id));
        const itemIds = pubs.map((p: any) => String(p.external_item_id)).filter(Boolean);

        // Cargar mapeos + origen de replicación en paralelo (en chunks de 200 para respetar URL limits)
        const chunkArray = <T,>(arr: T[], size: number): T[][] => {
            const out: T[][] = [];
            for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
            return out;
        };

        const mapRowsPromise = Promise.all(
            chunkArray(pubIds, 200).map((chunk) =>
                supabaseAdmin
                    .from('mapeo_publicacion_articulo')
                    .select('publicacion_id, articulo_id, cantidad_requerida, articulos(articulo_id, modelo, peso_kg, alto_cm, ancho_cm, largo_cm)')
                    .in('publicacion_id', chunk),
            ),
        );

        const rbiTradPromise = Promise.all(
            chunkArray(itemIds, 200).map((chunk) =>
                supabaseAdmin
                    .from('replication_batch_items')
                    .select('target_item_id, target_catalog_item_id, source_item_id, batch_id, created_at')
                    .in('target_item_id', chunk),
            ),
        );

        const rbiCatPromise = Promise.all(
            chunkArray(itemIds, 200).map((chunk) =>
                supabaseAdmin
                    .from('replication_batch_items')
                    .select('target_item_id, target_catalog_item_id, source_item_id, batch_id, created_at')
                    .in('target_catalog_item_id', chunk),
            ),
        );

        const meli = new MeliAdapter();
        const targetSnapsPromise = meli.getItemsPackageAttributesBatch(targetMarketplaceId, itemIds);

        const [mapChunks, rbiTradChunks, rbiCatChunks, targetSnaps] = await Promise.all([
            mapRowsPromise,
            rbiTradPromise,
            rbiCatPromise,
            targetSnapsPromise,
        ]);

        const mapsByPub = new Map<string, any[]>();
        for (const res of mapChunks) {
            for (const m of (res.data || [])) {
                const pid = String(m.publicacion_id);
                const list = mapsByPub.get(pid) || [];
                list.push(m);
                mapsByPub.set(pid, list);
            }
        }

        const allRbiRows = [
            ...rbiTradChunks.flatMap((r) => r.data || []),
            ...rbiCatChunks.flatMap((r) => r.data || []),
        ].sort((a: any, b: any) => String(b.created_at || '').localeCompare(String(a.created_at || '')));

        const batchIds = Array.from(new Set(allRbiRows.map((r: any) => r.batch_id).filter(Boolean)));
        const sourceMktByBatch = new Map<string, string>();
        if (batchIds.length > 0) {
            const { data: batchRows } = await supabaseAdmin
                .from('replication_batches')
                .select('id, source_marketplace_id')
                .in('id', batchIds);
            for (const b of (batchRows || [])) {
                if (b?.id && b?.source_marketplace_id) {
                    sourceMktByBatch.set(String(b.id), String(b.source_marketplace_id));
                }
            }
        }

        const originByTargetItem = new Map<string, { source_item_id: string; source_marketplace_id: string }>();
        const sourceIdsByMkt = new Map<string, Set<string>>();
        for (const r of allRbiRows) {
            const srcItemId = r?.source_item_id ? String(r.source_item_id) : '';
            const srcMktId = r?.batch_id ? sourceMktByBatch.get(String(r.batch_id)) : undefined;
            if (!srcItemId || !srcMktId) continue;

            for (const tgtId of [r.target_item_id, r.target_catalog_item_id]) {
                if (!tgtId) continue;
                const key = String(tgtId);
                if (!originByTargetItem.has(key)) {
                    originByTargetItem.set(key, { source_item_id: srcItemId, source_marketplace_id: srcMktId });
                    if (!sourceIdsByMkt.has(srcMktId)) sourceIdsByMkt.set(srcMktId, new Set());
                    sourceIdsByMkt.get(srcMktId)!.add(srcItemId);
                }
            }
        }

        // Best-effort: leer en vivo las vitrinas origen replicadas para comparar peso medido/declarado origen
        const sourceSnapsByMkt = new Map<string, Map<string, MeliPackageSnapshot>>();
        await Promise.all(
            Array.from(sourceIdsByMkt.entries()).map(async ([srcMktId, idSet]) => {
                try {
                    const snaps = await meli.getItemsPackageAttributesBatch(srcMktId, Array.from(idSet));
                    sourceSnapsByMkt.set(srcMktId, snaps);
                } catch {
                    sourceSnapsByMkt.set(srcMktId, new Map());
                }
            }),
        );

        const items = pubs.map((pub: any) => {
            const extId = String(pub.external_item_id);
            const snap = targetSnaps.get(extId);
            const pubMaps = mapsByPub.get(String(pub.id)) || [];
            const originInfo = originByTargetItem.get(extId) || null;
            const originSnap = originInfo
                ? sourceSnapsByMkt.get(originInfo.source_marketplace_id)?.get(originInfo.source_item_id) || null
                : null;

            const isCatalog = snap ? snap.catalog_listing : pub.tipo_publicacion === 'catalogo' || pub.tipo_publicacion === 'catalogo_derivada';
            const catalogProductId = snap?.catalog_product_id ?? pub.id_producto_catalogo ?? null;
            const freeShipping = snap ? snap.free_shipping : Boolean(pub.free_shipping);
            const logisticType = snap?.logistic_type ?? pub.logistic_type ?? null;

            const meliWeightG = snap?.seller_package.weight_g ?? null;
            const meliDims = snap
                ? {
                    h: snap.seller_package.height_cm,
                    w: snap.seller_package.width_cm,
                    l: snap.seller_package.length_cm,
                }
                : { h: null, w: null, l: null };
            const meliDimsLabel = formatDimsLabel(meliDims.h, meliDims.w, meliDims.l);
            const meliVolumetricG = snap?.volumetric_weight_g ?? null;
            const meliBillableG = snap?.billable_weight_g ?? null;
            const hasPhysicalMeasurement = Boolean(
                snap && (snap.meli_measured.weight_g != null || snap.meli_measured.data_source === 'MEASUREMENT'),
            );

            // Peso/medidas de referencia (origen medido > origen vitrina > catálogo articulos)
            let refWeightG: number | null = null;
            let refDimsLabel: string | null = null;
            let refSource: RefSource = 'sin_ref';

            if (originSnap?.meli_measured.weight_g != null && originSnap.meli_measured.weight_g > 0) {
                refWeightG = originSnap.meli_measured.weight_g;
                refDimsLabel = formatDimsLabel(
                    originSnap.meli_measured.height_cm,
                    originSnap.meli_measured.width_cm,
                    originSnap.meli_measured.length_cm,
                ) || formatDimsLabel(
                    originSnap.seller_package.height_cm,
                    originSnap.seller_package.width_cm,
                    originSnap.seller_package.length_cm,
                );
                refSource = 'origen_medido';
            } else if (originSnap?.seller_package.weight_g != null && originSnap.seller_package.weight_g > 0) {
                refWeightG = originSnap.seller_package.weight_g;
                refDimsLabel = formatDimsLabel(
                    originSnap.seller_package.height_cm,
                    originSnap.seller_package.width_cm,
                    originSnap.seller_package.length_cm,
                );
                refSource = 'origen_vitrina';
            } else if (pubMaps.length > 0) {
                let sumG = 0;
                let totalQty = 0;
                let allHaveWeight = true;
                for (const m of pubMaps) {
                    const qty = Math.max(1, Number(m.cantidad_requerida || 1));
                    totalQty += qty;
                    const kg = m.articulos?.peso_kg != null ? Number(m.articulos.peso_kg) : null;
                    if (kg != null && Number.isFinite(kg) && kg > 0) {
                        sumG += Math.round(kg * 1000 * qty);
                    } else {
                        allHaveWeight = false;
                    }
                }
                if (sumG > 0 && (pubMaps.length === 1 || allHaveWeight)) {
                    refWeightG = sumG;
                    refSource = totalQty > 1 ? 'catalogo_pack' : 'catalogo';
                    if (pubMaps.length === 1) {
                        const a = pubMaps[0].articulos;
                        refDimsLabel = formatDimsLabel(
                            a?.alto_cm != null ? Number(a.alto_cm) : null,
                            a?.ancho_cm != null ? Number(a.ancho_cm) : null,
                            a?.largo_cm != null ? Number(a.largo_cm) : null,
                        );
                    }
                }
            }

            const diffG = meliWeightG != null && refWeightG != null ? Math.round(meliWeightG - refWeightG) : null;
            const ratio =
                meliWeightG != null && refWeightG != null && refWeightG > 0
                    ? Number((meliWeightG / refWeightG).toFixed(2))
                    : null;

            let severity: Severity = 'sin_ref';
            if (refWeightG != null && meliWeightG != null && diffG != null && ratio != null) {
                if (!hasPhysicalMeasurement && (ratio >= 1.8 || (diffG >= 500 && ratio >= 1.35))) {
                    severity = 'critico';
                } else if (ratio >= 1.25 || diffG >= 200) {
                    severity = 'alerta';
                } else {
                    severity = 'ok';
                }
            }

            const affectsShippingCost = Boolean(freeShipping && (severity === 'critico' || severity === 'alerta'));

            const primaryModelo = pubMaps[0]?.articulos?.modelo ? String(pubMaps[0].articulos.modelo).trim() : null;
            const rawSku = pub.seller_sku && !SKU_BASURA_RE.test(String(pub.seller_sku)) ? String(pub.seller_sku) : null;
            const displaySku = rawSku || primaryModelo || (pub.seller_custom_field && !SKU_BASURA_RE.test(String(pub.seller_custom_field)) ? String(pub.seller_custom_field) : null);

            return {
                id: String(pub.id),
                external_item_id: extId,
                titulo: String(pub.titulo || ''),
                url_imagen: pub.url_imagen || null,
                permalink: pub.permalink || null,
                status_externo: snap?.status || pub.status_externo,
                precio_venta: pub.precio_venta != null ? Number(pub.precio_venta) : null,
                stock_publicado: pub.stock_publicado != null ? Number(pub.stock_publicado) : null,
                sold_quantity: Number(pub.sold_quantity || 0),
                sku: displaySku,
                brand: pub.brand || null,
                category_id: pub.category_id || null,
                listing_type_id: pub.listing_type_id || null,
                logistic_type: logisticType,
                free_shipping: freeShipping,
                catalog_listing: isCatalog,
                catalog_product_id: catalogProductId,
                source_item_id: originInfo?.source_item_id || null,
                meli_weight_g: meliWeightG,
                meli_dims: meliDims,
                meli_dims_label: meliDimsLabel,
                meli_volumetric_g: meliVolumetricG,
                meli_billable_g: meliBillableG,
                meli_package_type: snap?.seller_package.type_name || null,
                has_physical_measurement: hasPhysicalMeasurement,
                meli_measured_weight_g: snap?.meli_measured.weight_g ?? null,
                ref_weight_g: refWeightG,
                ref_dims_label: refDimsLabel,
                ref_source: refSource,
                diff_g: diffG,
                ratio,
                severity,
                affects_shipping_cost: affectsShippingCost,
                recommended_action: buildRecommendedAction({
                    severity,
                    catalogListing: isCatalog,
                    catalogProductId,
                    freeShipping,
                    hasPhysicalMeasurement,
                    logisticType,
                }),
            };
        });

        const sevWeight: Record<Severity, number> = { critico: 0, alerta: 1, sin_ref: 2, ok: 3 };
        items.sort((a, b) => {
            if (a.affects_shipping_cost !== b.affects_shipping_cost) return a.affects_shipping_cost ? -1 : 1;
            if (sevWeight[a.severity] !== sevWeight[b.severity]) return sevWeight[a.severity] - sevWeight[b.severity];
            return (b.diff_g ?? -999999) - (a.diff_g ?? -999999);
        });

        const kpis = {
            total: items.length,
            critico: items.filter((i) => i.severity === 'critico').length,
            alerta: items.filter((i) => i.severity === 'alerta').length,
            ok: items.filter((i) => i.severity === 'ok').length,
            sin_ref: items.filter((i) => i.severity === 'sin_ref').length,
            envio_gratis_afectado: items.filter((i) => i.affects_shipping_cost).length,
            sin_catalogo_afectado: items.filter((i) => !i.catalog_listing && (i.severity === 'critico' || i.severity === 'alerta')).length,
        };

        return NextResponse.json({
            ok: true,
            marketplace_id: targetMarketplaceId,
            accounts,
            kpis,
            items,
            audited_at: new Date().toISOString(),
            truncated,
        });
    } catch (err: any) {
        return NextResponse.json({ ok: false, error: err?.message || 'Error en auditoría de sobrepeso' }, { status: 500 });
    }
}
