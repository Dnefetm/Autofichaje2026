import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';
import { resolvePublishableImageUrls } from '@/lib/image-utils';
import { checkPublishDuplicates, normalizeGtins } from '@/lib/publish-duplicates';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

interface PreflightItemInput {
    articulo_id: string;
    sku?: string;
    proveedor?: string;
}

interface StorePriceBreakdown {
    sale_price: number | null;
    base_price: number | null;
    rule_name: string | null;
    margen_pct: number | null;
    comision_pct: number | null;
    envio_fijo: number | null;
    status: string;
    error?: string;
}

async function discoverCategoryBestEffort(nombre: string): Promise<{ category_id: string | null; category_name: string | null }> {
    const q = nombre.slice(0, 80).trim();
    if (!q) return { category_id: null, category_name: null };
    try {
        const res = await fetch(
            `https://api.mercadolibre.com/sites/MLM/domain_discovery/search?limit=1&q=${encodeURIComponent(q)}`,
            { signal: AbortSignal.timeout(4000) },
        );
        if (!res.ok) return { category_id: null, category_name: null };
        const data = await res.json();
        const first = Array.isArray(data) ? data[0] : null;
        return {
            category_id: first?.category_id ? String(first.category_id) : null,
            category_name: first?.category_name ? String(first.category_name) : null,
        };
    } catch {
        return { category_id: null, category_name: null };
    }
}

/**
 * POST /api/publish/preflight
 * Pre-vuelo ligero y agnóstico de proveedor (SIN llamadas a OpenAI) para que el operario
 * inspeccione y opcionalmente ajuste precio y stock antes de encolar en `/api/publish/batch`.
 */
