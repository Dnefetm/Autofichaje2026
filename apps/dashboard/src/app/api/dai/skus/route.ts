import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

/**
 * GET /api/dai/skus?proveedor=DAI Autopartes&busqueda=6985&solo_sin_ficha=1&min_costo=180&max_costo=&con_ean=1&con_sat=1&limit=200
 * Lista los SKUs de la lista de precios del proveedor (server-side, sin RLS),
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
    const reqLimit = Number(sp.get('limit') || '200');
    const limit = Math.min(200, Math.max(1, isNaN(reqLimit) ? 200 : reqLimit));
    const fetchLimit = soloSinFicha ? 400 : limit;

    let q = supabaseAdmin
        .from('precios_proveedor')
        .select('sku_proveedor, descripcion, valor, codigo_barra, codigo_sat', { count: 'exact' })
        .eq('proveedor', proveedor)
        .eq('vigente', true)
        .order('sku_proveedor', { ascending: true })
        .limit(fetchLimit);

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

    const { data, count, error } = await q;
    if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 });

    const filas = (data || []) as any[];

    // Fichas ya generadas: alias proveedor → artículo (modelo_excel = sku_proveedor)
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

    let filasConFicha = filas.map((f) => ({
        ...f,
        ficha_articulo_id: fichaPorSku.get(String(f.sku_proveedor ?? '').trim()) || null,
    }));

    const conFichaCount = filasConFicha.filter((f) => f.ficha_articulo_id !== null).length;
    if (soloSinFicha) {
        filasConFicha = filasConFicha.filter((f) => !f.ficha_articulo_id);
    }
    filasConFicha = filasConFicha.slice(0, limit);

    return NextResponse.json({
        ok: true,
        filas: filasConFicha,
        total: count ?? filasConFicha.length,
        con_ficha: conFichaCount,
    });
}
