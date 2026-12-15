import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

/**
 * GET /api/dai/skus?proveedor=DAI Autopartes&busqueda=6985&solo_sin_ficha=1&min_costo=200&max_costo=&con_ean=1&con_sat=1&page=1&limit=100
 * Lista los SKUs de la lista de precios del proveedor con paginación real (sin techo 400),
 * indicando por cada uno si ya tiene ficha de catálogo generada (ficha_articulo_id).
 */
export async function GET(req: NextRequest) {
    const sp = req.nextUrl.searchParams;
    const proveedor = sp.get('proveedor') || 'DAI Autopartes';
    const busqueda = (sp.get('busqueda') || '').trim();
    const soloSinFicha = sp.get('solo_sin_ficha') === '1';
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

    if (!soloSinFicha) {
        const { data, count, error } = await buildBaseQuery(true).range(offset, offset + limit - 1);
        if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 });

        const filas = (data || []) as any[];
        const skus = filas.map((f) => String(f.sku_proveedor ?? '').trim()).filter(Boolean);
        const fichaPorSku = new Map<string, string>();
        if (skus.length > 0) {
            const { data: aliasRows } = await supabaseAdmin
                .from('proveedor_articulos_alias')
                .select('modelo_excel, articulo_id')
                .eq('proveedor', proveedor)
                .in('modelo_excel', skus)
                .not('articulo_id', 'is', null);
            for (const a of aliasRows || []) {
                const m = String(a.modelo_excel ?? '').trim();
                if (m && a.articulo_id && !fichaPorSku.has(m)) fichaPorSku.set(m, String(a.articulo_id));
            }
        }

        const filasConFicha = filas.map((f) => ({
            ...f,
            ficha_articulo_id: fichaPorSku.get(String(f.sku_proveedor ?? '').trim()) || null,
        }));
        const total = count ?? filasConFicha.length;
        return NextResponse.json({
            ok: true,
            filas: filasConFicha,
            total,
            con_ficha: filasConFicha.filter((f) => f.ficha_articulo_id !== null).length,
            page,
            limit,
            has_more: offset + filasConFicha.length < total,
        });
    }

    // solo_sin_ficha=1: cargar todos los SKUs vinculados del proveedor en bloques acotados y escanear páginas reales
    const linkedSkus = new Set<string>();
    const ALIAS_CHUNK = 1000;
    const MAX_ALIAS_CHUNKS = 50;
    for (let c = 0; c < MAX_ALIAS_CHUNKS; c++) {
        const from = c * ALIAS_CHUNK;
        const { data: aliasChunk, error: aliasErr } = await supabaseAdmin
            .from('proveedor_articulos_alias')
            .select('modelo_excel')
            .eq('proveedor', proveedor)
            .not('articulo_id', 'is', null)
            .range(from, from + ALIAS_CHUNK - 1);
        if (aliasErr) return NextResponse.json({ ok: false, error: aliasErr.message }, { status: 500 });
        const rows = aliasChunk || [];
        for (const a of rows) {
            const m = String(a.modelo_excel ?? '').trim();
            if (m) linkedSkus.add(m);
        }
        if (rows.length < ALIAS_CHUNK) break;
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
            const sku = String(row.sku_proveedor ?? '').trim();
            if (linkedSkus.has(sku)) continue;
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
    const filasSinFicha = collected.slice(0, limit).map((f) => ({
        ...f,
        ficha_articulo_id: null,
    }));

    return NextResponse.json({
        ok: true,
        filas: filasSinFicha,
        total: null,
        con_ficha: linkedSkus.size,
        page,
        limit,
        has_more: hasMore,
    });
}
