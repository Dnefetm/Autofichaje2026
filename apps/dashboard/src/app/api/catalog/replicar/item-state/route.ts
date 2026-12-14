import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';
import { MeliAdapter } from '@gestor/adapters/meli';
import {
    normalizeGtins,
    extractGtinCaps,
    checkConditionalGtinRequirement,
    mergeConditionalGtinCaps,
} from '@/lib/publish-duplicates';
import { getField, FieldContext, FieldChange } from '@/lib/vitrina-fields';
import { applyVitrinaChanges } from '@/lib/vitrina-sync';
import { registrarAuditoria } from '@/lib/auditoria';
import { toOriginalMeliUrl } from '@/lib/image-utils';

export const dynamic = 'force-dynamic';

function attrValueName(attrs: any[] | null | undefined, id: string): string {
    if (!Array.isArray(attrs)) return '';
    return String(attrs.find((a: any) => a?.id === id)?.value_name ?? '').trim();
}

const SKIP_ATTR_SCAN = new Set([
    'GTIN', 'EAN', 'UPC', 'BRAND', 'MODEL', 'SELLER_SKU', 'EMPTY_GTIN_REASON', 'IS_KIT',
    'ITEM_CONDITION', 'EXCLUSIVE_CHANNEL', 'SELLER_CUSTOM_FIELD', 'SIZE_GRID_ID',
    'SELLER_PACKAGE_HEIGHT', 'SELLER_PACKAGE_WIDTH', 'SELLER_PACKAGE_LENGTH', 'SELLER_PACKAGE_WEIGHT',
    'PACKAGE_DATA_SOURCE', 'PACKAGE_HEIGHT', 'PACKAGE_LENGTH', 'PACKAGE_WEIGHT', 'PACKAGE_WIDTH',
    'AGID', 'APGID', 'PRODUCT_DATA_SOURCE', 'CATALOG_TITLE',
]);

/**
 * GET /api/catalog/replicar/item-state?source_publicacion_id=...&target_marketplace_id=...
 * Devuelve el diagnóstico completo de revisión (MeLi live fail-soft + BD + atributos públicos
 * de la categoría + overrides guardados + permisos reales de edición en origen).
 */
