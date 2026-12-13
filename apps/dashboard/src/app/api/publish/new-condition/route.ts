/**
 * GET & POST /api/publish/new-condition
 *
 * "Nueva condición de venta" sobre la API OFICIAL de MeLi:
 *   - GET ?publicacion_id=... : lista condiciones enlazadas bajo el mismo user_product_id (MLMU...)
 *     en la cuenta y sugiere referencias de precio de otras cuentas (ej. Histofarma).
 *   - POST : crea una nueva condición (Clásica sin envío / Clásica Envío Gratis / Premium)
 *     enlazada al mismo user_product_id + family_id (en cuentas UP), copiando atributos limpios,
 *     SELLER_SKU exacto y TODOS los componentes de mapeo_publicacion_articulo (kits incluidos).
 */

import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';
import { MeliAdapter } from '@gestor/adapters/meli';
import { registrarAuditoria } from '@/lib/auditoria';

export const dynamic = 'force-dynamic';

// Atributos que NO deben copiarse del ítem original (obsoletos / ocultos / auto-generados por MeLi).
const SKIP_ATTRS = new Set([
    'EXCLUSIVE_CHANNEL',
    'PACKAGE_DATA_SOURCE', 'PACKAGE_HEIGHT', 'PACKAGE_LENGTH', 'PACKAGE_WEIGHT', 'PACKAGE_WIDTH',
    'SELLER_PACKAGE_HEIGHT', 'SELLER_PACKAGE_WIDTH', 'SELLER_PACKAGE_LENGTH', 'SELLER_PACKAGE_WEIGHT',
    'PRODUCT_FEATURES', 'SHIPMENT_PACKING',
    'AGID', 'APGID', 'PRODUCT_DATA_SOURCE', 'CATALOG_TITLE', 'IS_KIT',
]);

// Sale terms que sí tienen sentido copiar a la nueva condición.
const COPY_SALE_TERMS = new Set(['WARRANTY_TYPE', 'WARRANTY_TIME', 'MANUFACTURING_TIME']);

function isTagTrue(def: any, tagName: string): boolean {
    if (!def?.tags) return false;
    if (Array.isArray(def.tags)) return def.tags.includes(tagName);
    return Boolean(def.tags[tagName]);
}

