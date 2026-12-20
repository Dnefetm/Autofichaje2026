import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';

/**
 * DELETE /api/catalog/[id]
 * - Con `?solo_ficha=1`: borra ÚNICAMENTE las fichas técnicas (fichas_tecnicas)
 *   sin tocar el artículo maestro, alias, stock, ingresos ni publicaciones.
 * - Sin `?solo_ficha=1`: borrado total del artículo, BLOQUEADO con HTTP 409
 *   si tiene ingresos, egresos, stock físico/reservado o publicaciones activas.
 */
export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
    const { id } = await params;
    if (!id) return NextResponse.json({ ok: false, error: 'id requerido' }, { status: 400 });

    const soloFicha = new URL(req.url).searchParams.get('solo_ficha') === '1';

    try {
        if (soloFicha) {
            const { error: fichaErr } = await supabaseAdmin
                .from('fichas_tecnicas')
                .delete()
                .eq('articulo_id', id);
            if (fichaErr) throw fichaErr;
            return NextResponse.json({ ok: true, mode: 'solo_ficha' });
        }

        // Guardas de seguridad obligatorias antes de borrar un artículo maestro
        const [
            { count: ingCount },
            { count: egrCount },
            { data: snap },
            { data: mapeos },
        ] = await Promise.all([
            supabaseAdmin.from('ingresos').select('id', { count: 'exact', head: true }).eq('articulo_id', id),
            supabaseAdmin.from('egresos').select('id', { count: 'exact', head: true }).eq('articulo_id', id),
            supabaseAdmin.from('inventory_snapshot').select('physical_stock, reserved_stock').eq('sku', id).maybeSingle(),
            supabaseAdmin.from('mapeo_publicacion_articulo').select('publicacion_id').eq('articulo_id', id),
        ]);

        const razones: string[] = [];
        if ((ingCount ?? 0) > 0) razones.push(`${ingCount} ingreso(s) de bodega`);
        if ((egrCount ?? 0) > 0) razones.push(`${egrCount} egreso(s) de bodega`);
        if (Number(snap?.physical_stock ?? 0) > 0 || Number(snap?.reserved_stock ?? 0) > 0) {
            razones.push(`stock activo (físico: ${snap?.physical_stock ?? 0}, reservado: ${snap?.reserved_stock ?? 0})`);
        }
        const pubIds = Array.from(new Set((mapeos || []).map((m: any) => m?.publicacion_id).filter(Boolean)));
        if (pubIds.length > 0) {
            const { count: activePubCount } = await supabaseAdmin
                .from('publicaciones_externas')
                .select('id', { count: 'exact', head: true })
                .in('id', pubIds)
                .neq('status_externo', 'closed');
            if ((activePubCount ?? 0) > 0) {
                razones.push(`${activePubCount} publicación(es) activa(s) en MeLi`);
            }
        }
        if (razones.length > 0) {
            return NextResponse.json(
                {
                    ok: false,
                    error: `No se puede borrar este artículo del catálogo porque tiene: ${razones.join(', ')}. Usa "Borrar ficha" (?solo_ficha=1) si solo deseas regenerar la ficha técnica.`,
                },
                { status: 409 },
            );
        }

        // 1) Fichas técnicas del artículo (cascada: ficha_imagenes, ficha_pdfs, ficha_extracciones, ficha_auditoria)
        await supabaseAdmin.from('fichas_tecnicas').delete().eq('articulo_id', id);

        // 2) Hijos sin ON DELETE CASCADE que bloquearían el borrado del artículo
        await supabaseAdmin.from('costos_articulo').delete().eq('articulo_id', id);
        await supabaseAdmin.from('precio_revisiones_manuales').delete().eq('articulo_id', id);
        await supabaseAdmin.from('reservaciones_stock').delete().eq('articulo_id', id);

        // 3) Artículo (cascada: proveedor_articulos_alias, mapeo_publicacion_articulo, marketplace_prices, etc.)
        const { error } = await supabaseAdmin.from('articulos').delete().eq('articulo_id', id);
        if (error) {
            const msg = String(error?.message || '');
            if (msg.includes('orden_items') || (error as any)?.code === '23503') {
                return NextResponse.json(
                    { ok: false, error: 'No se puede borrar: el artículo tiene ventas/órdenes asociadas.' },
                    { status: 409 },
                );
            }
            throw error;
        }

        return NextResponse.json({ ok: true });
    } catch (e: any) {
        return NextResponse.json({ ok: false, error: e?.message || 'Error al borrar el artículo' }, { status: 500 });
    }
}