export async function GET(req: NextRequest) {
    try {
        const sp = req.nextUrl.searchParams;
        const sourcePubId = sp.get('source_publicacion_id')?.trim() || '';
        const targetId = sp.get('target_marketplace_id')?.trim() || '';

        if (!sourcePubId || !targetId) {
            return NextResponse.json(
                { ok: false, error: 'Se requieren source_publicacion_id y target_marketplace_id' },
                { status: 400 },
            );
        }

        const [{ data: pub, error: pubErr }, { data: maps }, { data: stateRow }, { data: lastAttemptRows }] = await Promise.all([
            supabaseAdmin
                .from('publicaciones_externas')
                .select(`
                    id, marketplace_id, external_item_id, user_product_id, titulo, url_imagen,
                    permalink, precio_venta, stock_publicado, sold_quantity, status_externo,
                    listing_type_id, category_id, domain_id, logistic_type, tipo_publicacion,
                    id_producto_catalogo, seller_sku, seller_custom_field, brand, model, gtin, ean,
                    es_bundle, esta_mapeado
                `)
                .eq('id', sourcePubId)
                .single(),
            supabaseAdmin
                .from('mapeo_publicacion_articulo')
                .select('articulo_id, cantidad_requerida, articulos(*)')
                .eq('publicacion_id', sourcePubId)
                .order('created_at', { ascending: true }),
            supabaseAdmin
                .from('replication_item_state')
                .select('excluded, exclude_reason, overrides_json, updated_at')
                .eq('target_marketplace_id', targetId)
                .eq('source_publicacion_id', sourcePubId)
                .maybeSingle(),
            supabaseAdmin
                .from('replication_batch_items')
                .select('id, batch_id, status, error_code, error_message, created_at')
                .eq('target_marketplace_id', targetId)
                .eq('source_publicacion_id', sourcePubId)
                .order('created_at', { ascending: false })
                .limit(1),
        ]);

        if (pubErr || !pub) {
            return NextResponse.json({ ok: false, error: 'Publicación origen no encontrada' }, { status: 404 });
        }

        const primaryMap = Array.isArray(maps) && maps.length > 0 ? maps[0] : null;
        const art = primaryMap?.articulos
            ? (Array.isArray(primaryMap.articulos) ? primaryMap.articulos[0] : primaryMap.articulos)
            : null;
        const lastAttempt = Array.isArray(lastAttemptRows) && lastAttemptRows.length > 0 ? lastAttemptRows[0] : null;

        // Lectura en vivo MeLi fail-soft (si falta llave de desencriptación local, cae a BD)
        let liveItem: any = null;
        let liveDescription = '';
        let meliLiveLoaded = false;
        let meliWarning: string | null = null;
        try {
            const meli = new MeliAdapter();
            liveItem = await (meli as any).getItem(pub.marketplace_id, pub.external_item_id);
            meliLiveLoaded = true;
            try {
                liveDescription = await (meli as any).getDescription(pub.marketplace_id, pub.external_item_id);
            } catch { /* descripción opcional */ }
        } catch (err: any) {
            meliWarning = err?.message || 'No se pudo consultar MeLi en vivo; mostrando datos cacheados en BD';
        }

        const categoryId = String(liveItem?.category_id || pub.category_id || '').trim();
        let categoryAttributes: any[] = [];
        if (categoryId) {
            try {
                const catRes = await fetch(
                    `https://api.mercadolibre.com/categories/${encodeURIComponent(categoryId)}/attributes`,
                    { signal: AbortSignal.timeout(5000) },
                );
                if (catRes.ok) {
                    const arr = await catRes.json();
                    if (Array.isArray(arr)) categoryAttributes = arr;
                }
            } catch { /* no bloqueante */ }
        }

        const isCatalog = liveItem
            ? (liveItem.catalog_listing === true || liveItem.listing_type_id === 'gold_product_page')
            : (pub.tipo_publicacion === 'catalogo' || pub.listing_type_id === 'gold_product_page');
        const soldQuantity = liveItem ? Number(liveItem.sold_quantity ?? 0) : Number(pub.sold_quantity ?? 0);
        const logisticType = liveItem?.shipping?.logistic_type || pub.logistic_type || null;
        const isUP = liveItem ? (liveItem.family_name != null) : (pub.tipo_publicacion === 'up' || Boolean(pub.user_product_id));

        // Contexto para evaluar permisos reales canEdit de cada campo en MeLi origen
        const pseudoItem = liveItem || {
            title: pub.titulo,
            family_name: isUP ? pub.titulo : null,
            price: pub.precio_venta,
            available_quantity: pub.stock_publicado,
            status: pub.status_externo,
            listing_type_id: pub.listing_type_id,
            shipping: { logistic_type: logisticType },
            seller_custom_field: pub.seller_custom_field,
            attributes: [
                ...(pub.brand ? [{ id: 'BRAND', value_name: pub.brand }] : []),
                ...(pub.model ? [{ id: 'MODEL', value_name: pub.model }] : []),
                ...(pub.gtin ? [{ id: 'GTIN', value_name: pub.gtin }] : []),
                ...(pub.seller_sku ? [{ id: 'SELLER_SKU', value_name: pub.seller_sku }] : []),
            ],
            pictures: pub.url_imagen ? [{ url: pub.url_imagen, secure_url: pub.url_imagen }] : [],
        };

        const fieldCtx: FieldContext = {
            item: pseudoItem,
            description: liveDescription,
            categoryAttributes,
            isCatalog,
            soldQuantity,
            isUP,
        };

        const editablePerms: Record<string, { ok: boolean; reason?: string }> = {};
        for (const fid of ['title', 'gtin', 'brand', 'model', 'sku', 'pictures', 'description']) {
            const f = getField(fid);
            editablePerms[fid] = f ? f.canEdit(fieldCtx) : { ok: false, reason: 'No soportado' };
        }

        // Análisis GTIN sin modificar nada automáticamente
        const pubGtinRaw = String(attrValueName(liveItem?.attributes, 'GTIN') || pub.gtin || pub.ean || '').trim();
        const artGtinRaw = String(art?.codigo_universal || '').trim();
        const pubGtinParsed = normalizeGtins(pubGtinRaw);
        const artGtinParsed = normalizeGtins(artGtinRaw);
        const suggestedGtinCandidates = Array.from(new Set([...pubGtinParsed.list, ...artGtinParsed.list]));

        const baseCaps = extractGtinCaps(categoryAttributes);
        const effectiveBrand = attrValueName(liveItem?.attributes, 'BRAND') || pub.brand || art?.marca || null;
        const gtinCaps = baseCaps.has_empty_reason && categoryId
            ? mergeConditionalGtinCaps(
                baseCaps,
                effectiveBrand,
                await checkConditionalGtinRequirement({
                    category_id: categoryId,
                    brand: effectiveBrand,
                    listing_type_id: liveItem?.listing_type_id || pub.listing_type_id || 'gold_special',
                }),
            )
            : baseCaps;

        // Detectar atributos inválidos contra la taxonomía vigente de MeLi (por valores live y/o por error reportado)
        const catAttrMap = new Map<string, any>(categoryAttributes.map((a: any) => [a.id, a]));
        const invalidAttributes: Array<{
            id: string;
            name: string;
            current_value_id: string | null;
            current_value_name: string | null;
            allowed_values: Array<{ id: string; name: string }>;
        }> = [];
        const seenInvalidIds = new Set<string>();

        if (Array.isArray(liveItem?.attributes)) {
            const norm = (s: string) => s.trim().toLowerCase();
            for (const a of liveItem.attributes) {
                if (!a?.id || SKIP_ATTR_SCAN.has(a.id)) continue;
                const def = catAttrMap.get(a.id);
                if (!def || def.value_type !== 'list' || !Array.isArray(def.values) || def.values.length === 0) continue;
                const vId = a.value_id != null ? String(a.value_id) : null;
                const vName = a.value_name != null ? String(a.value_name) : null;
                const matchesId = vId ? def.values.some((v: any) => String(v.id) === vId) : false;
                const matchesName = vName ? def.values.some((v: any) => norm(String(v.name || '')) === norm(vName)) : false;
                if (!matchesId && !matchesName) {
                    seenInvalidIds.add(a.id);
                    invalidAttributes.push({
                        id: a.id,
                        name: def.name || a.id,
                        current_value_id: vId,
                        current_value_name: vName,
                        allowed_values: def.values.map((v: any) => ({ id: String(v.id), name: String(v.name) })),
                    });
                }
            }
        }

        // También inspeccionar si el último error menciona explícitamente Attribute [ATTR_ID]
        if (lastAttempt?.error_message) {
            const matches = String(lastAttempt.error_message).matchAll(/Attribute\s*\[([A-Z0-9_]+)\]/gi);
            for (const m of matches) {
                const attrId = String(m[1] || '').toUpperCase();
                if (!attrId || seenInvalidIds.has(attrId)) continue;
                const def = catAttrMap.get(attrId);
                if (def) {
                    const liveA = Array.isArray(liveItem?.attributes)
                        ? liveItem.attributes.find((x: any) => x?.id === attrId)
                        : null;
                    seenInvalidIds.add(attrId);
                    invalidAttributes.push({
                        id: attrId,
                        name: def.name || attrId,
                        current_value_id: liveA?.value_id != null ? String(liveA.value_id) : null,
                        current_value_name: liveA?.value_name != null ? String(liveA.value_name) : null,
                        allowed_values: Array.isArray(def.values)
                            ? def.values.map((v: any) => ({ id: String(v.id), name: String(v.name) }))
                            : [],
                    });
                }
            }
        }

        const sourcePictures = Array.isArray(liveItem?.pictures) && liveItem.pictures.length > 0
            ? liveItem.pictures
                .map((p: any) => ({
                    id: p.id || null,
                    url: toOriginalMeliUrl(p.secure_url || p.url),
                    size: p.size || null,
                    max_size: p.max_size || null,
                }))
                .filter((p: any) => Boolean(p.url))
            : (pub.url_imagen
                ? [{ id: null, url: toOriginalMeliUrl(pub.url_imagen), size: null, max_size: null }]
                : []);

        const artImages: string[] = Array.isArray(art?.imagenes)
            ? art.imagenes
                .map((x: any) => (typeof x === 'string' ? x : x?.url || ''))
                .filter((u: string) => u.startsWith('http'))
            : [];

        const realSourceSku = String(
            attrValueName(liveItem?.attributes, 'SELLER_SKU')
            || pub.seller_custom_field
            || pub.seller_sku
            || '',
        ).trim() || null;

        return NextResponse.json({
            ok: true,
            meli_live_loaded: meliLiveLoaded,
            meli_warning: meliWarning,
            source_pub: {
                publicacion_id: pub.id,
                marketplace_id: pub.marketplace_id,
                external_item_id: pub.external_item_id,
                titulo: liveItem?.family_name || liveItem?.title || pub.titulo,
                category_id: categoryId || null,
                listing_type_id: liveItem?.listing_type_id || pub.listing_type_id || 'gold_special',
                logistic_type: logisticType,
                sold_quantity: soldQuantity,
                is_catalog: isCatalog,
                is_up: isUP,
                seller_sku: realSourceSku,
                brand: attrValueName(liveItem?.attributes, 'BRAND') || pub.brand || null,
                model: attrValueName(liveItem?.attributes, 'MODEL') || pub.model || null,
                gtin_raw: pubGtinRaw || null,
                pictures: sourcePictures,
            },
            articulo: art ? {
                articulo_id: art.articulo_id,
                nombre: art.nombre,
                marca: art.marca,
                modelo: art.modelo,
                codigo_universal: art.codigo_universal,
                codigo_sat: art.codigo_sat,
                imagenes: artImages,
                cantidad_requerida: primaryMap?.cantidad_requerida ?? 1,
            } : null,
            gtin_analysis: {
                pub_raw: pubGtinRaw,
                art_raw: artGtinRaw,
                pub_parsed: pubGtinParsed,
                art_parsed: artGtinParsed,
                suggested_candidates: suggestedGtinCandidates,
                caps: gtinCaps,
            },
            invalid_attributes: invalidAttributes,
            editable_perms: editablePerms,
            last_attempt: lastAttempt,
            state: {
                excluded: Boolean(stateRow?.excluded),
                exclude_reason: stateRow?.exclude_reason ?? null,
                overrides_json: stateRow?.overrides_json ?? {},
                updated_at: stateRow?.updated_at ?? null,
            },
        });
    } catch (err: any) {
        return NextResponse.json({ ok: false, error: err?.message || 'Error cargando revisión de ítem' }, { status: 500 });
    }
}