export async function GET(req: NextRequest) {
    try {
        const pubId = req.nextUrl.searchParams.get('publicacion_id')?.trim() || '';
        if (!pubId) {
            return NextResponse.json({ ok: false, error: 'Se requiere publicacion_id' }, { status: 400 });
        }

        const { data: pub, error: pubErr } = await supabaseAdmin
            .from('publicaciones_externas')
            .select(`
                id, marketplace_id, external_item_id, user_product_id, titulo,
                precio_venta, stock_publicado, status_externo, listing_type_id,
                free_shipping, tipo_publicacion, seller_sku, seller_custom_field, permalink,
                marketplace_configs(account_name)
            `)
            .eq('id', pubId)
            .single();

        if (pubErr || !pub) {
            return NextResponse.json({ ok: false, error: 'Publicación no encontrada' }, { status: 404 });
        }

        const { data: siblings } = pub.user_product_id
            ? await supabaseAdmin
                .from('publicaciones_externas')
                .select(`
                    id, external_item_id, user_product_id, titulo, precio_venta,
                    stock_publicado, status_externo, listing_type_id, free_shipping,
                    tipo_publicacion, permalink
                `)
                .eq('marketplace_id', pub.marketplace_id)
                .eq('user_product_id', pub.user_product_id)
                .eq('external_variation_id', '0')
                .neq('status_externo', 'closed')
                .order('precio_venta', { ascending: true })
            : { data: [pub] };

        // Buscar mapeos para sugerir referencias de condiciones equivalentes desde otras cuentas (ej. Histofarma)
        const { data: mapRows } = await supabaseAdmin
            .from('mapeo_publicacion_articulo')
            .select('articulo_id, cantidad_requerida')
            .eq('publicacion_id', pubId)
            .order('created_at', { ascending: true });

        const primaryMap = Array.isArray(mapRows) && mapRows.length > 0 ? mapRows[0] : null;
        let referenceConditions: any[] = [];
        if (primaryMap?.articulo_id) {
            const { data: refRows } = await supabaseAdmin
                .from('publicaciones_externas')
                .select(`
                    id, marketplace_id, external_item_id, listing_type_id, free_shipping,
                    precio_venta, status_externo, tipo_publicacion,
                    marketplace_configs(account_name),
                    mapeo_publicacion_articulo!inner(articulo_id, cantidad_requerida)
                `)
                .neq('marketplace_id', pub.marketplace_id)
                .eq('mapeo_publicacion_articulo.articulo_id', primaryMap.articulo_id)
                .eq('mapeo_publicacion_articulo.cantidad_requerida', primaryMap.cantidad_requerida || 1)
                .eq('external_variation_id', '0')
                .eq('status_externo', 'active')
                .in('tipo_publicacion', ['tradicional', 'up'])
                .limit(10);

            referenceConditions = (refRows || []).map((r: any) => ({
                external_item_id: r.external_item_id,
                account_name: r.marketplace_configs?.account_name || r.marketplace_id,
                listing_type_id: r.listing_type_id,
                free_shipping: Boolean(r.free_shipping),
                precio_venta: r.precio_venta != null ? Number(r.precio_venta) : null,
            }));
        }

        return NextResponse.json({
            ok: true,
            base: {
                id: pub.id,
                marketplace_id: pub.marketplace_id,
                account_name: (pub as any).marketplace_configs?.account_name || pub.marketplace_id,
                external_item_id: pub.external_item_id,
                user_product_id: pub.user_product_id,
                titulo: pub.titulo,
                precio_venta: pub.precio_venta != null ? Number(pub.precio_venta) : null,
                stock_publicado: pub.stock_publicado,
                status_externo: pub.status_externo,
                listing_type_id: pub.listing_type_id,
                free_shipping: Boolean(pub.free_shipping),
                tipo_publicacion: pub.tipo_publicacion,
                seller_sku: pub.seller_custom_field || pub.seller_sku || null,
            },
            siblings: (siblings || []).map((s: any) => ({
                id: s.id,
                external_item_id: s.external_item_id,
                titulo: s.titulo,
                precio_venta: s.precio_venta != null ? Number(s.precio_venta) : null,
                stock_publicado: s.stock_publicado,
                status_externo: s.status_externo,
                listing_type_id: s.listing_type_id,
                free_shipping: Boolean(s.free_shipping),
                tipo_publicacion: s.tipo_publicacion,
                permalink: s.permalink,
                is_current: s.id === pub.id,
            })),
            reference_conditions: referenceConditions,
        });
    } catch (err: any) {
        return NextResponse.json({ ok: false, error: err?.message || 'Error consultando condiciones enlazadas' }, { status: 500 });
    }
}