export async function POST(req: NextRequest) {
    try {
        const body = await req.json().catch(() => null);
        const rawItems: PreflightItemInput[] = Array.isArray(body?.items) ? body.items : [];
        const marketplaceIds: string[] = Array.isArray(body?.marketplace_ids)
            ? Array.from(new Set(body.marketplace_ids.map((x: any) => String(x || '').trim()).filter(Boolean)))
            : [];
        const listingType: 'gold_special' | 'gold_pro' =
            body?.listing_type_id === 'gold_pro' ? 'gold_pro' : 'gold_special';

        if (rawItems.length === 0) {
            return NextResponse.json({ ok: false, error: 'Se requiere items[] con al menos un articulo_id' }, { status: 400 });
        }
        if (rawItems.length > 50) {
            return NextResponse.json({ ok: false, error: 'Máximo 50 artículos por pre-vuelo' }, { status: 400 });
        }
        if (marketplaceIds.length === 0) {
            return NextResponse.json({ ok: false, error: 'Se requiere al menos un marketplace_id' }, { status: 400 });
        }
        if (marketplaceIds.length > 10) {
            return NextResponse.json({ ok: false, error: 'Máximo 10 tiendas por pre-vuelo' }, { status: 400 });
        }

        const dedupItems: PreflightItemInput[] = [];
        const seenArtIds = new Set<string>();
        for (const it of rawItems) {
            const artId = String(it?.articulo_id || '').trim();
            if (!artId || seenArtIds.has(artId)) continue;
            seenArtIds.add(artId);
            dedupItems.push({
                articulo_id: artId,
                sku: it?.sku ? String(it.sku).trim() : undefined,
                proveedor: it?.proveedor ? String(it.proveedor).trim() : undefined,
            });
        }

        const artIds = dedupItems.map((i) => i.articulo_id);
        if (artIds.length === 0) {
            return NextResponse.json({ ok: false, error: 'No se recibieron articulo_id válidos' }, { status: 400 });
        }

        // Batch read: articulos, fichas_tecnicas, inventory_snapshot, costos_articulo
        const [artsRes, fichasRes, invRes, costosRes] = await Promise.all([
            supabaseAdmin
                .from('articulos')
                .select('articulo_id, nombre, marca, modelo, codigo_universal, codigo_sat, imagenes, url_imagen, atributos_especificos')
                .in('articulo_id', artIds),
            supabaseAdmin
                .from('fichas_tecnicas')
                .select('id, articulo_id, atributos_categoria')
                .in('articulo_id', artIds),
            supabaseAdmin
                .from('inventory_snapshot')
                .select('sku, physical_stock')
                .in('sku', artIds),
            supabaseAdmin
                .from('costos_articulo')
                .select('articulo_id, valor, tipo_costo, creado_el')
                .in('articulo_id', artIds)
                .eq('vigente', true)
                .gt('valor', 0)
                .order('creado_el', { ascending: false }),
        ]);

        if (artsRes.error) {
            return NextResponse.json({ ok: false, error: artsRes.error.message }, { status: 500 });
        }

        const artById = new Map<string, any>();
        for (const a of artsRes.data || []) artById.set(String(a.articulo_id), a);

        const fichaByArtId = new Map<string, any>();
        const fichaIds: string[] = [];
        for (const f of fichasRes.data || []) {
            const aid = String(f.articulo_id || '');
            if (aid && !fichaByArtId.has(aid)) {
                fichaByArtId.set(aid, f);
                if (f.id) fichaIds.push(String(f.id));
            }
        }

        const fichaImgsByFichaId = new Map<string, string[]>();
        if (fichaIds.length > 0) {
            const { data: fiRows } = await supabaseAdmin
                .from('ficha_imagenes')
                .select('ficha_id, url, storage_path')
                .in('ficha_id', fichaIds);
            for (const img of fiRows || []) {
                const fid = String(img.ficha_id || '');
                const src = img.url || img.storage_path;
                if (!fid || !src) continue;
                const list = fichaImgsByFichaId.get(fid) || [];
                list.push(String(src));
                fichaImgsByFichaId.set(fid, list);
            }
        }

        const bodegaByArtId = new Map<string, number>();
        for (const inv of invRes.data || []) {
            const aid = String(inv.sku || '');
            if (!aid) continue;
            bodegaByArtId.set(aid, (bodegaByArtId.get(aid) ?? 0) + Math.max(0, Number(inv.physical_stock ?? 0)));
        }

        const costoFallbackByArtId = new Map<string, number>();
        for (const c of costosRes.data || []) {
            const aid = String(c.articulo_id || '');
            if (aid && !costoFallbackByArtId.has(aid)) {
                costoFallbackByArtId.set(aid, Number(c.valor));
            }
        }

        const processOne = async (item: PreflightItemInput) => {
            const art = artById.get(item.articulo_id);
            if (!art) {
                return {
                    articulo_id: item.articulo_id,
                    sku: item.sku || item.articulo_id,
                    error: 'Artículo no encontrado en catálogo',
                };
            }

            const ficha = fichaByArtId.get(item.articulo_id);
            const fichaAttrCat =
                ficha?.atributos_categoria && typeof ficha.atributos_categoria === 'object'
                    ? (ficha.atributos_categoria as Record<string, any>)
                    : {};

            let categoryId: string | null = fichaAttrCat.category_id ? String(fichaAttrCat.category_id) : null;
            let categoryName: string | null = fichaAttrCat.category_name ? String(fichaAttrCat.category_name) : null;

            if (!categoryId) {
                const disc = await discoverCategoryBestEffort(String(art.nombre || ''));
                categoryId = disc.category_id;
                categoryName = disc.category_name;
            }

            const effectiveCategoryForPricing = categoryId || 'MLM429553';

            const rawImgs: Array<string | null | undefined> = [
                ...(ficha?.id ? fichaImgsByFichaId.get(String(ficha.id)) || [] : []),
                art.url_imagen,
                ...(Array.isArray(art.imagenes) ? art.imagenes : []),
            ];
            const imagenesCount = resolvePublishableImageUrls(rawImgs).length;

            const compatsCount = Array.isArray(art.atributos_especificos?.compatibilidades)
                ? art.atributos_especificos.compatibilidades.length
                : 0;
            const stockBodega = bodegaByArtId.get(item.articulo_id) ?? 0;

            // Consultar stock publicable, precio por cada tienda y semáforo anti-duplicados en paralelo
            const gtinList = normalizeGtins(String(art.codigo_universal || '')).list;
            const skuEfectivo = item.sku || art.modelo || item.articulo_id;
            const [stockRes, dupMap, priceResults] = await Promise.all([
                supabaseAdmin.rpc('fn_stock_publicable', {
                    p_articulo_id: item.articulo_id,
                    p_proveedor: item.proveedor || null,
                }),
                checkPublishDuplicates(supabaseAdmin, {
                    marketplace_ids: marketplaceIds,
                    articulo_id: item.articulo_id,
                    seller_sku: skuEfectivo,
                    gtins: gtinList,
                    listing_type_id: listingType,
                    cantidad_requerida: 1,
                }),
                Promise.all(
                    marketplaceIds.map(async (mktId) => {
                        const { data: rpcPrice, error: rpcErr } = await supabaseAdmin.rpc('fn_calcular_precio_prepublicacion', {
                            p_articulo_id: item.articulo_id,
                            p_marketplace_id: mktId,
                            p_category_id: effectiveCategoryForPricing,
                            p_listing_type_id: listingType,
                            p_cantidad_requerida: 1,
                        });
                        const p = rpcPrice as any;
                        const entry: StorePriceBreakdown = rpcErr
                            ? {
                                  sale_price: null,
                                  base_price: costoFallbackByArtId.get(item.articulo_id) ?? null,
                                  rule_name: null,
                                  margen_pct: null,
                                  comision_pct: null,
                                  envio_fijo: null,
                                  status: 'rpc_error',
                                  error: rpcErr.message,
                              }
                            : {
                                  sale_price: p?.sale_price != null ? Number(p.sale_price) : null,
                                  base_price:
                                      p?.base_price != null
                                          ? Number(p.base_price)
                                          : (costoFallbackByArtId.get(item.articulo_id) ?? null),
                                  rule_name: p?.rule_name || null,
                                  margen_pct: p?.margen_pct != null ? Number(p.margen_pct) : null,
                                  comision_pct: p?.comision_pct != null ? Number(p.comision_pct) : null,
                                  envio_fijo: p?.envio_fijo != null ? Number(p.envio_fijo) : null,
                                  status: String(p?.status || (p?.sale_price != null ? 'valid' : 'no_price')),
                                  ...(p?.reason ? { error: String(p.reason) } : {}),
                              };
                        return [mktId, entry] as const;
                    }),
                ),
            ]);

            const stockPol = stockRes.data as any;
            let stockCalculado = stockBodega;
            let stockModo = stockBodega > 0 ? 'fisico_bodega' : 'fisico';
            let diasPreparacion = 0;
            if (!stockRes.error && stockPol && stockPol.modo && stockPol.modo !== 'sin_politica') {
                stockModo = String(stockPol.modo);
                stockCalculado = stockPol.stock != null ? Number(stockPol.stock) : stockBodega;
                diasPreparacion = Math.max(0, Math.min(60, Number(stockPol.dias_preparacion ?? 0) || 0));
            }
            const tieneDuplicadoExacto = Object.values(dupMap || {}).some((d: any) => d?.level === 'exact');

            const preciosPorTienda: Record<string, StorePriceBreakdown> = {};
            let precioSugerido: number | null = null;
            let costoBase: number | null = costoFallbackByArtId.get(item.articulo_id) ?? null;

            for (const [mktId, entry] of priceResults) {
                preciosPorTienda[mktId] = entry;
                if (precioSugerido === null && entry.sale_price != null && entry.sale_price > 0) {
                    precioSugerido = entry.sale_price;
                }
                if (costoBase === null && entry.base_price != null && entry.base_price > 0) {
                    costoBase = entry.base_price;
                }
            }

            return {
                articulo_id: item.articulo_id,
                sku: item.sku || art.modelo || item.articulo_id,
                nombre: art.nombre || '',
                marca: art.marca || '',
                codigo_sat: art.codigo_sat || null,
                category_id: categoryId,
                category_name: categoryName,
                imagenes_count: imagenesCount,
                compats_count: compatsCount,
                stock_bodega: stockBodega,
                stock_calculado: stockCalculado,
                stock_modo: stockModo,
                dias_preparacion: diasPreparacion,
                duplicados_por_tienda: dupMap,
                tiene_duplicado_exacto: tieneDuplicadoExacto,
                costo_base: costoBase,
                precio_sugerido: precioSugerido,
                precios_por_tienda: preciosPorTienda,
            };
        };

        const rows: any[] = [];
        const BATCH = 5;
        for (let i = 0; i < dedupItems.length; i += BATCH) {
            const chunk = dedupItems.slice(i, i + BATCH);
            const part = await Promise.all(chunk.map(processOne));
            rows.push(...part);
        }

        return NextResponse.json({ ok: true, rows });
    } catch (e: any) {
        return NextResponse.json({ ok: false, error: e?.message || 'Error en preflight' }, { status: 500 });
    }
}