/**
 * POST /api/catalog/replicar/item-state
 * Acciones explícitas del operador:
 *  - set_excluded: posponer / restaurar publicaciones para un destino (masivo o individual)
 *  - save_overrides: guardar overrides aprobados SOLO para replicación
 *  - apply_catalog_articulo: actualizar campos maestros en articulos (origin='web') bajo aprobación explícita
 *  - apply_source_meli: actualizar campos editables en la publicación origen vía applyVitrinaChanges
 */
export async function POST(req: NextRequest) {
    try {
        const body = await req.json().catch(() => null);
        const action = String(body?.action || '').trim();

        if (action === 'set_excluded') {
            const targetId = String(body?.target_marketplace_id || '').trim();
            const pubIds: string[] = Array.isArray(body?.publicacion_ids)
                ? Array.from(new Set(body.publicacion_ids.map((s: any) => String(s || '').trim()).filter(Boolean)))
                : [];
            const excluded = Boolean(body?.excluded);
            const reason = body?.reason != null ? String(body.reason).trim().slice(0, 400) : null;

            if (!targetId || pubIds.length === 0) {
                return NextResponse.json({ ok: false, error: 'Se requieren target_marketplace_id y publicacion_ids[]' }, { status: 400 });
            }

            const { data: existingRows } = await supabaseAdmin
                .from('replication_item_state')
                .select('source_publicacion_id, overrides_json')
                .eq('target_marketplace_id', targetId)
                .in('source_publicacion_id', pubIds);

            const ovMap = new Map<string, any>(
                (existingRows || []).map((r: any) => [r.source_publicacion_id, r.overrides_json || {}]),
            );

            const nowIso = new Date().toISOString();
            const rowsToUpsert = pubIds.map((pid) => ({
                target_marketplace_id: targetId,
                source_publicacion_id: pid,
                excluded,
                exclude_reason: excluded ? (reason || 'Pospuesta por el operador') : null,
                overrides_json: ovMap.get(pid) || {},
                updated_at: nowIso,
            }));

            const { error: upErr } = await supabaseAdmin
                .from('replication_item_state')
                .upsert(rowsToUpsert, { onConflict: 'target_marketplace_id,source_publicacion_id' });

            if (upErr) {
                return NextResponse.json({ ok: false, error: upErr.message }, { status: 500 });
            }
            return NextResponse.json({ ok: true, count: pubIds.length, excluded });
        }

        if (action === 'save_overrides') {
            const targetId = String(body?.target_marketplace_id || '').trim();
            const sourcePubId = String(body?.source_publicacion_id || '').trim();
            const rawOverrides = body?.overrides_json;
            const restore = body?.restore === true;

            if (!targetId || !sourcePubId || !rawOverrides || typeof rawOverrides !== 'object' || Array.isArray(rawOverrides)) {
                return NextResponse.json(
                    { ok: false, error: 'Se requieren target_marketplace_id, source_publicacion_id y overrides_json objeto' },
                    { status: 400 },
                );
            }

            // Validar GTIN si el operador especificó un override manual
            if (rawOverrides.gtin != null && String(rawOverrides.gtin).trim() !== '') {
                const parsed = normalizeGtins(String(rawOverrides.gtin));
                if (parsed.invalid.length > 0 || parsed.list.length === 0) {
                    return NextResponse.json(
                        { ok: false, error: `GTIN inválido en overrides: "${rawOverrides.gtin}". Debe tener 8–14 dígitos numéricos.` },
                        { status: 400 },
                    );
                }
                rawOverrides.gtin = parsed.joined;
            }

            const { data: existing } = await supabaseAdmin
                .from('replication_item_state')
                .select('excluded, exclude_reason')
                .eq('target_marketplace_id', targetId)
                .eq('source_publicacion_id', sourcePubId)
                .maybeSingle();

            const nextExcluded = restore ? false : Boolean(existing?.excluded);
            const nextReason = restore ? null : (existing?.exclude_reason ?? null);

            const { data: saved, error: saveErr } = await supabaseAdmin
                .from('replication_item_state')
                .upsert({
                    target_marketplace_id: targetId,
                    source_publicacion_id: sourcePubId,
                    excluded: nextExcluded,
                    exclude_reason: nextReason,
                    overrides_json: rawOverrides,
                    updated_at: new Date().toISOString(),
                }, { onConflict: 'target_marketplace_id,source_publicacion_id' })
                .select('*')
                .single();

            if (saveErr) {
                return NextResponse.json({ ok: false, error: saveErr.message }, { status: 500 });
            }
            return NextResponse.json({ ok: true, state: saved });
        }

        if (action === 'apply_catalog_articulo') {
            const sourcePubId = String(body?.source_publicacion_id || '').trim();
            const articuloId = String(body?.articulo_id || '').trim();
            const campos = body?.campos;

            if (!articuloId || !campos || typeof campos !== 'object') {
                return NextResponse.json({ ok: false, error: 'Se requieren articulo_id y campos' }, { status: 400 });
            }

            const updateFields: Record<string, any> = {};
            if (campos.codigo_universal !== undefined) {
                const parsed = normalizeGtins(String(campos.codigo_universal || ''));
                if (parsed.invalid.length > 0 || parsed.list.length === 0) {
                    return NextResponse.json(
                        { ok: false, error: `Código universal inválido: "${campos.codigo_universal}". Solo se permiten códigos numéricos de 8–14 dígitos.` },
                        { status: 400 },
                    );
                }
                updateFields.codigo_universal = parsed.joined;
            }
            if (Array.isArray(campos.imagenes)) {
                const imgs = campos.imagenes.map((u: any) => String(u || '').trim()).filter((u: string) => u.startsWith('http'));
                if (imgs.length > 0) {
                    updateFields.imagenes = imgs;
                }
            }
            if (campos.descripcion !== undefined && String(campos.descripcion).trim()) {
                updateFields.descripcion = String(campos.descripcion).trim();
            }

            if (Object.keys(updateFields).length === 0) {
                return NextResponse.json({ ok: false, error: 'No hay campos válidos para actualizar en articulos' }, { status: 400 });
            }

            updateFields.origin = 'web';

            const { data: updated, error: updErr } = await supabaseAdmin
                .from('articulos')
                .update(updateFields)
                .eq('articulo_id', articuloId)
                .select('articulo_id, codigo_universal, origin')
                .single();

            if (updErr || !updated) {
                return NextResponse.json({ ok: false, error: updErr?.message || 'Error actualizando artículo' }, { status: 500 });
            }

            if (sourcePubId) {
                await registrarAuditoria(sourcePubId, 'publicacion', 'correccion_catalogo_desde_replicar', {
                    articulo_id: articuloId,
                    campos: Object.keys(updateFields),
                });
            }

            return NextResponse.json({ ok: true, articulo: updated });
        }

        if (action === 'apply_source_meli') {
            const sourcePubId = String(body?.source_publicacion_id || '').trim();
            const changes: FieldChange[] = Array.isArray(body?.changes) ? body.changes : [];

            if (!sourcePubId || changes.length === 0) {
                return NextResponse.json({ ok: false, error: 'Se requieren source_publicacion_id y changes[]' }, { status: 400 });
            }

            const result = await applyVitrinaChanges(sourcePubId, changes);
            const huboCambios = Array.isArray(result.applied) && result.applied.some((a: any) => a.ok);
            if (huboCambios) {
                await registrarAuditoria(sourcePubId, 'publicacion', 'edicion_origen_desde_replicar', {
                    campos: changes.map((c) => c.field),
                });
            }

            return NextResponse.json({ ok: true, applied: result.applied });
        }

        return NextResponse.json({ ok: false, error: `Acción no soportada: ${action}` }, { status: 400 });
    } catch (err: any) {
        return NextResponse.json({ ok: false, error: err?.message || 'Error procesando item-state' }, { status: 500 });
    }
}