export async function POST(req: NextRequest) {
    const start = Date.now();
    const trace: Record<string, any> = {};

    try {
        const body = await req.json().catch(() => null);
        if (!body || !body.marketplace_id || !body.item_id || !body.listing_type_id) {
            return NextResponse.json(
                { ok: false, error: 'Se requieren marketplace_id, item_id y listing_type_id en el body' },
                { status: 400 },
            );
        }

        const {
            marketplace_id,
            item_id,
            listing_type_id,
            free_shipping = false,
            price_override = null as number | null,
            stock_override = null as number | null,
            articulo_id = null as string | null,
            cantidad_requerida = null as number | null,
            dry_run = false,
            validate_meli = false,
        } = body;

        const meli = new MeliAdapter();

        // -- 1. Leer el ítem existente (identidad a preservar) ------------------
        const existing = await (meli as any).getItem(marketplace_id, item_id);
        trace.paso_1_existente = {
            id: existing.id,
            title: existing.title ?? null,
            family_name: existing.family_name ?? null,
            family_id: existing.family_id ?? null,
            user_product_id: existing.user_product_id ?? null,
            listing_type_id: existing.listing_type_id ?? null,
            catalog_listing: existing.catalog_listing ?? false,
            catalog_product_id: existing.catalog_product_id ?? null,
            seller_custom_field: existing.seller_custom_field ?? null,
            price: existing.price ?? null,
            currency_id: existing.currency_id ?? null,
            available_quantity: existing.available_quantity ?? null,
            condition: existing.condition ?? null,
            shipping_mode: existing.shipping?.mode ?? null,
            free_shipping: existing.shipping?.free_shipping ?? false,
            pictures: existing.pictures?.length ?? 0,
            attributes: existing.attributes?.length ?? 0,
            status: existing.status ?? null,
        };

        // -- 2. Detectar modelo del seller (UP vs legacy) -----------------------
        const sellerInfo = await (meli as any).detectSellerModel(marketplace_id);
        const isLegacy = sellerInfo.model !== 'up';
        trace.paso_2_modelo = sellerInfo.model;

        // -- 3. ¿Es publicación de catálogo? ------------------------------------
        const isCatalog = existing.catalog_listing === true && !!existing.catalog_product_id;

        if (Array.isArray(existing.variations) && existing.variations.length > 0) {
            return NextResponse.json({
                ok: false,
                error: 'Esta publicación tiene variaciones (talla/color). La nueva condición por variantes aún no está soportada; usa una publicación sin variaciones.',
                variaciones: existing.variations.length,
                trace,
            }, { status: 422 });
        }

        // Bloquear duplicado exacto de (listing_type_id, free_shipping) dentro del mismo user_product_id en la cuenta
        if (existing.user_product_id) {
            const { data: dupSiblings } = await supabaseAdmin
                .from('publicaciones_externas')
                .select('external_item_id, listing_type_id, free_shipping, status_externo')
                .eq('marketplace_id', marketplace_id)
                .eq('user_product_id', existing.user_product_id)
                .eq('external_variation_id', '0')
                .in('status_externo', ['active', 'paused', 'under_review']);

            const clash = (dupSiblings || []).find(
                (s: any) => s.listing_type_id === listing_type_id && Boolean(s.free_shipping) === !!free_shipping,
            );
            if (clash) {
                return NextResponse.json({
                    ok: false,
                    error: `Ya existe una condición equivalente en esta cuenta (${clash.external_item_id}: ${clash.listing_type_id}, envío gratis=${Boolean(clash.free_shipping)}, estado=${clash.status_externo}).`,
                    publicacion_existente: clash.external_item_id,
                    trace,
                }, { status: 409 });
            }
        }

        // -- 4. Construir el body del 2º ítem -----------------------------------
        const price = price_override != null && Number(price_override) > 0
            ? Number(price_override)
            : Number(existing.price ?? 0);
        const stock = stock_override != null && Number(stock_override) >= 0
            ? Number(stock_override)
            : Math.max(existing.available_quantity ?? 1, 1);

        // Atributos ocultos / solo-lectura de la categoría (fail-soft)
        const hiddenCatAttrIds = new Set<string>();
        if (existing.category_id) {
            try {
                const catRes = await fetch(
                    `https://api.mercadolibre.com/categories/${encodeURIComponent(existing.category_id)}/attributes`,
                    { signal: AbortSignal.timeout(4000) },
                );
                if (catRes.ok) {
                    const catAttrs = await catRes.json();
                    if (Array.isArray(catAttrs)) {
                        for (const def of catAttrs) {
                            if (def?.id && (isTagTrue(def, 'hidden') || isTagTrue(def, 'read_only'))) {
                                hiddenCatAttrIds.add(String(def.id));
                            }
                        }
                    }
                }
            } catch { /* no bloqueante */ }
        }

        const existingAttrs: any[] = Array.isArray(existing.attributes) ? existing.attributes : [];
        const hasValidGtinAttr = existingAttrs.some(
            (a: any) => (a?.id === 'GTIN' || a?.id === 'EAN' || a?.id === 'UPC') && /^\d{8,14}$/.test(String(a?.value_name || '').trim()),
        );
        const existingSkuAttr = existingAttrs.find((a: any) => a?.id === 'SELLER_SKU')?.value_name;
        const effectiveSellerSku = String(existingSkuAttr || existing.seller_custom_field || '').trim() || null;

        // Atributos: copiar los del original, filtrando obsoletos, hidden/read_only y EMPTY_GTIN_REASON si ya trae GTIN.
        const attributes = existingAttrs
            .filter((a: any) => {
                if (!a?.id) return false;
                if (SKIP_ATTRS.has(a.id) || hiddenCatAttrIds.has(a.id)) return false;
                if (hasValidGtinAttr && a.id === 'EMPTY_GTIN_REASON') return false;
                return true;
            })
            .map((a: any) => {
                const out: any = { id: a.id };
                if (a.value_id != null) out.value_id = String(a.value_id);
                if (a.value_name != null) out.value_name = a.value_name;
                return out;
            });

        if (effectiveSellerSku && !attributes.some((a: any) => a.id === 'SELLER_SKU')) {
            attributes.push({ id: 'SELLER_SKU', value_name: effectiveSellerSku });
        }

        const pictures = (existing.pictures || [])
            .filter((p: any) => {
                const m = String(p.size || '').match(/(\d+)\s*x\s*(\d+)/);
                if (!m) return true;
                const w = Number(m[1]), h = Number(m[2]);
                return Math.max(w, h) >= 500 && Math.min(w, h) >= 250;
            })
            .map((p: any) => p.secure_url || p.url)
            .filter(Boolean)
            .map((url: string) => ({ source: url }));

        const saleTerms = (existing.sale_terms || [])
            .filter((s: any) => {
                if (!COPY_SALE_TERMS.has(s.id)) return false;
                if (s.id === 'MANUFACTURING_TIME') {
                    const m = String(s.value_name || '').match(/(-?\d+)/);
                    const days = m ? parseInt(m[1], 10) : 0;
                    return days >= 1 && days <= 60;
                }
                return true;
            })
            .map((s: any) => {
                let value_name = s.value_name;
                if (s.id === 'MANUFACTURING_TIME') {
                    const m = String(value_name || '').match(/(-?\d+)/);
                    value_name = `${m ? m[1] : '1'} días`;
                }
                return { id: s.id, value_name };
            });

        const itemBody: any = isCatalog
            ? {
                category_id: existing.category_id,
                price,
                currency_id: existing.currency_id || 'MXN',
                available_quantity: stock,
                buying_mode: 'buy_it_now',
                listing_type_id,
                condition: existing.condition || 'new',
                catalog_product_id: existing.catalog_product_id,
                catalog_listing: true,
                ...(!isLegacy && existing.user_product_id ? { user_product_id: existing.user_product_id } : {}),
                ...(!isLegacy && existing.family_id ? { family_id: existing.family_id } : {}),
            }
            : {
                category_id: existing.category_id,
                price,
                currency_id: existing.currency_id || 'MXN',
                available_quantity: stock,
                buying_mode: 'buy_it_now',
                listing_type_id,
                shipping: {
                    mode: existing.shipping?.mode || 'me2',
                    free_shipping: !!free_shipping,
                    ...(existing.shipping?.dimensions ? { dimensions: existing.shipping.dimensions } : {}),
                },
                ...(isLegacy ? { condition: existing.condition || 'new' } : {}),
                sale_terms: saleTerms.length
                    ? saleTerms
                    : [
                        { id: 'WARRANTY_TYPE', value_name: 'Garantía del vendedor' },
                        { id: 'WARRANTY_TIME', value_name: '1 mes' },
                    ],
                pictures,
                attributes,
                ...(effectiveSellerSku ? { seller_custom_field: effectiveSellerSku } : {}),
                ...(isLegacy
                    ? { title: existing.title }
                    : {
                        family_name: existing.family_name || String(existing.title || '').slice(0, 60),
                        ...(existing.user_product_id ? { user_product_id: existing.user_product_id } : {}),
                        ...(existing.family_id ? { family_id: existing.family_id } : {}),
                    }),
            };

        trace.paso_4_body = itemBody;

        // -- Validaciones ------------------------------------------------------
        if (price === 0 && !dry_run) {
            return NextResponse.json(
                { ok: false, error: 'El ítem original no tiene precio. Fija price_override antes de crear la condición.', trace },
                { status: 422 },
            );
        }
        const sameListingType = existing.listing_type_id === listing_type_id;
        const sameShipping = (existing.shipping?.free_shipping ?? false) === !!free_shipping;
        if (sameListingType && sameShipping) {
            return NextResponse.json(
                { ok: false, error: 'La nueva condición es idéntica a la actual (mismo listing_type y envío). Elige una combinación distinta.', trace },
                { status: 422 },
            );
        }

        // -- DRY RUN (+ validación oficial en vivo MeLi si validate_meli=true) -
        if (dry_run) {
            if (validate_meli) {
                trace.meli_validate = await (meli as any).validateItemDetailed(marketplace_id, itemBody);
            }
            return NextResponse.json({
                ok: true,
                dry_run: true,
                mensaje: validate_meli
                    ? (trace.meli_validate?.valid
                        ? 'Validación MeLi (/items/validate) aprobada. Listo para crear condición.'
                        : 'MeLi /items/validate devolvió advertencias/errores; revisa trace.meli_validate.')
                    : 'Simulación completada. Para publicar envía dry_run: false.',
                duracion_ms: Date.now() - start,
                trace,
            });
        }

        // -- 5. Crear el 2º ítem en MeLi ---------------------------------------
        const created = await (meli as any).createItem(marketplace_id, itemBody);
        trace.paso_5_creado = {
            item_id: created.item_id,
            user_product_id: created.user_product_id,
            family_id: created.family_id ?? null,
            linked_same_up: Boolean(existing.user_product_id && created.user_product_id === existing.user_product_id),
            permalink: created.permalink,
            title: created.title,
            status: created.status,
        };

        // -- 6. Copiar la descripción del original (si existe) ------------------
        try {
            const desc = await (meli as any).getDescription(marketplace_id, item_id);
            if (desc) {
                await (meli as any).addDescription(marketplace_id, created.item_id, desc);
                trace.paso_6_descripcion = { ok: true, chars: desc.length };
            } else {
                trace.paso_6_descripcion = { omitido: 'El ítem original no tiene descripción' };
            }
        } catch (e: any) {
            trace.paso_6_descripcion = { error: e.message };
        }

        // -- 7. Resolver TODOS los componentes de mapeo_publicacion_articulo ----
        let sourceComponents: Array<{ articulo_id: string; cantidad_requerida: number }> = [];
        if (articulo_id) {
            sourceComponents = [{
                articulo_id: String(articulo_id),
                cantidad_requerida: Math.max(1, Math.floor(Number(cantidad_requerida || 1))),
            }];
        } else {
            const { data: mapRows } = await supabaseAdmin
                .from('mapeo_publicacion_articulo')
                .select('articulo_id, cantidad_requerida, publicaciones_externas!inner(external_item_id, marketplace_id)')
                .eq('publicaciones_externas.external_item_id', item_id)
                .eq('publicaciones_externas.marketplace_id', marketplace_id);
            sourceComponents = (mapRows || [])
                .filter((m: any) => Boolean(m?.articulo_id))
                .map((m: any) => ({
                    articulo_id: String(m.articulo_id),
                    cantidad_requerida: Math.max(1, Math.floor(Number(m.cantidad_requerida || 1))),
                }));
        }
        trace.paso_7_articulo = { componentes: sourceComponents };

        // -- 8. Persistir publicaciones_externas -------------------------------
        const { data: pubInserted, error: pubErr } = await supabaseAdmin
            .from('publicaciones_externas')
            .upsert({
                marketplace_id,
                external_item_id: created.item_id,
                user_product_id: created.user_product_id ?? existing.user_product_id ?? null,
                external_variation_id: '0',
                titulo: created.title,
                precio_venta: price,
                stock_publicado: stock,
                status_externo: created.status,
                permalink: created.permalink,
                listing_type_id,
                category_id: existing.category_id ?? null,
                tipo_publicacion: isCatalog ? 'catalogo' : (sellerInfo.model === 'up' ? 'up' : 'tradicional'),
                id_publicacion_padre: null,
                id_producto_catalogo: existing.catalog_product_id ?? null,
                es_fuente_stock: true,
                free_shipping: !!free_shipping,
                logistic_type: existing.shipping?.logistic_type ?? null,
                shipping_mode: existing.shipping?.mode ?? null,
                seller_sku: effectiveSellerSku,
                seller_custom_field: effectiveSellerSku,
                condition: existing.condition ?? null,
                actualizado_el: new Date().toISOString(),
            }, { onConflict: 'marketplace_id,external_item_id,external_variation_id' })
            .select('id')
            .single();
        trace.paso_8_publicacion = pubErr ? { error: pubErr.message } : { publicacion_id: pubInserted?.id };

        // -- 9. Mapeo artículo (todos los componentes si es kit) ----------------
        if (pubInserted?.id && sourceComponents.length > 0) {
            const { error: mapErr } = await supabaseAdmin
                .from('mapeo_publicacion_articulo')
                .upsert(
                    sourceComponents.map((c) => ({
                        publicacion_id: pubInserted.id,
                        articulo_id: c.articulo_id,
                        cantidad_requerida: c.cantidad_requerida,
                    })),
                    { onConflict: 'publicacion_id,articulo_id' },
                );
            trace.paso_9_mapeo = mapErr ? { error: mapErr.message } : { ok: true, count: sourceComponents.length };
        } else {
            trace.paso_9_mapeo = { omitido: 'Sin publicacion_id o componentes para enlazar' };
        }

        // -- 9a. Registro de auditoría y recálculo de asociadas ----------------
        if (pubInserted?.id) {
            await registrarAuditoria(pubInserted.id, 'publicacion', 'creada_nueva_condicion', {
                base_item_id: item_id,
                user_product_id: created.user_product_id ?? existing.user_product_id ?? null,
                listing_type_id,
                free_shipping: !!free_shipping,
            });
            try {
                await supabaseAdmin.rpc('recalcular_associated_count', {
                    p_account_id: marketplace_id,
                    p_item_ids: [item_id, created.item_id],
                });
            } catch { /* no bloqueante */ }
        }

        return NextResponse.json({
            ok: true,
            item_id: created.item_id,
            user_product_id: created.user_product_id ?? null,
            linked_same_up: Boolean(existing.user_product_id && created.user_product_id === existing.user_product_id),
            permalink: created.permalink,
            title: created.title,
            status: created.status,
            seller_model: sellerInfo.model,
            es_catalogo: isCatalog,
            duracion_ms: Date.now() - start,
            trace,
        });
    } catch (err: any) {
        const errMsg: string = err.message || '';
        let meliError: any = null;
        let isMeliValidation = false;
        if (errMsg.includes('400') || errMsg.includes('validation_error')) {
            try {
                const jsonStart = errMsg.indexOf('{');
                if (jsonStart !== -1) {
                    meliError = JSON.parse(errMsg.slice(jsonStart));
                    isMeliValidation = true;
                }
            } catch { /* cae al 500 genérico */ }
        }

        if (isMeliValidation) {
            return NextResponse.json({
                ok: false,
                error: 'MeLi rechazó la nueva condición (validation_error)',
                meli_status: 400,
                meli_error: meliError,
                duracion_ms: Date.now() - start,
                trace,
            }, { status: 422 });
        }

        return NextResponse.json({
            ok: false,
            error: errMsg,
            duracion_ms: Date.now() - start,
            trace,
        }, { status: 500 });
    }
}
