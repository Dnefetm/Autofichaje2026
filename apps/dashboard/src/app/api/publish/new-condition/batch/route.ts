import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';
import { dispatchWorker } from '@/lib/dispatch-worker';

export const dynamic = 'force-dynamic';

interface BatchConditionInput {
    base_item_id: string;
    listing_type_id: 'gold_special' | 'gold_pro';
    free_shipping: boolean;
    price_override?: number | null;
    articulo_id?: string | null;
    cantidad_requerida?: number | null;
    create_paused?: boolean;
}

export async function POST(req: NextRequest) {
    try {
        const body = await req.json().catch(() => null);
        const marketplaceId = String(body?.marketplace_id || '').trim();
        const rawItems: BatchConditionInput[] = Array.isArray(body?.items) ? body.items : [];

        if (!marketplaceId || rawItems.length === 0) {
            return NextResponse.json(
                { ok: false, error: 'Se requieren marketplace_id y al menos 1 ítem en items[]' },
                { status: 400 },
            );
        }
        if (rawItems.length > 30) {
            return NextResponse.json(
                { ok: false, error: 'Máximo 30 condiciones por lote' },
                { status: 400 },
            );
        }

        const baseItemIds = Array.from(new Set(rawItems.map((it) => String(it?.base_item_id || '').trim()).filter(Boolean)));
        if (baseItemIds.length === 0) {
            return NextResponse.json({ ok: false, error: 'Sin base_item_id válidos' }, { status: 400 });
        }

        const { data: basePubs, error: baseErr } = await supabaseAdmin
            .from('publicaciones_externas')
            .select('id, external_item_id, user_product_id, listing_type_id, free_shipping')
            .eq('marketplace_id', marketplaceId)
            .eq('external_variation_id', '0')
            .in('external_item_id', baseItemIds);

        if (baseErr) {
            return NextResponse.json({ ok: false, error: baseErr.message }, { status: 500 });
        }

        const baseByExt = new Map<string, any>((basePubs || []).map((p: any) => [String(p.external_item_id), p]));
        const upIds = Array.from(new Set((basePubs || []).map((p: any) => p.user_product_id).filter(Boolean)));

        const existingCombosByUp = new Map<string, Set<string>>();
        if (upIds.length > 0) {
            const { data: sibRows } = await supabaseAdmin
                .from('publicaciones_externas')
                .select('user_product_id, listing_type_id, free_shipping')
                .eq('marketplace_id', marketplaceId)
                .eq('external_variation_id', '0')
                .in('status_externo', ['active', 'paused', 'under_review'])
                .in('user_product_id', upIds);

            for (const s of sibRows || []) {
                if (!s.user_product_id) continue;
                const key = `${s.listing_type_id}|${s.free_shipping ? '1' : '0'}`;
                if (!existingCombosByUp.has(s.user_product_id)) existingCombosByUp.set(s.user_product_id, new Set());
                existingCombosByUp.get(s.user_product_id)!.add(key);
            }
        }

        const jobsToInsert: any[] = [];
        const skippedDuplicates: Array<{ base_item_id: string; listing_type_id: string; free_shipping: boolean; reason: string }> = [];
        const seenRequestCombos = new Set<string>();

        rawItems.forEach((it, idx) => {
            const baseItemId = String(it?.base_item_id || '').trim();
            const lt = it?.listing_type_id === 'gold_pro' ? 'gold_pro' : (it?.listing_type_id === 'gold_special' ? 'gold_special' : null);
            if (!baseItemId || !lt) return;
            const fs = Boolean(it?.free_shipping);
            const comboKey = `${lt}|${fs ? '1' : '0'}`;
            const reqKey = `${baseItemId}|${comboKey}`;
            if (seenRequestCombos.has(reqKey)) return;
            seenRequestCombos.add(reqKey);

            const base = baseByExt.get(baseItemId);
            if (!base) {
                skippedDuplicates.push({ base_item_id: baseItemId, listing_type_id: lt, free_shipping: fs, reason: 'Publicación base no encontrada' });
                return;
            }
            const baseCombo = `${base.listing_type_id}|${base.free_shipping ? '1' : '0'}`;
            const upSet = base.user_product_id ? existingCombosByUp.get(base.user_product_id) : null;
            if (comboKey === baseCombo || upSet?.has(comboKey)) {
                skippedDuplicates.push({ base_item_id: baseItemId, listing_type_id: lt, free_shipping: fs, reason: 'Combinación ya existente en el mismo UP' });
                return;
            }

            jobsToInsert.push({
                type: 'create_linked_condition',
                status: 'pending',
                priority: 2,
                scheduled_at: new Date(Date.now() + idx * 2000).toISOString(),
                payload: {
                    marketplace_id: marketplaceId,
                    base_item_id: baseItemId,
                    listing_type_id: lt,
                    free_shipping: fs,
                    ...(it.price_override != null && Number(it.price_override) > 0 ? { price_override: Number(it.price_override) } : {}),
                    ...(it.articulo_id ? { articulo_id: String(it.articulo_id) } : {}),
                    ...(it.cantidad_requerida ? { cantidad_requerida: Math.max(1, Number(it.cantidad_requerida)) } : {}),
                    ...(it.create_paused ? { create_paused: true } : {}),
                },
            });
        });

        if (jobsToInsert.length === 0) {
            return NextResponse.json({
                ok: true,
                enqueued: 0,
                skipped_duplicates: skippedDuplicates,
                job_ids: [],
            });
        }

        const { data: inserted, error: insErr } = await supabaseAdmin
            .from('jobs')
            .insert(jobsToInsert)
            .select('id');

        if (insErr) {
            return NextResponse.json({ ok: false, error: insErr.message }, { status: 500 });
        }

        await dispatchWorker().catch(() => {});

        return NextResponse.json({
            ok: true,
            enqueued: (inserted || []).length,
            skipped_duplicates: skippedDuplicates,
            job_ids: (inserted || []).map((j: any) => j.id),
        });
    } catch (err: any) {
        return NextResponse.json({ ok: false, error: err?.message || 'Error encolando lote de condiciones' }, { status: 500 });
    }
}
