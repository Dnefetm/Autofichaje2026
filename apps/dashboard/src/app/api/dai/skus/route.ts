import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

function cleanEan(v: unknown): string {
    return String(v ?? '').trim().replace(/^'+/, '').replace(/\D/g, '');
}

function normalizeModelKey(v: unknown): string {
    return String(v ?? '').trim().toLowerCase();
}

function deriveMarcaHint(proveedor: string): string {
    const p = proveedor.trim();
    if (!p) return '';
    if (p.toLowerCase().startsWith('dai')) return 'dai';
    return p.split(/\s+/)[0] || p;
}

interface CatalogLookupMaps {
    fichaPorSkuLower: Map<string, string>;
    catPorSkuLower: Map<string, string>;
    catPorEan: Map<string, string>;
    stockPorArtId: Map<string, number>;
}

/**
 * Cruza un subconjunto acotado de filas de `precios_proveedor` (<= 200) contra:
 * 1) `proveedor_articulos_alias` (ficha_articulo_id)
 * 2) `articulos` por EAN limpio y por modelo+marca (catalogo_articulo_id)
 * 3) `inventory_snapshot` (stock_bodega agregado por articulo_id)
 */
async function buildCatalogLookupForRows(filas: any[], proveedor: string): Promise<CatalogLookupMaps> {
    const fichaPorSkuLower = new Map<string, string>();
    const catPorSkuLower = new Map<string, string>();
    const catPorEan = new Map<string, string>();
    const stockPorArtId = new Map<string, number>();

    if (filas.length === 0) {
        return { fichaPorSkuLower, catPorSkuLower, catPorEan, stockPorArtId };
    }

    const skusExact = Array.from(new Set(filas.map((f) => String(f.sku_proveedor ?? '').trim()).filter(Boolean)));
    const eansClean = Array.from(new Set(filas.map((f) => cleanEan(f.codigo_barra)).filter(Boolean)));
    const marcaHint = deriveMarcaHint(proveedor);

    // 1. Alias existentes de este proveedor
    if (skusExact.length > 0) {
        const { data: aliasRows } = await supabaseAdmin
            .from('proveedor_articulos_alias')
            .select('modelo_excel, articulo_id')
            .eq('proveedor', proveedor)
            .in('modelo_excel', skusExact)
            .not('articulo_id', 'is', null);

        for (const a of aliasRows || []) {
            const k = normalizeModelKey(a.modelo_excel);
            if (k && a.articulo_id && !fichaPorSkuLower.has(k)) {
                fichaPorSkuLower.set(k, String(a.articulo_id));
            }
        }
    }

    // 2a. Artículos por EAN limpio
    if (eansClean.length > 0) {
        const { data: eanArts } = await supabaseAdmin
            .from('articulos')
            .select('articulo_id, codigo_universal, marca, modelo')
            .in('codigo_universal', eansClean);

        for (const art of eanArts || []) {
            const ean = cleanEan(art.codigo_universal);
            if (ean && art.articulo_id && !catPorEan.has(ean)) {
                catPorEan.set(ean, String(art.articulo_id));
            }
        }
    }

    // 2b. Artículos de la marca (cubre variantes de mayúsculas/minúsculas como 'Dai' vs 'DAI', '7408-Kit' vs '7408-KIT')
    const skuSetLower = new Set(skusExact.map(normalizeModelKey));
    if (marcaHint) {
        const ART_CHUNK = 1000;
        const MAX_ART_CHUNKS = 10;
        for (let c = 0; c < MAX_ART_CHUNKS; c++) {
            const from = c * ART_CHUNK;
            const { data: brandArts } = await supabaseAdmin
                .from('articulos')
                .select('articulo_id, modelo, codigo_universal')
                .ilike('marca', `%${marcaHint}%`)
                .range(from, from + ART_CHUNK - 1);

            const rows = brandArts || [];
            for (const art of rows) {
                const mk = normalizeModelKey(art.modelo);
                if (mk && skuSetLower.has(mk) && art.articulo_id && !catPorSkuLower.has(mk)) {
                    catPorSkuLower.set(mk, String(art.articulo_id));
                }
                const ean = cleanEan(art.codigo_universal);
                if (ean && !catPorEan.has(ean) && art.articulo_id) {
                    catPorEan.set(ean, String(art.articulo_id));
                }
            }
            if (rows.length < ART_CHUNK) break;
        }
    }

    // 3. Stock físico en bodega (inventory_snapshot.sku guarda articulo_id)
    const allArtIds = Array.from(
        new Set([
            ...Array.from(fichaPorSkuLower.values()),
            ...Array.from(catPorSkuLower.values()),
            ...Array.from(catPorEan.values()),
        ]),
    );

    const INV_CHUNK = 200;
    for (let i = 0; i < allArtIds.length; i += INV_CHUNK) {
        const slice = allArtIds.slice(i, i + INV_CHUNK);
        const { data: invRows } = await supabaseAdmin
            .from('inventory_snapshot')
            .select('sku, physical_stock')
            .in('sku', slice);

        for (const r of invRows || []) {
            const id = String(r.sku ?? '').trim();
            if (!id) continue;
            stockPorArtId.set(id, (stockPorArtId.get(id) ?? 0) + Math.max(0, Number(r.physical_stock ?? 0)));
        }
    }

    return { fichaPorSkuLower, catPorSkuLower, catPorEan, stockPorArtId };
}

function mapRowsWithCatalog(filas: any[], maps: CatalogLookupMaps) {
    return filas.map((f) => {
        const skuKey = normalizeModelKey(f.sku_proveedor);
        const eanKey = cleanEan(f.codigo_barra);
        const fichaId = maps.fichaPorSkuLower.get(skuKey) || null;
        const catId = (eanKey ? maps.catPorEan.get(eanKey) : null) || maps.catPorSkuLower.get(skuKey) || fichaId || null;
        const uniqueIds = Array.from(new Set([fichaId, catId].filter(Boolean) as string[]));
        const stockBodega = uniqueIds.reduce((sum, id) => sum + (maps.stockPorArtId.get(id) ?? 0), 0);

        return {
            ...f,
            ficha_articulo_id: fichaId,
            catalogo_articulo_id: catId,
            en_catalogo: Boolean(fichaId || catId),
            stock_bodega: stockBodega,
        };
    });
}

/**
 * GET /api/dai/skus?proveedor=DAI Autopartes&busqueda=6985&solo_sin_ficha=1&en_bodega=1&en_catalogo=1&min_costo=200&con_ean=1&con_sat=1&page=1&limit=100
 * Lista los SKUs de la lista de precios del proveedor con paginación real (sin techo 400),
 * indicando ficha generada (`ficha_articulo_id`), coincidencia en catálogo (`catalogo_articulo_id`) y stock en bodega (`stock_bodega`).
 */
export async function GET(req: NextRequest) {
    const sp = req.nextUrl.searchParams;
    const proveedor = sp.get('proveedor') || 'DAI Autopartes';
    const busqueda = (sp.get('busqueda') || '').trim();
    const soloSinFicha = sp.get('solo_sin_ficha') === '1';
    const enBodega = sp.get('en_bodega') === '1';
    const enCatalogo = sp.get('en_catalogo') === '1';
    const conEan = sp.get('con_ean') === '1';
    const conSat = sp.get('con_sat') === '1';
    const minCostoRaw = sp.get('min_costo');
    const maxCostoRaw = sp.get('max_costo');
    const minCosto = minCostoRaw !== null && minCostoRaw.trim() !== '' ? Number(minCostoRaw) : null;
    const maxCosto = maxCostoRaw !== null && maxCostoRaw.trim() !== '' ? Number(maxCostoRaw) : null;
    const reqLimit = Number(sp.get('limit') || '100');
    const limit = Math.min(200, Math.max(1, isNaN(reqLimit) ? 100 : reqLimit));
    const reqPage = Number(sp.get('page') || '1');
    const page = Math.max(1, isNaN(reqPage) ? 1 : Math.floor(reqPage));
    const offset = (page - 1) * limit;

    const buildBaseQuery = (withCount: boolean) => {
        let q = supabaseAdmin
            .from('precios_proveedor')
            .select(
                'sku_proveedor, descripcion, valor, codigo_barra, codigo_sat',
                withCount ? { count: 'exact' } : undefined,
            )
            .eq('proveedor', proveedor)
            .eq('vigente', true)
            .order('sku_proveedor', { ascending: true });

        if (busqueda) {
            q = q.or(`sku_proveedor.ilike.%${busqueda}%,descripcion.ilike.%${busqueda}%`);
        }
        if (minCosto !== null && !isNaN(minCosto)) {
            q = q.gte('valor', minCosto);
        }
        if (maxCosto !== null && !isNaN(maxCosto)) {
            q = q.lte('valor', maxCosto);
        }
        if (conEan) {
            q = q.not('codigo_barra', 'is', null).neq('codigo_barra', '');
        }
        if (conSat) {
            q = q.not('codigo_sat', 'is', null).neq('codigo_sat', '');
        }
        return q;
    };

    // Camino rápido: sin filtros cruzados en memoria (`solo_sin_ficha`, `en_bodega`, `en_catalogo`)
    if (!soloSinFicha && !enBodega && !enCatalogo) {
        const { data, count, error } = await buildBaseQuery(true).range(offset, offset + limit - 1);
        if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 });

        const filas = (data || []) as any[];
        const maps = await buildCatalogLookupForRows(filas, proveedor);
        const filasEnriquecidas = mapRowsWithCatalog(filas, maps);
        const total = count ?? filasEnriquecidas.length;

        return NextResponse.json({
            ok: true,
            filas: filasEnriquecidas,
            total,
            con_ficha: filasEnriquecidas.filter((f) => f.ficha_articulo_id !== null).length,
            page,
            limit,
            has_more: offset + filasEnriquecidas.length < total,
        });
    }

    // Cargar SKUs/articulos vinculados al proveedor en bloques acotados (necesario si soloSinFicha, enCatalogo o enBodega)
    const linkedSkusLower = new Set<string>();
    const linkedArtIds = new Set<string>();
    if (soloSinFicha || enCatalogo || enBodega) {
        const ALIAS_CHUNK = 1000;
        const MAX_ALIAS_CHUNKS = 50;
        for (let c = 0; c < MAX_ALIAS_CHUNKS; c++) {
            const from = c * ALIAS_CHUNK;
            const { data: aliasChunk, error: aliasErr } = await supabaseAdmin
                .from('proveedor_articulos_alias')
                .select('modelo_excel, articulo_id')
                .eq('proveedor', proveedor)
                .not('articulo_id', 'is', null)
                .range(from, from + ALIAS_CHUNK - 1);
            if (aliasErr) return NextResponse.json({ ok: false, error: aliasErr.message }, { status: 500 });
            const rows = aliasChunk || [];
            for (const a of rows) {
                const mk = normalizeModelKey(a.modelo_excel);
                if (mk) linkedSkusLower.add(mk);
                if (a.articulo_id) linkedArtIds.add(String(a.articulo_id));
            }
            if (rows.length < ALIAS_CHUNK) break;
        }
    }

    // Conjunto de modelos/EAN en bodega si en_bodega=1 (acotado a la marca/alias del proveedor)
    const bodegaModelosLower = new Set<string>();
    const bodegaEans = new Set<string>();
    const marcaHintLower = deriveMarcaHint(proveedor).toLowerCase();
    if (enBodega) {
        const bodegaArtIds: string[] = [];
        const INV_SCAN_CHUNK = 1000;
        const MAX_INV_CHUNKS = 20;
        for (let c = 0; c < MAX_INV_CHUNKS; c++) {
            const from = c * INV_SCAN_CHUNK;
            const { data: invChunk, error: invErr } = await supabaseAdmin
                .from('inventory_snapshot')
                .select('sku')
                .gt('physical_stock', 0)
                .range(from, from + INV_SCAN_CHUNK - 1);
            if (invErr) return NextResponse.json({ ok: false, error: invErr.message }, { status: 500 });
            const rows = invChunk || [];
            for (const r of rows) {
                const id = String(r.sku ?? '').trim();
                if (id) bodegaArtIds.push(id);
            }
            if (rows.length < INV_SCAN_CHUNK) break;
        }

        const uniqueBodegaIds = Array.from(new Set(bodegaArtIds));
        const ART_IN_CHUNK = 200;
        for (let i = 0; i < uniqueBodegaIds.length; i += ART_IN_CHUNK) {
            const slice = uniqueBodegaIds.slice(i, i + ART_IN_CHUNK);
            const { data: arts, error: artsErr } = await supabaseAdmin
                .from('articulos')
                .select('articulo_id, modelo, marca, codigo_universal')
                .in('articulo_id', slice);
            if (artsErr) return NextResponse.json({ ok: false, error: artsErr.message }, { status: 500 });
            for (const a of arts || []) {
                const aid = String(a.articulo_id || '');
                const marcaLower = String(a.marca || '').toLowerCase();
                const matchesProv =
                    linkedArtIds.has(aid) ||
                    (marcaHintLower ? marcaLower.includes(marcaHintLower) : true);
                if (!matchesProv) continue;
                const mk = normalizeModelKey(a.modelo);
                if (mk) bodegaModelosLower.add(mk);
                const ean = cleanEan(a.codigo_universal);
                if (ean) bodegaEans.add(ean);
            }
        }
    }

    // Conjunto de modelos/EAN en catálogo si en_catalogo=1
    const catModelosLower = new Set<string>(linkedSkusLower);
    const catEans = new Set<string>();
    if (enCatalogo) {
        const marcaHint = deriveMarcaHint(proveedor);
        if (marcaHint) {
            const ART_CHUNK = 1000;
            const MAX_ART_CHUNKS = 15;
            for (let c = 0; c < MAX_ART_CHUNKS; c++) {
                const from = c * ART_CHUNK;
                const { data: brandArts, error: brandErr } = await supabaseAdmin
                    .from('articulos')
                    .select('modelo, codigo_universal')
                    .ilike('marca', `%${marcaHint}%`)
                    .range(from, from + ART_CHUNK - 1);
                if (brandErr) return NextResponse.json({ ok: false, error: brandErr.message }, { status: 500 });
                const rows = brandArts || [];
                for (const a of rows) {
                    const mk = normalizeModelKey(a.modelo);
                    if (mk) catModelosLower.add(mk);
                    const ean = cleanEan(a.codigo_universal);
                    if (ean) catEans.add(ean);
                }
                if (rows.length < ART_CHUNK) break;
            }
        }
    }

    const collected: any[] = [];
    let skipped = 0;
    const SCAN_CHUNK = 1000;
    const MAX_SCAN_CHUNKS = 30;
    for (let c = 0; c < MAX_SCAN_CHUNKS; c++) {
        const from = c * SCAN_CHUNK;
        const { data: chunkRows, error: scanErr } = await buildBaseQuery(false).range(from, from + SCAN_CHUNK - 1);
        if (scanErr) return NextResponse.json({ ok: false, error: scanErr.message }, { status: 500 });
        const rows = (chunkRows || []) as any[];
        for (const row of rows) {
            const skuLower = normalizeModelKey(row.sku_proveedor);
            const eanClean = cleanEan(row.codigo_barra);

            if (soloSinFicha && linkedSkusLower.has(skuLower)) continue;
            if (enBodega && !bodegaModelosLower.has(skuLower) && (!eanClean || !bodegaEans.has(eanClean))) continue;
            if (enCatalogo && !catModelosLower.has(skuLower) && (!eanClean || !catEans.has(eanClean))) continue;

            if (skipped < offset) {
                skipped++;
                continue;
            }
            collected.push(row);
            if (collected.length > limit) break;
        }
        if (collected.length > limit || rows.length < SCAN_CHUNK) break;
    }

    const hasMore = collected.length > limit;
    const pageSlice = collected.slice(0, limit);
    const maps = await buildCatalogLookupForRows(pageSlice, proveedor);
    const filasEnriquecidas = mapRowsWithCatalog(pageSlice, maps);

    return NextResponse.json({
        ok: true,
        filas: filasEnriquecidas,
        total: null,
        con_ficha: linkedSkusLower.size,
        page,
        limit,
        has_more: hasMore,
    });
}