/**
 * PATCH /api/catalog/replicar/item-state
 * Persiste decisiones explícitas del operario sobre catálogo (Aprobar / Corregir / Descartar)
 * dentro de overrides_json sin alterar otros overrides previos ni la cuenta origen.
 */
export async function PATCH(req: NextRequest) {
    try {
        const body = await req.json().catch(() => null);
        const action = String(body?.action || '').trim();
        const targetId = String(body?.target_marketplace_id || '').trim();

        if (!targetId) {
            return NextResponse.json({ ok: false, error: 'Se requiere target_marketplace_id' }, { status: 400 });
        }

        if (action === 'save_catalog_decision') {
            const sourcePubId = String(body?.source_publicacion_id || '').trim();
            const rawDecision = body?.catalog_decision;
            const decision = rawDecision === 'approve' || rawDecision === 'discard' ? rawDecision : null;
            const approvedId = body?.approved_catalog_product_id
                ? String(body.approved_catalog_product_id).trim().toUpperCase()
                : null;
            const approvedName = body?.approved_catalog_name
                ? String(body.approved_catalog_name).trim().slice(0, 200)
                : null;

            if (!sourcePubId) {
                return NextResponse.json({ ok: false, error: 'Se requiere source_publicacion_id' }, { status: 400 });
            }
            if (decision === 'approve' && (!approvedId || !/^MLM\d+$/i.test(approvedId))) {
                return NextResponse.json(
                    { ok: false, error: 'Para aprobar catálogo se requiere un catalog_product_id válido (ej. MLM123456)' },
                    { status: 400 },
                );
            }

            const { data: existing } = await supabaseAdmin
                .from('replication_item_state')
                .select('excluded, exclude_reason, overrides_json')
                .eq('target_marketplace_id', targetId)
                .eq('source_publicacion_id', sourcePubId)
                .maybeSingle();

            const nextOv: Record<string, any> =
                existing?.overrides_json && typeof existing.overrides_json === 'object' && !Array.isArray(existing.overrides_json)
                    ? { ...existing.overrides_json }
                    : {};

            if (decision === 'approve') {
                nextOv.catalog_decision = 'approve';
                nextOv.approved_catalog_product_id = approvedId;
                if (approvedName) nextOv.approved_catalog_name = approvedName;
                delete nextOv.skip_catalog;
            } else if (decision === 'discard') {
                nextOv.catalog_decision = 'discard';
                nextOv.skip_catalog = true;
                delete nextOv.approved_catalog_product_id;
                delete nextOv.approved_catalog_name;
            } else {
                delete nextOv.catalog_decision;
                delete nextOv.skip_catalog;
                delete nextOv.approved_catalog_product_id;
                delete nextOv.approved_catalog_name;
            }

            const { data: saved, error: saveErr } = await supabaseAdmin
                .from('replication_item_state')
                .upsert({
                    target_marketplace_id: targetId,
                    source_publicacion_id: sourcePubId,
                    excluded: Boolean(existing?.excluded),
                    exclude_reason: existing?.exclude_reason ?? null,
                    overrides_json: nextOv,
                    updated_at: new Date().toISOString(),
                }, { onConflict: 'target_marketplace_id,source_publicacion_id' })
                .select('*')
                .single();

            if (saveErr) {
                return NextResponse.json({ ok: false, error: saveErr.message }, { status: 500 });
            }
            return NextResponse.json({ ok: true, state: saved });
        }

        if (action === 'bulk_approve_catalog') {
            const rawItems: Array<{ source_publicacion_id: string; catalog_product_id: string; catalog_name?: string }> =
                Array.isArray(body?.items) ? body.items : [];
            const validItems = rawItems
                .filter((it) => it?.source_publicacion_id && it?.catalog_product_id && /^MLM\d+$/i.test(String(it.catalog_product_id).trim()))
                .slice(0, 50);

            if (validItems.length === 0) {
                return NextResponse.json({ ok: false, error: 'No hay ítems válidos para aprobar en bloque' }, { status: 400 });
            }

            const pubIds = validItems.map((it) => String(it.source_publicacion_id).trim());
            const { data: existingRows } = await supabaseAdmin
                .from('replication_item_state')
                .select('source_publicacion_id, excluded, exclude_reason, overrides_json')
                .eq('target_marketplace_id', targetId)
                .in('source_publicacion_id', pubIds);

            const exMap = new Map<string, any>((existingRows || []).map((r: any) => [r.source_publicacion_id, r]));
            const nowIso = new Date().toISOString();

            const upsertRows = validItems.map((it) => {
                const pid = String(it.source_publicacion_id).trim();
                const ex = exMap.get(pid);
                const nextOv: Record<string, any> =
                    ex?.overrides_json && typeof ex.overrides_json === 'object' && !Array.isArray(ex.overrides_json)
                        ? { ...ex.overrides_json }
                        : {};
                nextOv.catalog_decision = 'approve';
                nextOv.approved_catalog_product_id = String(it.catalog_product_id).trim().toUpperCase();
                if (it.catalog_name) nextOv.approved_catalog_name = String(it.catalog_name).trim().slice(0, 200);
                delete nextOv.skip_catalog;
                return {
                    target_marketplace_id: targetId,
                    source_publicacion_id: pid,
                    excluded: Boolean(ex?.excluded),
                    exclude_reason: ex?.exclude_reason ?? null,
                    overrides_json: nextOv,
                    updated_at: nowIso,
                };
            });

            const { error: upErr } = await supabaseAdmin
                .from('replication_item_state')
                .upsert(upsertRows, { onConflict: 'target_marketplace_id,source_publicacion_id' });

            if (upErr) {
                return NextResponse.json({ ok: false, error: upErr.message }, { status: 500 });
            }
            return NextResponse.json({ ok: true, count: upsertRows.length });
        }

        if (action === 'save_linked_conditions') {
            const sourcePubId = String(body?.source_publicacion_id || '').trim();
            if (!sourcePubId) {
                return NextResponse.json({ ok: false, error: 'Se requiere source_publicacion_id' }, { status: 400 });
            }

            const rawConds: any[] = Array.isArray(body?.linked_conditions) ? body.linked_conditions : [];
            const seenCombos = new Set<string>();
            const cleanConds: Array<{
                listing_type_id: 'gold_special' | 'gold_pro';
                free_shipping: boolean;
                price_override: number | null;
                source_ref_item_id: string | null;
            }> = [];

            for (const c of rawConds) {
                const lt = c?.listing_type_id === 'gold_pro' ? 'gold_pro' : (c?.listing_type_id === 'gold_special' ? 'gold_special' : null);
                if (!lt) continue;
                const fs = Boolean(c?.free_shipping);
                const comboKey = `${lt}|${fs ? '1' : '0'}`;
                if (seenCombos.has(comboKey)) continue;
                seenCombos.add(comboKey);

                const rawPrice = c?.price_override != null && c.price_override !== '' ? Number(c.price_override) : null;
                const priceOverride = rawPrice != null && Number.isFinite(rawPrice) && rawPrice > 0 ? Math.round(rawPrice * 100) / 100 : null;
                const refItemId = c?.source_ref_item_id ? String(c.source_ref_item_id).trim() : null;

                cleanConds.push({
                    listing_type_id: lt,
                    free_shipping: fs,
                    price_override: priceOverride,
                    source_ref_item_id: refItemId || null,
                });
                if (cleanConds.length >= 4) break;
            }

            const { data: existing } = await supabaseAdmin
                .from('replication_item_state')
                .select('excluded, exclude_reason, overrides_json')
                .eq('target_marketplace_id', targetId)
                .eq('source_publicacion_id', sourcePubId)
                .maybeSingle();

            const nextOv: Record<string, any> =
                existing?.overrides_json && typeof existing.overrides_json === 'object' && !Array.isArray(existing.overrides_json)
                    ? { ...existing.overrides_json }
                    : {};

            if (cleanConds.length > 0) {
                nextOv.linked_conditions = cleanConds;
            } else {
                delete nextOv.linked_conditions;
            }

            const { data: saved, error: saveErr } = await supabaseAdmin
                .from('replication_item_state')
                .upsert({
                    target_marketplace_id: targetId,
                    source_publicacion_id: sourcePubId,
                    excluded: Boolean(existing?.excluded),
                    exclude_reason: existing?.exclude_reason ?? null,
                    overrides_json: nextOv,
                    updated_at: new Date().toISOString(),
                }, { onConflict: 'target_marketplace_id,source_publicacion_id' })
                .select('*')
                .single();

            if (saveErr) {
                return NextResponse.json({ ok: false, error: saveErr.message }, { status: 500 });
            }
            return NextResponse.json({ ok: true, state: saved, linked_conditions: cleanConds });
        }

        return NextResponse.json({ ok: false, error: `Acción PATCH no soportada: ${action}` }, { status: 400 });
    } catch (err: any) {
        return NextResponse.json({ ok: false, error: err?.message || 'Error guardando decisión de catálogo' }, { status: 500 });
    }
}
