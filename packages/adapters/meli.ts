import axios from 'axios';
import { MarketplaceAdapter, MarketplaceCapabilities } from './interface';
import { SKU } from '@gestor/shared';
import { supabase } from '@gestor/shared/lib/supabase';
import { checkRateLimit } from '@gestor/shared/lib/rate-limiter';
import logger from '@gestor/shared/lib/logger';
import { getValidAccessToken, refreshMeliTokenAtomic } from '@gestor/shared/lib/meli-token';
import {
    sanitizeDaiAplicaciones,
    normalizeVehicleKey,
    normalizeLooseMatch,
    matchEngineTopValues,
    matchBodyTypeTopValues,
    matchDoorsTopValues,
    matchTransmissionTopValues,
    matchDriveTypeTopValues,
    type TopValueOption,
} from './meli-compat-sanitizer';

export interface MeliPackageSnapshot {
    id: string;
    status: string;
    catalog_listing: boolean;
    catalog_product_id: string | null;
    logistic_type: string | null;
    free_shipping: boolean;
    shipping_tags: string[];
    date_created: string | null;
    last_updated: string | null;
    seller_package: {
        height_cm: number | null;
        width_cm: number | null;
        length_cm: number | null;
        weight_g: number | null;
        type_id: string | null;
        type_name: string | null;
    };
    meli_measured: {
        height_cm: number | null;
        width_cm: number | null;
        length_cm: number | null;
        weight_g: number | null;
        data_source: string | null;
    };
    volumetric_weight_g: number | null;
    billable_weight_g: number | null;
    pictures?: string[];
}

/**
 * Clasifica el tipo de publicación de MeLi a partir de los datos de la API.
 * Tipos: 'tradicional' | 'catalogo' | 'tradicional_derivada' | 'catalogo_derivada'
 */
function clasificarPublicacion(item: any): {
    tipo_publicacion: string;
    id_publicacion_padre: string | null;
    es_fuente_stock: boolean;
    id_producto_catalogo: string | null;
} {
    const isCatalog = item.catalog_listing === true ||
        item.listing_type_id === 'gold_product_page';
    const hasParent = !!item.parent_item_id;

    let tipo_publicacion = 'tradicional';
    if (isCatalog && hasParent) {
        tipo_publicacion = 'catalogo_derivada';
    } else if (isCatalog) {
        tipo_publicacion = 'catalogo';
    } else if (hasParent) {
        tipo_publicacion = 'tradicional_derivada';
    }
    // else: 'tradicional' (padre) — default

    return {
        tipo_publicacion,
        id_publicacion_padre: item.parent_item_id || null,
        es_fuente_stock: tipo_publicacion === 'tradicional' || tipo_publicacion === 'catalogo', // Tradicional + Catálogo directo (sin padre)
        id_producto_catalogo: item.catalog_product_id || null,
    };
}

// A2: Detecta SKUs que son articulo_id UUID legacy (exactamente 8 chars hexadecimales).
// Mismo patrón que esSkuBasura en fix-sku/route.ts
const SKU_BASURA_RE = /^[0-9a-f]{8}$/i;
function isSkuGarbage(sku: string | null | undefined): boolean {
    if (!sku) return false;
    return SKU_BASURA_RE.test(sku.trim());
}

export class MeliAdapter implements MarketplaceAdapter {
    readonly capabilities: MarketplaceCapabilities = {
        supportsBulkStock: false,
        supportsBulkPrice: false,
        supportsWebhooks: true,
        maxStockUpdateRate: 50, // 50 req / 5 seg — MeLi permite más, el bottleneck real es su API response time
    };

    private async getAccessToken(accountId: string): Promise<string> {
        return getValidAccessToken(accountId, supabase);
    }

    async updateStock(accountId: string, items: Array<{ itemId: string; variationId?: string; quantity: number }>): Promise<any> {
        const accessToken = await this.getAccessToken(accountId);
        const results = [];

        for (const item of items) {
            // Respetar Rate Limit (50 req/5seg)
            const canProceed = await checkRateLimit(accountId, this.capabilities.maxStockUpdateRate, 5);
            if (!canProceed) {
                // Skipear este item, no abortar todo el batch
                results.push({ itemId: item.itemId, status: 'error', error: `Rate limit excedido para cuenta ${accountId}` });
                continue;
            }

            try {
                const url = `https://api.mercadolibre.com/items/${item.itemId}`;
                const hasVariation = Boolean(item.variationId && item.variationId !== '0');
                const parsedVariationId =
                    hasVariation && /^\d+$/.test(String(item.variationId))
                        ? Number(item.variationId)
                        : item.variationId;
                const body = hasVariation
                    ? { variations: [{ id: parsedVariationId, available_quantity: item.quantity }] }
                    : { available_quantity: item.quantity };

                const response = await axios.put(url, body, {
                    headers: { Authorization: `Bearer ${accessToken}` }
                });

                results.push({ itemId: item.itemId, status: 'success', data: response.data });
            } catch (error: any) {
                logger.error({ itemId: item.itemId, error: error.response?.data || error.message }, 'Error al actualizar stock en MeLi');
                results.push({ itemId: item.itemId, status: 'error', error: error.response?.data || error.message });
            }
        }

        return results;
    }

    async updatePrice(accountId: string, items: Array<{ itemId: string; variationId?: string; price: number }>): Promise<any> {
        const accessToken = await this.getAccessToken(accountId);
        const results = [];

        for (const item of items) {
            await checkRateLimit(accountId, this.capabilities.maxStockUpdateRate, 5);

            try {
                const url = `https://api.mercadolibre.com/items/${item.itemId}`;
                const body = item.variationId
                    ? { variations: [{ id: item.variationId, price: item.price }] }
                    : { price: item.price };

                const response = await axios.put(url, body, {
                    headers: { Authorization: `Bearer ${accessToken}` }
                });

                results.push({ itemId: item.itemId, status: 'success', data: response.data });
            } catch (error: any) {
                logger.error({ itemId: item.itemId, error: error.response?.data || error.message }, 'Error al actualizar precio en MeLi');
                results.push({ itemId: item.itemId, status: 'error', error: error.response?.data || error.message });
            }
        }

        return results;
    }

    async pauseListing(accountId: string, itemId: string): Promise<void> {
        const accessToken = await this.getAccessToken(accountId);
        await axios.put(`https://api.mercadolibre.com/items/${itemId}`, { status: 'paused' }, {
            headers: { Authorization: `Bearer ${accessToken}` }
        });
    }

    async activateListing(accountId: string, itemId: string): Promise<void> {
        const accessToken = await this.getAccessToken(accountId);
        await axios.put(`https://api.mercadolibre.com/items/${itemId}`, { status: 'active' }, {
            headers: { Authorization: `Bearer ${accessToken}` }
        });
    }

    async closeListing(accountId: string, itemId: string): Promise<void> {
        const accessToken = await this.getAccessToken(accountId);
        await axios.put(`https://api.mercadolibre.com/items/${itemId}`, { status: 'closed' }, {
            headers: { Authorization: `Bearer ${accessToken}` }
        });
    }

    async deleteListing(accountId: string, itemId: string): Promise<void> {
        const accessToken = await this.getAccessToken(accountId);
        await axios.put(`https://api.mercadolibre.com/items/${itemId}`, { deleted: true }, {
            headers: { Authorization: `Bearer ${accessToken}` }
        });
    }

    async closeAndDeleteListing(accountId: string, itemId: string): Promise<{ closed: boolean; deleted: boolean; warning?: string }> {
        const accessToken = await this.getAccessToken(accountId);
        const headers = { Authorization: `Bearer ${accessToken}` };
        let status: string | null = null;
        let subStatus: string[] = [];
        try {
            const infoResp = await axios.get(`https://api.mercadolibre.com/items/${itemId}?attributes=id,status,sub_status`, { headers });
            status = infoResp.data?.status ?? null;
            subStatus = Array.isArray(infoResp.data?.sub_status) ? infoResp.data.sub_status : [];
        } catch (err: any) {
            if (err.response?.status === 404) {
                return { closed: true, deleted: true, warning: 'Item no encontrado en MeLi (404)' };
            }
            throw err;
        }

        let closed = status === 'closed';
        let deleted = subStatus.includes('deleted');

        if (!closed) {
            await this.closeListing(accountId, itemId);
            closed = true;
            await new Promise(r => setTimeout(r, 400));
        }

        if (!deleted) {
            try {
                await this.deleteListing(accountId, itemId);
                deleted = true;
            } catch (delErr: any) {
                const msg = JSON.stringify(delErr?.response?.data || delErr?.message || '').toLowerCase();
                if (msg.includes('already') || msg.includes('deleted') || delErr?.response?.status === 404) {
                    deleted = true;
                } else {
                    throw new Error(`MeLi deleteListing ${itemId} falló: ${JSON.stringify(delErr?.response?.data || delErr?.message)}`);
                }
            }
        }

        return { closed, deleted };
    }

    async getAccountItems(accountId: string): Promise<string[]> {
        const accessToken = await this.getAccessToken(accountId);
        let itemIds: string[] = [];
        let scrollId: string | null = null;
        const limit = 100;
        let hasMore = true;

        try {
            // Obtener el user_id de MeLi
            const meResponse = await axios.get('https://api.mercadolibre.com/users/me', {
                headers: { Authorization: `Bearer ${accessToken}` }
            });
            const userId = meResponse.data.id;

            // Búsqueda de items del usuario con iteración (Scan / scroll_id).
            // MeLi exige search_type=scan en TODAS las peticiones para paginar más
            // de 1000 ítems; el offset tradicional devuelve 400.
            const searchUrl = `https://api.mercadolibre.com/users/${userId}/items/search`;

            while (hasMore) {
                // Respetar Rate Limits antes de cada página
                await checkRateLimit(accountId, this.capabilities.maxStockUpdateRate, 5);

                const params: any = { limit, search_type: 'scan' };
                if (scrollId) params.scroll_id = scrollId;

                const response = await axios.get(searchUrl, {
                    headers: { Authorization: `Bearer ${accessToken}` },
                    params
                });

                const results = response.data.results || [];
                const newScrollId = response.data.scroll_id || null;

                if (newScrollId) scrollId = newScrollId;
                if (results.length > 0) itemIds = itemIds.concat(results);

                // Sin resultados → fin del scroll.
                if (results.length === 0) hasMore = false;
            }

            logger.info({ accountId, itemCount: itemIds.length }, 'Finalizada extracción paginada de items MeLi');
            return itemIds;
        } catch (error: any) {
            logger.error({ accountId, error: error.response?.data || error.message }, 'Error al obtener items de la cuenta MeLi');
            throw error;
        }
    }

    // V130: escaneo reanudable de ítems MeLi. Devuelve hasta `pages` páginas del scroll
    // (search_type=scan) y el scroll_id para continuar. El accessToken y el userId se
    // resuelven en el handler para no repetir /users/me en cada chunk.
    async getAccountItemsPage(accountId: string, accessToken: string, userId: number, scrollId: string | null, pages: number): Promise<{ itemIds: string[]; scrollId: string | null; done: boolean }> {
        const itemIds: string[] = [];
        let currentScrollId = scrollId;
        let done = false;
        const searchUrl = `https://api.mercadolibre.com/users/${userId}/items/search`;

        for (let i = 0; i < pages; i++) {
            await checkRateLimit(accountId, this.capabilities.maxStockUpdateRate, 5);
            const params: any = { limit: 100, search_type: 'scan' };
            if (currentScrollId) params.scroll_id = currentScrollId;
            const response = await axios.get(searchUrl, {
                headers: { Authorization: `Bearer ${accessToken}` },
                params
            });
            const results = response.data.results || [];
            const newScrollId = response.data.scroll_id || null;
            if (newScrollId) currentScrollId = newScrollId;
            if (results.length > 0) itemIds.push(...results);
            if (results.length === 0 || !newScrollId) { done = true; break; }
        }
        return { itemIds, scrollId: currentScrollId, done };
    }

    async getStock(accountId: string, itemId: string, variationId?: string): Promise<number> {
        const accessToken = await this.getAccessToken(accountId);

        try {
            const url = `https://api.mercadolibre.com/items/${itemId}`;
            const response = await axios.get(url, { headers: { Authorization: `Bearer ${accessToken}` } });

            if (variationId && response.data.variations) {
                const variation = response.data.variations.find((v: any) => v.id.toString() === variationId.toString());
                return variation ? variation.available_quantity : 0;
            }
            return response.data.available_quantity || 0;
        } catch (error: any) {
            logger.error({ accountId, itemId, error: error.response?.data || error.message }, 'Error obteniendo stock en MeLi');
            return 0;
        }
    }

    /**
     * getStockBatch — multiGET de stock para hasta N items.
     * Hace chunks de 20 IDs (límite de MeLi multiGET).
     * Retorna Map<external_item_id, available_quantity>.
     * Usado por reconciliation.ts para evitar 1 GET individual por publicación.
     */
    async getStockBatch(accountId: string, itemIds: string[]): Promise<Map<string, number>> {
        const result = new Map<string, number>();
        if (itemIds.length === 0) return result;

        const accessToken = await this.getAccessToken(accountId);
        const CHUNK_SIZE = 20;

        for (let i = 0; i < itemIds.length; i += CHUNK_SIZE) {
            const chunk = itemIds.slice(i, i + CHUNK_SIZE);
            try {
                const resp = await axios.get(
                    `https://api.mercadolibre.com/items?ids=${chunk.join(',')}&attributes=id,available_quantity`,
                    { headers: { Authorization: `Bearer ${accessToken}` } }
                );
                for (const res of resp.data) {
                    if (res.code === 200 && res.body) {
                        result.set(res.body.id, res.body.available_quantity ?? 0);
                    } else {
                        // Item con error (deleted, paused sin datos, etc.) — no bloquear la reconciliación
                        logger.warn({ itemId: res.body?.id ?? '?', code: res.code }, 'getStockBatch: item con error en multiGET');
                    }
                }
            } catch (err: any) {
                logger.error({ accountId, chunk, error: err.message }, 'getStockBatch: error en chunk multiGET');
                // No lanzar — los items de este chunk quedarán sin entrada en el Map
                // y la reconciliación los salteará (no creará discrepancia falsa positiva)
            }
        }
        return result;
    }

    // B3: multiGET que retorna stock + status + sub_status en un solo request.
    // Reemplaza la necesidad de llamar getStockBatch + reconcileClosedItems por separado.
    async getStockAndStatusBatch(accountId: string, itemIds: string[]): Promise<Map<string, { qty: number; status: string; sub_status: string[] }>> {
        const result = new Map<string, { qty: number; status: string; sub_status: string[] }>();
        if (itemIds.length === 0) return result;

        const accessToken = await this.getAccessToken(accountId);
        const CHUNK_SIZE = 20;
        for (let i = 0; i < itemIds.length; i += CHUNK_SIZE) {
            const chunk = itemIds.slice(i, i + CHUNK_SIZE);
            try {
                const resp = await axios.get(
                    `https://api.mercadolibre.com/items?ids=${chunk.join(',')}&attributes=id,available_quantity,status,sub_status`,
                    { headers: { Authorization: `Bearer ${accessToken}` } }
                );
                for (const res of resp.data) {
                    if (res.code === 200 && res.body) {
                        result.set(res.body.id, {
                            qty: res.body.available_quantity ?? 0,
                            status: res.body.status ?? 'unknown',
                            sub_status: res.body.sub_status ?? [],
                        });
                    } else {
                        logger.warn({ itemId: res.body?.id ?? '?', code: res.code }, 'getStockAndStatusBatch: item con error en multiGET');
                    }
                }
            } catch (err: any) {
                logger.error({ accountId, chunk, error: err.message }, 'getStockAndStatusBatch: error en chunk multiGET');
            }
        }
        return result;
    }

    async syncCatalogItem(accountId: string, itemId: string): Promise<void> {
        const accessToken = await this.getAccessToken(accountId);
        try {
            logger.info({ accountId, itemId }, 'Iniciando syncCatalogItem (enrutado a syncCatalogBatchFast)');
            await this.syncCatalogBatchFast(accountId, accessToken, [itemId]);
        } catch (error: any) {
            logger.error({ itemId, error: error.response?.data || error.message }, 'Error al sincronizar publicación individual de MeLi');
        }
        // Replenishment (total = aptas + en camino) SOLO en el sync por ítem (venta/cambio).
        await this.syncReplenishmentForItem(accountId, itemId, accessToken);
        // V32: traer también el costo de envío efectivo de MeLi (automático, sin botón manual).
        await this.syncShippingCost(accountId, itemId);
    }

    // Replenishment de UN ítem (total = aptas + en camino). Se invoca solo desde el
    // sync por ítem (sync_item, disparado por cambios/ventas), NO desde el full sync,
    // para no gastar rate-limit en productos dormidos.
    async syncReplenishmentForItem(accountId: string, itemId: string, accessToken?: string): Promise<void> {
        const token = accessToken || await this.getAccessToken(accountId);
        try {
            const resp = await axios.get(`https://api.mercadolibre.com/items?ids=${itemId}`, {
                headers: { Authorization: `Bearer ${token}` }
            });
            const r = (resp.data || [])[0];
            if (r?.code !== 200 || !r.body) return;
            const body = r.body;
            const upId = body.user_product_id ?? null;
            const inventoryId = body.inventory_id ?? null;
            const logisticType = body.shipping?.logistic_type ?? null;
            if (!upId || !inventoryId || logisticType !== 'fulfillment') return;

            const rr = await axios.get(
                `https://api.mercadolibre.com/marketplace/fbm/user-products/${upId}/replenishment?country=MX`,
                { headers: { Authorization: `Bearer ${token}` } }
            );
            const b = rr.data;
            const sq = b?.recommendation?.suggested_quantity;
            const sugerido = typeof sq === 'object' && sq != null ? (sq.type === 'range' ? sq.max : sq.value) : (sq ?? null);
            await supabase
                .from('publicaciones_externas')
                .update({
                    user_product_id: upId,
                    stock_full_total: b?.stock?.total_stock ?? null,
                    replenishment_suggested: sugerido ?? null,
                    shipping_urgency: b?.stock?.shipping_urgency ?? null,
                    replenishment_deadline: b?.recommendation?.replenishment_deadline ?? null,
                    sales_30d_full: b?.sales?.sales_totals?.units_sold?.[0]?.full ?? null,
                    replenishment_updated_at: new Date().toISOString(),
                })
                .eq('marketplace_id', accountId)
                .eq('external_item_id', itemId)
                .eq('external_variation_id', '0');
        } catch (e: any) {
            logger.warn({ accountId, itemId, error: e?.message }, 'replenishment por ítem falló');
        }
    }

    // V32: sincroniza el costo de envío efectivo que MeLi cobra por un ítem.
    // Se invoca desde syncCatalogItem (flujo automático webhook → sync_item), para que
    // el envío se actualice sin depender del botón manual "Forzar Sync MeLi".
    //
    // V37: devuelve el RESULTADO. Antes devolvia void y se tragaba el 403 de politica de
    // MeLi (PA_UNAUTHORIZED_RESULT_FROM_POLICIES): el boton "refrescar envío" respondia
    // success:true sin haber actualizado nada, asi que el envío se quedaba en 0 sin que
    // nadie supiera por qué.
    async syncShippingCost(accountId: string, itemId: string): Promise<{
        actualizado: boolean;
        status?: number;
        list_cost?: number | null;
        motivo?: string;
        detalle?: any;
    }> {
        try {
            const { data: mkp } = await supabase
                .from('marketplace_configs')
                .select('settings')
                .eq('id', accountId)
                .single();
            const sellerId = mkp?.settings?.seller_id;
            if (!sellerId) return { actualizado: false, motivo: 'cuenta_sin_seller_id' };

            const { data: pub } = await supabase
                .from('publicaciones_externas')
                .select('id, free_shipping, precio_venta, listing_type_id, logistic_type')
                .eq('marketplace_id', accountId)
                .eq('external_item_id', itemId)
                .eq('external_variation_id', '0')
                .maybeSingle();
            if (!pub) return { actualizado: false, motivo: 'publicacion_no_registrada_en_bd' };

            const isFree = pub.free_shipping === true;
            const accessToken = await this.getAccessToken(accountId);

            // V38: COTIZAR CON CONTEXTO COMPLETO. Antes se llamaba solo con item_id y el
            // flag de envio gratis tomado de la base. Medido contra MeLi:
            //   publicacion REGULAR (gold_special / silver / gold_pro) -> list_cost 74.50
            //     CON o SIN envio gratis: una publicacion regular SIEMPRE tiene costo de envio.
            //   publicacion 'free' (gratuita) SIN envio gratis -> list_cost 0.
            // Sin dimensions + item_price + listing_type_id + mode, MeLi responde list_cost=0
            // y ese 0 se guardaba: el precio quedaba sin envio aunque la publicacion si lo tenga.
            let item: any = null;
            try { item = await this.getItem(accountId, itemId); } catch { /* se usa lo de la base */ }

            const dims = item?.shipping?.dimensions;
            const cotizacion = await this.cotizarEnvioCosto(accountId, {
                largo_cm: Number(dims?.length) || 25,
                ancho_cm: Number(dims?.width) || 15,
                alto_cm: Number(dims?.height) || 4,
                peso_gramos: dims?.weight ? Math.round(Number(dims.weight) * 1000) : 1000,
                item_price: Number(item?.price ?? pub.precio_venta ?? 0),
                listing_type_id: String(item?.listing_type_id ?? pub.listing_type_id ?? 'gold_special'),
                mode: String(item?.shipping?.mode || 'me2'),
                free_shipping: isFree,
            });

            const listingType = String(item?.listing_type_id ?? pub.listing_type_id ?? '');
            const listCost = cotizacion.list_cost;
            const isFulfillment = item?.shipping?.logistic_type === 'fulfillment' || pub.logistic_type === 'fulfillment';

            if (isFulfillment && (listCost == null || Number(listCost) === 0)) {
                return { actualizado: false, list_cost: null, motivo: 'fulfillment_sin_tarifa_me2', detalle: { logistic_type: 'fulfillment' } };
            }

            if (cotizacion.status !== 200 && listCost == null) {
                logger.error({ accountId, itemId, status: cotizacion.status, raw: cotizacion.raw },
                    'V38: MeLi no devolvio cotizacion de envio');
                return { actualizado: false, status: cotizacion.status, motivo: 'meli_sin_coverage', detalle: cotizacion.raw };
            }

            // Un 0 en una publicacion REGULAR es una respuesta incompleta, no un dato:
            // no se sobrescribe el envio que ya estaba guardado.
            if (Number(listCost) === 0 && listingType !== 'free') {
                logger.warn({ accountId, itemId, listingType },
                    'V38: MeLi devolvio list_cost=0 en una publicacion regular; NO se sobrescribe shipping_cost_monto');
                return { actualizado: false, list_cost: 0, motivo: 'list_cost_cero_en_publicacion_regular', detalle: { listing_type_id: listingType } };
            }

            if (listCost == null) {
                return { actualizado: false, status: cotizacion.status, motivo: 'meli_sin_coverage', list_cost: null };
            }

            await supabase
                .from('publicaciones_externas')
                .update({ shipping_cost_monto: listCost })
                .eq('marketplace_id', accountId)
                .eq('external_item_id', itemId);

            // Recalcular el precio para que el draft refleje el envío actualizado.
            try {
                await supabase.rpc('fn_recalcular_precio_publicacion', { p_publicacion_id: pub.id });
            } catch (recalcErr: any) {
                logger.warn({ accountId, itemId, pubId: pub.id, error: recalcErr?.message }, 'V32: fallo al recalcular precio tras sincronizar envío');
            }

            return { actualizado: true, status: cotizacion.status, list_cost: listCost };
        } catch (err: any) {
            logger.warn({ accountId, itemId, error: err?.message }, 'V32: fallo al sincronizar costo de envío');
            return { actualizado: false, motivo: 'excepcion', detalle: err?.message };
        }
    }

    // V35: cotiza el costo de envío ANTES de publicar (sin item_id), usando
    // dimensiones + contexto. Fuente: GET /users/{seller}/shipping_options/free
    // con `dimensions`. MeLi exige el peso en gramos enteros y además
    // item_price + listing_type_id + logistic_type + free_shipping para no
    // devolver list_cost=0 (doc: "Mercado Envíos - Costos y cotizaciones").
    async cotizarEnvioCosto(
        accountId: string,
        p: {
            largo_cm: number;
            ancho_cm: number;
            alto_cm: number;
            peso_gramos: number;
            item_price: number;
            listing_type_id: string;
            mode: string;
            free_shipping: boolean;
        }
    ): Promise<{ list_cost: number | null; status: number; raw: any }> {
        try {
            const { data: mkp } = await supabase
                .from('marketplace_configs')
                .select('settings')
                .eq('id', accountId)
                .single();
            const sellerId = mkp?.settings?.seller_id;
            if (!sellerId) return { list_cost: null, status: 0, raw: { error: 'no seller_id' } };

            const accessToken = await this.getAccessToken(accountId);
            const dims = `${p.largo_cm}x${p.ancho_cm}x${p.alto_cm},${p.peso_gramos}`;
            const qs = new URLSearchParams({
                dimensions: dims,
                item_price: String(p.item_price),
                listing_type_id: p.listing_type_id,
                mode: p.mode,
            });
            if (p.free_shipping) qs.set('free_shipping', 'true');
            const url = `https://api.mercadolibre.com/users/${sellerId}/shipping_options/free?${qs.toString()}`;
            const resp = await axios.get(url, {
                headers: { Authorization: `Bearer ${accessToken}` },
                validateStatus: () => true,
            });
            const listCost = resp.data?.coverage?.all_country?.list_cost ?? null;
            return { list_cost: listCost, status: resp.status, raw: resp.data };
        } catch (err: any) {
            logger.warn({ accountId, error: err?.message }, 'V35: fallo al cotizar envío pre-publicación');
            return { list_cost: null, status: 0, raw: { error: err?.message } };
        }
    }

    // Sincronización PUNTUAL de un solo inventory_id (stock Full + replenishment).
    // Uso diagnóstico/corrección de un producto, sin recorrer todo el catálogo
    // (evita consumir el rate-limit de ML).
    async syncInventoryPuntual(accountId: string, inventoryId: string): Promise<any> {
        const accessToken = await this.getAccessToken(accountId);

        // 1. Stock Full disponible (refresca stock_full, que puede estar obsoleto).
        let stockQty: number | null = null;
        try {
            const sr = await axios.get(
                `https://api.mercadolibre.com/inventories/${inventoryId}/stock/fulfillment`,
                { headers: { Authorization: `Bearer ${accessToken}` } }
            );
            stockQty = sr.data?.available_quantity ?? null;
            if (stockQty != null) {
                await supabase
                    .from('publicaciones_externas')
                    .update({ stock_full: stockQty, stock_full_updated_at: new Date().toISOString() })
                    .eq('marketplace_id', accountId)
                    .eq('inventory_id', inventoryId);
            }
        } catch (e: any) {
            logger.warn({ accountId, inventoryId, error: e?.message }, 'puntual: fallo stock Full');
        }

        // 2. Todas las filas de ese inventory en la cuenta (incluyendo variaciones).
        // En Full, cada variante tiene su propio inventory_id, pero un mismo producto
        // puede tener varias publicaciones (tradicional + catálogo + derivada) que
        // comparten inventory_id. Se traen todas, sin filtrar por variación 0.
        // También se trae user_product_id ya guardado (el 98% de las Full ya lo tienen,
        // lo escribe syncCatalogBatchFast) para usarlo como fuente primaria.
        const { data: pubs } = await supabase
            .from('publicaciones_externas')
            .select('id, external_item_id, external_variation_id, user_product_id')
            .eq('marketplace_id', accountId)
            .eq('inventory_id', inventoryId);
        const items = (pubs || []).filter(p => p.external_item_id);
        if (!items.length) {
            return { accountId, inventoryId, stock_full: stockQty, items: 0, replenishment: { updated: 0, errors: 0, upIds: [] } };
        }

        // 3. Resolver user_product_id: fuente primaria = BD; fallback = multiGET para
        // las filas que aún tienen user_product_id NULL (el multiGET debe pedir
        // user_product_id y variations explícitamente, no vienen por defecto).
        const upIdPorFila = new Map<string, string>();
        const sinUpId = items.filter(p => !p.user_product_id);
        for (const p of items) if (p.user_product_id) upIdPorFila.set(p.id, p.user_product_id);

        if (sinUpId.length > 0) {
            const uniqueItemIds = [...new Set(sinUpId.map(p => p.external_item_id))].slice(0, 20).join(',');
            try {
                const ir = await axios.get(
                    `https://api.mercadolibre.com/items?ids=${uniqueItemIds}&attributes=id,user_product_id,variations`,
                    { headers: { Authorization: `Bearer ${accessToken}` } }
                );
                const bodyByItem = new Map<string, any>();
                for (const r of (ir.data || [])) {
                    if (r.code === 200 && r.body?.id) bodyByItem.set(r.body.id, r.body);
                }
                for (const p of sinUpId) {
                    const body = bodyByItem.get(p.external_item_id);
                    // Para variantes el upId puede estar en variations[]; fallback a la raíz.
                    const upId = (p.external_variation_id && p.external_variation_id !== '0')
                        ? (body?.variations?.find((v: any) => String(v.id) === String(p.external_variation_id))?.user_product_id ?? body?.user_product_id)
                        : body?.user_product_id;
                    if (upId) upIdPorFila.set(p.id, upId);
                }
            } catch (e: any) {
                logger.warn({ accountId, inventoryId, error: e?.message }, 'puntual: fallo multiGET user_product_id');
            }
        }

        // 4. Replenishment por user_product_id.
        let updated = 0;
        let errors = 0;
        for (const it of items) {
            const upId = upIdPorFila.get(it.id);
            if (!upId) { errors++; continue; }
            try {
                const rr = await axios.get(
                    `https://api.mercadolibre.com/marketplace/fbm/user-products/${upId}/replenishment?country=MX`,
                    { headers: { Authorization: `Bearer ${accessToken}` } }
                );
                const b = rr.data;
                const sq = b?.recommendation?.suggested_quantity;
                const sugerido = typeof sq === 'object' && sq != null ? (sq.type === 'range' ? sq.max : sq.value) : (sq ?? null);
                const { error } = await supabase
                    .from('publicaciones_externas')
                    .update({
                        user_product_id: upId,
                        stock_full_total: b?.stock?.total_stock ?? null,
                        replenishment_suggested: sugerido ?? null,
                        shipping_urgency: b?.stock?.shipping_urgency ?? null,
                        replenishment_deadline: b?.recommendation?.replenishment_deadline ?? null,
                        sales_30d_full: b?.sales?.sales_totals?.units_sold?.[0]?.full ?? null,
                        replenishment_updated_at: new Date().toISOString(),
                    })
                    .eq('id', it.id);
                if (error) errors++; else updated++;
            } catch (e: any) {
                errors++;
                logger.warn({ accountId, inventoryId, itemId: it.external_item_id, error: e?.message }, 'puntual: fallo replenishment');
            }
        }

        return { accountId, inventoryId, stock_full: stockQty, items: items.length, replenishment: { updated, errors, upIds: [...new Set([...upIdPorFila.values()])] } };
    }

    // Consulta el historial de operaciones de stock Full (INBOUND_RECEPTION, ventas, bajas, etc.)
    // para reconciliar lo declarado vs lo recibido. Endpoint local (variante CBT: /marketplace/stock/...).
    async syncFullOperations(accountId: string, inventoryId: string, options?: { type?: string; dateFrom?: string; dateTo?: string }): Promise<any[]> {
        const accessToken = await this.getAccessToken(accountId);
        const { data: mkp } = await supabase.from('marketplace_configs').select('settings').eq('id', accountId).single();
        const sellerId = mkp?.settings?.seller_id;
        if (!sellerId) return [];

        const dateTo = options?.dateTo || new Date().toISOString().slice(0, 10);
        const dateFrom = options?.dateFrom || new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
        const params = new URLSearchParams({ seller_id: String(sellerId), inventory_id: inventoryId, date_from: dateFrom, date_to: dateTo });
        if (options?.type) params.set('type', options.type);

        try {
            const resp = await axios.get(`https://api.mercadolibre.com/stock/fulfillment/operations/search?${params.toString()}`, {
                headers: { Authorization: `Bearer ${accessToken}` },
            });
            return resp.data?.results || [];
        } catch (e: any) {
            logger.warn({ accountId, inventoryId, error: e?.message }, 'operations/search falló');
            return [];
        }
    }


    // --- NUEVA FUNCIÓN SERVERLESS: BATCH SYNC ---
    async syncCatalogBatch(accountId: string, itemIds: string[]): Promise<number> {
        if (itemIds.length === 0) return 0;
        const accessToken = await this.getAccessToken(accountId);
        return this.syncCatalogBatchFast(accountId, accessToken, itemIds);
    }

    // Devuelve el vendedor real del token de una cuenta (GET /users/me).
    // Útil para diagnosticar si un token pertenece al seller_id correcto.
    async whoAmI(accountId: string): Promise<any> {
        const accessToken = await this.getAccessToken(accountId);
        const meResp = await axios.get('https://api.mercadolibre.com/users/me', {
            headers: { Authorization: `Bearer ${accessToken}` }
        });
        return meResp.data;
    }

    // --- VERSIÓN OPTIMIZADA: recibe token, multiGETs en paralelo ---
    async syncCatalogBatchFast(accountId: string, accessToken: string, itemIds: string[], offset: number = 0, limit?: number): Promise<number> {
        // V130: soporte de reanudación — procesar solo el slice [offset, offset+limit)
        itemIds = itemIds.slice(offset, limit ? offset + limit : itemIds.length);
        if (itemIds.length === 0) return 0;

        try {
            // MeLi permite máximo 20 IDs en MultiGET — paralelizar todos los chunks
            const CHUNK_SIZE = 20;
            const chunks: string[][] = [];
            for (let i = 0; i < itemIds.length; i += CHUNK_SIZE) {
                chunks.push(itemIds.slice(i, i + CHUNK_SIZE));
            }

            // MultiGETs con concurrencia limitada para no reventar el rate limit de MeLi.
            const CONCURRENCIA = 5;
            const chunkResponses: any[] = [];
            for (let i = 0; i < chunks.length; i += CONCURRENCIA) {
                const tanda = chunks.slice(i, i + CONCURRENCIA);
                const resp = await Promise.all(
                    tanda.map(chunk => {
                        const idsParam = chunk.join(',');
                        return axios.get(`https://api.mercadolibre.com/items?ids=${idsParam}&attributes=id,title,price,available_quantity,status,sub_status,listing_type_id,shipping,category_id,domain_id,condition,attributes,channels,date_created,last_updated,currency_id,inventory_id,base_price,buying_mode,catalog_product_id,catalog_listing,parent_item_id,user_product_id,seller_custom_field,variations,thumbnail,permalink,sold_quantity,health,tags`, {
                            headers: { Authorization: `Bearer ${accessToken}` }
                        });
                    })
                );
                chunkResponses.push(...resp);
            }

            const allResults = chunkResponses.flatMap(r => r.data);

            const itemsPayload = allResults
                .filter((res: any) => res.code === 200 && res.body)
                .flatMap((res: any) => {
                    const item = res.body;
                    const clasificacion = clasificarPublicacion(item);

                    // A2: Filtrar SELLER_SKU garbage antes de construir cualquier fila
                    const _rawItemSku = item.attributes?.find((a: any) => a.id === 'SELLER_SKU')?.value_name || null;
                    const _cleanItemSku = isSkuGarbage(_rawItemSku) ? null : _rawItemSku;

                    // Campos comunes a todas las filas de este ítem (o variaciones)
                    const base = {
                        marketplace_id: accountId,
                        external_item_id: item.id,
                        titulo: item.title,
                        precio_venta: item.price,
                        stock_publicado: item.available_quantity,
                        status_externo: item.status,
                        url_imagen: ((item.pictures?.[0]?.secure_url || item.pictures?.[0]?.url || item.thumbnail || '') as string)
                            .replace(/-[IVMC]\.(jpg|jpeg|png|webp)$/i, '-F.$1') || null,
                        permalink: item.permalink,
                        tipo_publicacion: clasificacion.tipo_publicacion,
                        id_publicacion_padre: clasificacion.id_publicacion_padre,
                        es_fuente_stock: clasificacion.es_fuente_stock,
                        id_producto_catalogo: clasificacion.id_producto_catalogo,
                        user_product_id: item.user_product_id || null,
                        actualizado_el: new Date().toISOString(),
                        // --- Campos enriquecidos V17 ---
                        sold_quantity: item.sold_quantity || 0,
                        listing_type_id: item.listing_type_id || null,
                        logistic_type: item.shipping?.logistic_type || null,
                        free_shipping: item.shipping?.free_shipping ?? false,
                        health: item.health ?? null,
                        tags: item.tags || [],
                        original_price: item.original_price ?? null,
                        category_id: item.category_id || null,
                        domain_id: item.domain_id || null,
                        condition: item.condition || null,
                        brand: item.attributes?.find((a: any) => a.id === 'BRAND')?.value_name || null,
                        seller_sku: _cleanItemSku,
                        sub_status: item.sub_status || [],
                        channels: item.channels || [],
                        meli_created_at: item.date_created || null,
                        meli_updated_at: item.last_updated || null,
                        deal_ids: item.deal_ids || [],
                        warranty: item.warranty || null,
                        currency_id: item.currency_id || null,
                        initial_quantity: item.initial_quantity ?? null,
                        // --- V20: Bundle flag ---
                        es_bundle: (item.tags || []).includes('bundle'),
                        // --- V23: Fase 1 — campos adicionales del multiGET ---
                        shipping_tags:       item.shipping?.tags || [],
                        shipping_dimensions: item.shipping?.dimensions || null,
                        inventory_id:        item.inventory_id || null,
                        video_id:            item.video_id || null,
                        base_price:          item.base_price ?? null,
                        automatic_relist:    item.automatic_relist ?? false,
                        buying_mode:         item.buying_mode || null,
                        // --- V24: Campos enriquecidos de atributos y envío ---
                        model:         item.attributes?.find((a: any) => a.id === 'MODEL')?.value_name || null,
                        ean:           item.attributes?.find((a: any) => a.id === 'EAN')?.value_name || null,
                        gtin:          item.attributes?.find((a: any) => a.id === 'GTIN')?.value_name || null,
                        upc:           item.attributes?.find((a: any) => a.id === 'UPC')?.value_name || null,
                        ...(Array.isArray(item.pictures) ? { pictures_count: item.pictures.length } : {}),
                        shipping_mode:  item.shipping?.mode || null,
                        local_pick_up:  item.shipping?.local_pick_up ?? false,
                    };

                    // Items con variaciones:
                    // • Fila padre (variation_id='0'): datos de nivel item (brand, SKU, stock tot., precio base)
                    // • Filas de variación: datos individuales (stock/precio/attrs por variante)
                    if (item.variations && item.variations.length > 0) {
                        const parentSellerSku = _cleanItemSku; // ya filtrado arriba
                        const parentRow = {
                            ...base,
                            external_variation_id: '0',
                            variation_attributes: null,
                            variation_picture_ids: null,
                            seller_custom_field: item.seller_custom_field || null,
                            seller_sku: parentSellerSku,
                        };
                        const variationRows = item.variations.map((variation: any) => ({
                            ...base,
                            external_variation_id: variation.id.toString(),
                            // V71: inventory_id es por VARIANTE en Full (no heredar el del ítem padre)
                            inventory_id: variation.inventory_id ?? null,
                            stock_publicado: variation.available_quantity ?? item.available_quantity,
                            precio_venta: variation.price ?? item.price,
                            // Atributos de diferenciación de la variante (COLOR, TALLA, etc.)
                            variation_attributes: variation.attribute_combinations?.length
                                ? variation.attribute_combinations
                                : null,
                            // Fotos específicas de la variante
                            variation_picture_ids: variation.picture_ids?.length
                                ? variation.picture_ids
                                : null,
                            // SKU específico de la variante:
                            // seller_custom_field = campo directo de la variante
                            // seller_sku = seller_custom_field → SELLER_SKU en attributes[] → SKU del padre → null
                            // (V25: con include_attributes=all, variation.attributes[] ya está disponible)
                            seller_custom_field: variation.seller_custom_field || null,
                            seller_sku: (() => {
                                const raw = variation.seller_custom_field
                                    || variation.attributes?.find((a: any) => a.id === 'SELLER_SKU')?.value_name
                                    || _rawItemSku
                                    || null;
                                return isSkuGarbage(raw) ? null : raw;
                            })(),
                            // EAN/GTIN por variación (V25: desde attributes[], no desde base del ítem)
                            ean:  variation.attributes?.find((a: any) => a.id === 'EAN')?.value_name  || base.ean  || null,
                            gtin: variation.attributes?.find((a: any) => a.id === 'GTIN')?.value_name || base.gtin || null,
                        }));
                        return [parentRow, ...variationRows];
                    }

                    // Sin variaciones: fila única — campos de variante en NULL
                    return [{
                        ...base,
                        external_variation_id: '0',
                        variation_attributes: null,
                        variation_picture_ids: null,
                        seller_custom_field: item.seller_custom_field || null,
                    }];
                });

            if (itemsPayload.length === 0) return 0;

            // V21 — Enriquecer SKU de variaciones desde /items/{id}/variations
            // El multi-GET no retorna seller_custom_field confiablemente en variaciones.
            // Solo llamar para items cuyas variaciones NO tuvieron seller_custom_field.
            const itemsNeedingSkuFetch = allResults
                .filter((res: any) => res.code === 200 && res.body)
                .filter((res: any) => {
                    const item = res.body;
                    return item.variations?.length > 0 &&
                        item.variations.some((v: any) => !v.seller_custom_field); // V24 fix: some en vez de every
                })
                .map((res: any) => res.body.id);

            if (itemsNeedingSkuFetch.length > 0) {
                const CONCURRENCY = 20;
                // Agrupar en chunks para no superar rate limit
                for (let i = 0; i < itemsNeedingSkuFetch.length; i += CONCURRENCY) {
                    const chunk = itemsNeedingSkuFetch.slice(i, i + CONCURRENCY);
                    await Promise.all(chunk.map(async (itemId: string) => {
                        try {
                            const varResp = await axios.get(
                                `https://api.mercadolibre.com/items/${itemId}/variations`,
                                { headers: { Authorization: `Bearer ${accessToken}` } }
                            );
                            const varDetails: any[] = varResp.data;
                            // Construir mapa varId -> seller_custom_field
                            const skuByVarId = new Map<string, string | null>();
                            for (const vd of varDetails) {
                                const sku =
                                    vd.seller_custom_field ||
                                    vd.attributes?.find((a: any) => a.id === 'SELLER_SKU')?.value_name || // V25: attributes, NO attribute_combinations
                                    null;
                                skuByVarId.set(vd.id.toString(), sku);
                            }
                            // Parchear el itemsPayload ya construido
                            for (const row of itemsPayload) {
                                if (
                                    row.external_item_id === itemId &&
                                    row.external_variation_id !== '0'
                                ) {
                                    const sku = skuByVarId.get(row.external_variation_id) ?? null;
                                    if (sku) {
                                        row.seller_custom_field = sku;
                                        row.seller_sku = sku;
                                    }
                                    // V24: Extraer EAN/GTIN por variación si no viene del multiGET
                                    const varDetail = varDetails.find((vd: any) => vd.id.toString() === row.external_variation_id);
                                    if (varDetail) {
                                        const varEan = varDetail.attributes?.find((a: any) => a.id === 'EAN')?.value_name || null;
                                        const varGtin = varDetail.attributes?.find((a: any) => a.id === 'GTIN')?.value_name || null;
                                        if (varEan && !row.ean) row.ean = varEan;
                                        if (varGtin && !row.gtin) row.gtin = varGtin;
                                    }
                                }
                            }
                        } catch (varErr: any) {
                            logger.warn(
                                { itemId, error: varErr.message },
                                'No se pudo obtener SKU de variaciones — se usará campo del padre'
                            );
                        }
                    }));
                }
            }
            // -- Detección de transición fulfillment→otro (portada de b39de85) --
            // Leer logistic_type previo para todos los items del batch en 1 sola query.
            // Solo filas padre (external_variation_id='0') — son las únicas con logistic_type relevante.
            const batchItemIds = [...new Set(itemsPayload.map((p: any) => p.external_item_id))];
            const { data: existingPubs } = await supabase
                .from('publicaciones_externas')
                .select('id, external_item_id, logistic_type')
                .eq('marketplace_id', accountId)
                .eq('external_variation_id', '0')
                .in('external_item_id', batchItemIds);

            const existingMap = new Map(
                (existingPubs || []).map((p: any) => [p.external_item_id, { id: p.id, logistic_type: p.logistic_type }])
            );

            // -- Upsert batch --------------------------------------------------
            const { error: pubError } = await supabase.from('publicaciones_externas').upsert(
                itemsPayload,
                { onConflict: 'marketplace_id,external_item_id,external_variation_id' }
            );

            if (pubError) throw pubError;

            // -- Post-upsert: detectar transiciones fulfillment→otro -----------
            // Solo encola sync_stock si algún item cambió de fulfillment a otro tipo.
            const transitionedPubIds: string[] = [];
            for (const payload of itemsPayload) {
                if (payload.external_variation_id !== '0') continue; // solo filas padre
                const prev = existingMap.get(payload.external_item_id);
                if (prev?.logistic_type === 'fulfillment' && payload.logistic_type !== 'fulfillment') {
                    if (prev.id) transitionedPubIds.push(prev.id);
                }
            }

            if (transitionedPubIds.length > 0) {
                const { data: mappings } = await supabase
                    .from('mapeo_publicacion_articulo')
                    .select('articulo_id')
                    .in('publicacion_id', transitionedPubIds);

                const uniqueSkus = [...new Set((mappings || []).map((m: any) => m.articulo_id))];
                if (uniqueSkus.length > 0) {
                    await supabase.from('jobs').insert(
                        uniqueSkus.map((sku: string) => ({
                            type: 'sync_stock',
                            payload: { sku },
                            status: 'pending',
                            priority: 1,
                        }))
                    );
                    logger.info(
                        { accountId, transitions: transitionedPubIds.length, skus: uniqueSkus },
                        'Batch: transiciones fulfillment→otro detectadas, sync_stock encolados'
                    );
                }
            }

            // -- V71: Enriquecer stock Full (fulfillment) ----------------------
            // Para publicaciones Full, el stock real está en el depósito Full
            // (GET /inventories/{inventory_id}/stock/fulfillment), no en
            // item.available_quantity. Guardamos stock_full para que el filtro
            // "Full + sin stock" sea correcto.
            // El replenishment (total = aptas + en camino) NO va aquí: se refresca
            // solo en el sync por ítem (syncCatalogItem) para no gastar rate-limit
            // en productos dormidos.
            const fullRows = itemsPayload.filter((r: any) => r.logistic_type === 'fulfillment' && r.inventory_id);
            if (fullRows.length > 0) {
                const CONCURRENCIA_FULL = 5;
                const uniqFull = [...new Map(fullRows.map((r: any) => [`${r.external_item_id}|${r.external_variation_id}|${r.inventory_id}`, r])).values()];
                for (let i = 0; i < uniqFull.length; i += CONCURRENCIA_FULL) {
                    const chunk = uniqFull.slice(i, i + CONCURRENCIA_FULL);
                    await Promise.all(chunk.map(async (row: any) => {
                        try {
                            const canProceed = await checkRateLimit(accountId, this.capabilities.maxStockUpdateRate, 5);
                            if (!canProceed) {
                                // No descartar en silencio: registrar para trazabilidad y permitir
                                // re-proceso futuro (el chunk más pequeño reduce la probabilidad).
                                logger.warn({ accountId, itemId: row.external_item_id, inventoryId: row.inventory_id }, 'stock_full: ítem diferido por rate limit');
                                return;
                            }
                            const invResp = await axios.get(
                                `https://api.mercadolibre.com/inventories/${row.inventory_id}/stock/fulfillment`,
                                { headers: { Authorization: `Bearer ${accessToken}` } }
                            );
                            const stockFull = invResp.data?.available_quantity ?? null;
                            await supabase
                                .from('publicaciones_externas')
                                .update({
                                    stock_full: stockFull,
                                    stock_full_updated_at: new Date().toISOString(),
                                })
                                .eq('marketplace_id', accountId)
                                .eq('external_item_id', row.external_item_id)
                                .eq('external_variation_id', row.external_variation_id);
                        } catch (err: any) {
                            logger.warn(
                                { accountId, inventoryId: row.inventory_id, error: err.response?.data || err.message },
                                'V71: Fallo al obtener stock Full desde /inventories'
                            );
                        }
                    }));
                }
            }



                    // V30: Promover catalogo_derivada huérfanas a fuente de stock (padre ausente en publicaciones_externas)
        // Esto cubre items de catálogo que fueron creados por MeLi sin publicación tradicional padre
        const derivadasEnBatch = itemsPayload
            .filter((r: any) => r.tipo_publicacion === 'catalogo_derivada' && r.id_publicacion_padre && r.external_variation_id === '0')
            .map((r: any) => r.external_item_id);

        if (derivadasEnBatch.length > 0) {
            // Buscar cuáles de esas derivadas NO tienen padre como fuente de stock
            const { data: padresFuente } = await supabase
                .from('publicaciones_externas')
                .select('external_item_id')
                .eq('marketplace_id', accountId)
                .eq('es_fuente_stock', true)
                .in('external_item_id', [...new Set(itemsPayload.filter((r: any) => r.id_publicacion_padre).map((r: any) => r.id_publicacion_padre))]);

            const padresConFuente = new Set((padresFuente || []).map((p: any) => p.external_item_id));

            // Derivadas cuyo padre NO es fuente de stock → promover
            const huerfanas = derivadasEnBatch.filter((itemId: string) => {
                const row = itemsPayload.find((r: any) => r.external_item_id === itemId && r.external_variation_id === '0');
                return row && !padresConFuente.has(row.id_publicacion_padre);
            });

            if (huerfanas.length > 0) {
                const { error: promoError } = await supabase
                    .from('publicaciones_externas')
                    .update({ es_fuente_stock: true })
                    .eq('marketplace_id', accountId)
                    .in('external_item_id', huerfanas)
                    .eq('external_variation_id', '0');

                if (promoError) {
                    logger.warn({ accountId, error: promoError.message }, 'Error promoviendo derivadas huérfanas a fuente de stock');
                } else {
                    logger.info({ accountId, count: huerfanas.length }, 'Derivadas huérfanas promovidas a fuente de stock');
                }
            }
        }
            // V20: recalcular par_item_id para los items de este batch que tengan id_producto_catalogo
            const syncedItemIds = [...new Set(itemsPayload.map((r: any) => r.external_item_id))];
            if (syncedItemIds.length > 0) {
                // par_item_id RPC
                const { error: parError } = await supabase.rpc('recalcular_par_item_id', {
                    p_account_id: accountId,
                    p_item_ids: syncedItemIds,
                });
                if (parError) {
                    logger.warn({ accountId, error: parError.message }, 'par_item_id RPC no disponible — se actualizará en el próximo sync completo');
                }
                // V22: catalog_count RPC
                const { error: ccError } = await supabase.rpc('recalcular_catalog_count', {
                    p_account_id: accountId,
                    p_item_ids: syncedItemIds,
                });
                if (ccError) {
                    logger.warn({ accountId, error: ccError.message }, 'catalog_count RPC no disponible');
                }
                // V23: associated_count RPC
                const { error: acError } = await supabase.rpc('recalcular_associated_count', {
                    p_account_id: accountId,
                    p_item_ids: syncedItemIds,
                });
                if (acError) {
                    logger.warn({ accountId, error: acError.message }, 'associated_count RPC no disponible');
                }
            }

            logger.info({ accountId, synced_count: itemsPayload.length }, 'Batch Fast Sync completado');
            return itemsPayload.length;
        } catch (error: any) {
            logger.error({ accountId, error: error.response?.data || error.message }, 'Error en syncCatalogBatchFast');
            return 0;
        }
    }


    // -------------------------------------------------------------------------
    // reconcileClosedItems — Detecta publicaciones en BD con status aparentemente
    // activo que MeLi ya cerró/desactivó. El sync normal no las detecta porque
    // getAccountItems solo devuelve items que MeLi indexa activamente.
    // Usa multiGET directo /items?ids=... que sí retorna items cerrados.
    //
    // Cuándo se llama:
    // - Como post-step del sync completo de catálogo
    // - Como job programado 1 vez/día (futuro)
    //
    // Costo: 1 request por cada 20 items con status activo en BD. Negligible.
    // -------------------------------------------------------------------------
    // V131: enriquecimiento decorativo bajo demanda (Ruta B).
    // La Ruta A (syncCatalogBatchFast) ya NO trae pictures/video_id/deal_ids/warranty/
    // initial_quantity/original_price/automatic_relist para aligerar el multiGET frecuente.
    // Esta función trae SOLO esos campos para un único ítem, cuando la UI abre la ficha.
    async enrichDecorativeFields(accountId: string, itemId: string): Promise<Record<string, any>> {
        const accessToken = await this.getAccessToken(accountId);
        const resp = await axios.get(
            `https://api.mercadolibre.com/items/${itemId}?attributes=id,original_price,automatic_relist,shipping,warranty,deal_ids,pictures,video_id,initial_quantity`,
            { headers: { Authorization: `Bearer ${accessToken}` } }
        );
        const item = resp.data;
        const updates: Record<string, any> = {
            original_price: item.original_price ?? null,
            automatic_relist: item.automatic_relist ?? false,
            local_pick_up: item.shipping?.local_pick_up ?? false,
            shipping_tags: item.shipping?.tags || [],
            shipping_dimensions: item.shipping?.dimensions || null,
            warranty: item.warranty || null,
            deal_ids: item.deal_ids || [],
            ...(Array.isArray(item.pictures) ? { pictures_count: item.pictures.length } : {}),
            video_id: item.video_id || null,
            initial_quantity: item.initial_quantity ?? null,
        };
        await supabase
            .from('publicaciones_externas')
            .update(updates)
            .eq('marketplace_id', accountId)
            .eq('external_item_id', itemId)
            .eq('external_variation_id', '0');
        return updates;
    }

    async reconcileClosedItems(accountId: string, offset: number = 0, limit?: number): Promise<{
        checked: number;
        updated: number;
        details: Array<{ item_id: string; old_status: string; new_status: string }>;
    }> {
        // 1. IDs de items que en BD aparecen activos (solo filas padre)
        const { data: bdActivos } = await supabase
            .from('publicaciones_externas')
            .select('external_item_id, status_externo')
            .eq('marketplace_id', accountId)
            .eq('external_variation_id', '0')
            .in('status_externo', ['active', 'paused', 'under_review'])
            .order('external_item_id')
            .range(offset, offset + (limit ?? 1000) - 1);

        if (!bdActivos || bdActivos.length === 0) {
            logger.info({ accountId }, 'reconcileClosedItems: sin items activos en BD, nada que verificar');
            return { checked: 0, updated: 0, details: [] };
        }

        const itemIds = bdActivos.map((r: any) => r.external_item_id);
        const bdStatusMap = new Map(bdActivos.map((r: any) => [r.external_item_id, r.status_externo]));
        const details: Array<{ item_id: string; old_status: string; new_status: string }> = [];
        let updated = 0;

        // Obtener token via el accessor existente del adapter
        const accessToken = await this.getAccessToken(accountId);
        const CHUNK = 20;

        for (let i = 0; i < itemIds.length; i += CHUNK) {
            const chunk = itemIds.slice(i, i + CHUNK);
            try {
                // MultiGET — MeLi retorna status real incluso de items cerrados
                const resp = await axios.get(
                    `https://api.mercadolibre.com/items?ids=${chunk.join(',')}&attributes=id,status,sub_status`,
                    { headers: { Authorization: `Bearer ${accessToken}` } }
                );

                // MeLi devuelve un array alineado con `chunk`. Los ítems borrados
                // vienen como {code: 404} (sin body.id), así que iteramos por índice
                // para mapear cada respuesta a su item_id original.
                const results = Array.isArray(resp.data) ? resp.data : [];
                for (let j = 0; j < chunk.length; j++) {
                    const itemId = chunk[j];
                    const res = results[j];
                    if (!res) continue;
                    const oldStatus = bdStatusMap.get(itemId) || 'unknown';

                    if (res.code === 200 && res.body) {
                        const meliStatus: string = res.body.status;
                        // Solo actualizar si MeLi reporta un estado terminal que difiere del de BD.
                        if (['closed', 'inactive'].includes(meliStatus) && oldStatus !== meliStatus) {
                            const { error } = await supabase
                                .from('publicaciones_externas')
                                .update({
                                    status_externo: meliStatus,
                                    sub_status: res.body.sub_status || [],
                                    actualizado_el: new Date().toISOString(),
                                })
                                .eq('marketplace_id', accountId)
                                .eq('external_item_id', itemId);

                            if (!error) {
                                details.push({ item_id: itemId, old_status: oldStatus, new_status: meliStatus });
                                updated++;
                            } else {
                                logger.warn({ accountId, itemId, error: error.message }, 'reconcileClosedItems: error al actualizar status');
                            }
                        }
                    } else if (res.code === 404) {
                        // Ítem borrado en MeLi (ya no existe). Marcar 'closed' + sub_status
                        // ['deleted'], consistente con el paso 1.4 de publish/route.ts.
                        const { error } = await supabase
                            .from('publicaciones_externas')
                            .update({
                                status_externo: 'closed',
                                sub_status: ['deleted'],
                                actualizado_el: new Date().toISOString(),
                            })
                            .eq('marketplace_id', accountId)
                            .eq('external_item_id', itemId);

                        if (!error) {
                            details.push({ item_id: itemId, old_status: oldStatus, new_status: 'deleted' });
                            updated++;
                        } else {
                            logger.warn({ accountId, itemId, error: error.message }, 'reconcileClosedItems: error al marcar ítem borrado');
                        }
                    }
                    // Otros códigos (500, 429, etc.) → no tocar (evitar falsos borrados).
                }
            } catch (err: any) {
                logger.warn({ accountId, chunk, error: err.message }, 'reconcileClosedItems: error en chunk multiGET');
            }
        }

        logger.info({ accountId, checked: itemIds.length, updated }, 'reconcileClosedItems completado');
        return { checked: itemIds.length, updated, details };
    }


    // -------------------------------------------------------------------------
    // V27 — enrichCatalogBatch: comisiones + visitas + descripciones (separado del sync)
    // Se llama desde /api/sync/enrich — NO desde syncCatalogBatchFast
    // -------------------------------------------------------------------------
    async enrichCatalogBatch(accountId: string, accessToken: string, itemIds: string[]): Promise<void> {
        const CONCURRENCY = 10;

        // -- Comisiones (paralelas, cacheadas por combinación) ----------------
        try {
            // Obtener datos necesarios para calcular comisión
            const { data: rows } = await supabase
                .from('publicaciones_externas')
                .select('external_item_id, category_id, listing_type_id, logistic_type, shipping_mode, precio_venta')
                .eq('marketplace_id', accountId)
                .in('external_item_id', itemIds)
                .in('external_variation_id', ['0']); // solo filas padre

            const commissionCache = new Map<string, { pct: number | null; amount: number | null; fixed_fee: number | null }>();

            // Extraer combinaciones únicas para minimizar llamadas a MeLi
            const uniqueCombos = [...new Map((rows || []).map((r: any) => {
                const priceBucket = Math.round((r.precio_venta || 0) / 100) * 100;
                const key = `${r.category_id}|${r.listing_type_id}|${r.logistic_type}|${priceBucket}`;
                return [key, r];
            })).values()];

            // Fetch paralelas en chunks de CONCURRENCY
            for (let i = 0; i < uniqueCombos.length; i += CONCURRENCY) {
                const chunk = uniqueCombos.slice(i, i + CONCURRENCY);
                await Promise.all(chunk.map(async (row: any) => {
                    const priceBucket = Math.round((row.precio_venta || 0) / 100) * 100;
                    const cacheKey = `${row.category_id}|${row.listing_type_id}|${row.logistic_type}|${priceBucket}`;
                    if (commissionCache.has(cacheKey)) return;
                    if (!row.category_id || !row.listing_type_id || !row.precio_venta) {
                        commissionCache.set(cacheKey, { pct: null, amount: null, fixed_fee: null });
                        return;
                    }
                    try {
                        const params = new URLSearchParams({
                            price: String(row.precio_venta),
                            category_id: row.category_id,
                            listing_type_id: row.listing_type_id,
                        });
                        if (row.logistic_type) params.set('logistic_type', row.logistic_type);
                        if (row.shipping_mode) params.set('shipping_mode', row.shipping_mode);
                        const feeResp = await axios.get(
                            `https://api.mercadolibre.com/sites/MLM/listing_prices?${params.toString()}`,
                            { headers: { Authorization: `Bearer ${accessToken}` } }
                        );
                        const raw = feeResp.data;
                        const feeData = Array.isArray(raw) ? raw[0] : raw;
                        const feeDetails = feeData?.sale_fee_details || {};
                        commissionCache.set(cacheKey, {
                            pct:       feeDetails.percentage_fee ?? null,
                            amount:    feeData?.sale_fee_amount ?? null,
                            fixed_fee: feeDetails.fixed_fee ?? null,
                        });
                    } catch {
                        commissionCache.set(cacheKey, { pct: null, amount: null, fixed_fee: null });
                    }
                }));
            }

            // Aplicar comisiones calculadas
            for (const row of (rows || [])) {
                const priceBucket = Math.round((row.precio_venta || 0) / 100) * 100;
                const cacheKey = `${row.category_id}|${row.listing_type_id}|${row.logistic_type}|${priceBucket}`;
                const fee = commissionCache.get(cacheKey);
                if (fee && (fee.pct != null || fee.amount != null || fee.fixed_fee != null)) {
                    await supabase
                        .from('publicaciones_externas')
                        .update({ comision_porcentaje: fee.pct, comision_monto: fee.amount })
                        .eq('marketplace_id', accountId)
                        .eq('external_item_id', row.external_item_id)
                        .eq('external_variation_id', '0');
                }
            }
            logger.debug({ accountId, items: itemIds.length }, 'V27: comisiones enriquecidas');
        } catch (feeErr: any) {
            logger.warn({ accountId, error: feeErr.message }, 'V27: error en enriquecimiento de comisiones');
        }

        // -- Visitas 30d (/items/{id}/visits/time_window?last=30&unit=day) ---
        try {
            for (let i = 0; i < itemIds.length; i += CONCURRENCY) {
                const chunk = itemIds.slice(i, i + CONCURRENCY);
                await Promise.all(chunk.map(async (itemId: string) => {
                    try {
                        const visitResp = await axios.get(
                            `https://api.mercadolibre.com/items/${itemId}/visits/time_window?last=30&unit=day`,
                            { headers: { Authorization: `Bearer ${accessToken}` } }
                        );
                        const totalVisits = visitResp.data?.total_visits ?? 0;
                        await supabase
                            .from('publicaciones_externas')
                            .update({ visits_30d: totalVisits, visits_updated_at: new Date().toISOString() })
                            .eq('marketplace_id', accountId)
                            .eq('external_item_id', itemId);
                    } catch { /* item fallido — continuar */ }
                }));
            }
            logger.debug({ accountId, items: itemIds.length }, 'V27: visitas 30d enriquecidas');
        } catch (visitErr: any) {
            logger.warn({ accountId, error: visitErr.message }, 'V27: error en enriquecimiento de visitas');
        }

        // -- Costo de envio (free shipping) ---
        try {
            const { data: mkp } = await supabase.from('marketplace_configs').select('settings').eq('id', accountId).single();
            const sellerId = mkp?.settings?.seller_id;
            
            if (sellerId) {
                const { data: pubRows } = await supabase
                    .from('publicaciones_externas')
                    .select('id, external_item_id, free_shipping')
                    .eq('marketplace_id', accountId)
                    .in('external_item_id', itemIds)
                    .in('external_variation_id', ['0']);

                const freeShippingMap = new Map<string, boolean>();
                const pubIdMap = new Map<string, string>();
                (pubRows || []).forEach(p => {
                    freeShippingMap.set(p.external_item_id, p.free_shipping === true);
                    pubIdMap.set(p.external_item_id, p.id);
                });

                for (let i = 0; i < itemIds.length; i += CONCURRENCY) {
                    const chunk = itemIds.slice(i, i + CONCURRENCY);
                    await Promise.all(chunk.map(async (itemId: string) => {
                        try {
                            const isFree = freeShippingMap.get(itemId) ?? false;
                            const queryParam = isFree ? '&free_shipping=true' : '';
                            const path = `/users/${sellerId}/shipping_options/free?item_id=${itemId}${queryParam}`;
                            const shipResp = await axios.get(
                                `https://api.mercadolibre.com${path}`,
                                { headers: { Authorization: `Bearer ${accessToken}` }, validateStatus: () => true }
                            );
                            const listCost = shipResp.data?.coverage?.all_country?.list_cost;
                            if (listCost != null) {
                                await supabase
                                    .from('publicaciones_externas')
                                    .update({ shipping_cost_monto: listCost })
                                    .eq('marketplace_id', accountId)
                                    .eq('external_item_id', itemId);

                                // Recalcular el precio para que el draft refleje el envío actualizado.
                                // Antes este recálculo no se disparaba tras el sync de envío, por lo que
                                // "Envío Real MeLi" quedaba en $0 en el draft (bug reportado).
                                const pubId = pubIdMap.get(itemId);
                                if (pubId) {
                                    try {
                                        await supabase.rpc('fn_recalcular_precio_publicacion', { p_publicacion_id: pubId });
                                    } catch (recalcErr: any) {
                                        logger.warn({ accountId, itemId, pubId, error: recalcErr?.message }, 'V31: fallo al recalcular precio tras actualizar envío');
                                    }
                                }
                            } else if (shipResp.status === 403) {
                                logger.error({ accountId, itemId, status: shipResp.status, error: shipResp.data }, 'V31: ML bloqueó la petición de envíos (403 PolicyAgent)');
                            } else if (shipResp.data?.error) {
                                logger.error({ accountId, itemId, error: shipResp.data.error }, 'V31: Error reportado por la API');
                            }
                        } catch (err: any) {
                            logger.error({ accountId, itemId, error: err.message }, 'V31: Fallo al obtener shipping_options/free');
                        }
                    }));
                }
                logger.debug({ accountId, items: itemIds.length }, 'V31: costos de envio enriquecidos');
            }
        } catch (shipErr: any) {
            logger.warn({ accountId, error: shipErr.message }, 'V31: error en enriquecimiento de envios');
        }

        // -- Descripciones (solo items sin descripción previa, máx 20) --------
        try {
            const { data: withoutDesc } = await supabase
                .from('publicaciones_externas')
                .select('external_item_id')
                .eq('marketplace_id', accountId)
                .in('external_item_id', itemIds)
                .is('description_plain', null)
                .limit(50); // V28: subido de 20 a 50 para cubrir más items por relay

            for (let i = 0; i < (withoutDesc || []).length; i += CONCURRENCY) {
                const chunk = (withoutDesc || []).slice(i, i + CONCURRENCY);
                await Promise.all(chunk.map(async (row: any) => {
                    try {
                        const descResp = await axios.get(
                            `https://api.mercadolibre.com/items/${row.external_item_id}/description`,
                            { headers: { Authorization: `Bearer ${accessToken}` } }
                        );
                        const plain = descResp.data?.plain_text?.slice(0, 4000) || '';
                        if (plain) {
                            await supabase
                                .from('publicaciones_externas')
                                .update({ description_plain: plain })
                                .eq('marketplace_id', accountId)
                                .eq('external_item_id', row.external_item_id);
                        }
                    } catch { /* item sin descripción — continuar */ }
                }));
            }
            logger.debug({ accountId }, 'V27: descripciones enriquecidas');
        } catch (descErr: any) {
            logger.warn({ accountId, error: descErr.message }, 'V27: error en enriquecimiento de descripciones');
        }

        // Punto 7: fix par_item_id — rellenar catálogos cuyo par_item_id es NULL
        // pero comparten id_producto_catalogo con una tradicional (67 casos históricos + nuevos)
        try {
            await supabase.rpc('fix_par_item_id_faltantes', { p_marketplace_id: accountId });
        } catch (parErr: any) {
            logger.warn({ accountId, error: parErr.message }, 'V27: fix par_item_id falló (no crítico)');
        }
    }

    async getRecentOrders(accountId: string, since: Date): Promise<any[]> {
        const accessToken = await this.getAccessToken(accountId);

        // 1. Obtener seller_id (igual que en getAccountItems)
        await checkRateLimit(accountId, this.capabilities.maxStockUpdateRate, 5);
        const meResp = await axios.get('https://api.mercadolibre.com/users/me', {
            headers: { Authorization: `Bearer ${accessToken}` }
        });
        const sellerId = meResp.data.id;

        const orders: any[] = [];
        let offset = 0;
        const limit = 50;

        // 2. Paginar /orders/search
        while (true) {
            await checkRateLimit(accountId, this.capabilities.maxStockUpdateRate, 5);
            const resp = await axios.get('https://api.mercadolibre.com/orders/search', {
                headers: { Authorization: `Bearer ${accessToken}` },
                params: {
                    seller: sellerId,
                    'order.status': 'paid',
                    'order.date_created.from': since.toISOString(),
                    sort: 'date_desc',
                    offset,
                    limit
                }
            });

            const results: any[] = resp.data.results || [];
            const total: number = resp.data.paging?.total || 0;

            orders.push(...results);
            offset += results.length;

            // MeLi limita a ~1000 órdenes por búsqueda; el parámetro 'since' acota el resultado
            if (results.length < limit || offset >= total) break;
        }

        logger.info({ accountId, count: orders.length, since: since.toISOString() }, 'getRecentOrders completado');
        return orders;
    }

    // -------------------------------------------------------------------------
    // PUBLICADOR — Métodos para crear publicaciones nuevas en MeLi
    // Agregados en v_publish_01
    // -------------------------------------------------------------------------

    /**
     * detectSellerModel — Verifica si la cuenta opera en modelo User Products (UP) o legacy.
     * Llama GET /users/me y busca el tag "user_product_seller".
     * Retorna: { model: 'up' | 'legacy', seller_id: number, tags: string[] }
     * El resultado debe guardarse en marketplace_configs para no repetir la consulta.
     */
    async detectSellerModel(accountId: string): Promise<{
        model: 'up' | 'legacy';
        seller_id: number;
        tags: string[];
        nickname: string;
    }> {
        let existingSettings: Record<string, any> = {};
        try {
            const { data: cfg } = await supabase
                .from('marketplace_configs')
                .select('settings')
                .eq('id', accountId)
                .single();
            if (cfg?.settings && typeof cfg.settings === 'object') {
                existingSettings = cfg.settings as Record<string, any>;
                if (
                    (existingSettings.seller_model === 'up' || existingSettings.seller_model === 'legacy') &&
                    existingSettings.seller_id
                ) {
                    return {
                        model: existingSettings.seller_model,
                        seller_id: Number(existingSettings.seller_id),
                        tags: Array.isArray(existingSettings.seller_tags) ? existingSettings.seller_tags : [],
                        nickname: existingSettings.seller_nickname || '',
                    };
                }
            }
        } catch {
            // Si falla la lectura de cache, caemos a GET /users/me
        }

        const accessToken = await this.getAccessToken(accountId);
        const resp = await axios.get('https://api.mercadolibre.com/users/me', {
            headers: { Authorization: `Bearer ${accessToken}` }
        });
        const tags: string[] = resp.data.tags || [];
        const isUP = tags.includes('user_product_seller');
        const model: 'up' | 'legacy' = isUP ? 'up' : 'legacy';
        const nickname: string = resp.data.nickname || '';

        try {
            await supabase
                .from('marketplace_configs')
                .update({
                    settings: {
                        ...existingSettings,
                        seller_model: model,
                        seller_tags: tags,
                        seller_nickname: nickname,
                        seller_id: String(resp.data.id),
                    },
                })
                .eq('id', accountId);
        } catch {
            // Persistencia de cache no bloqueante
        }

        logger.info(
            { accountId, seller_id: resp.data.id, model, tags },
            'detectSellerModel completado'
        );
        return {
            model,
            seller_id: resp.data.id,
            tags,
            nickname,
        };
    }

    /**
     * predictCategory — Sugiere una categoría de MeLi para un texto de búsqueda.
     * Llama GET /sites/MLM/domain-discovery/search?q={query}
     * Retorna el primer resultado: { category_id, domain_id, category_name }
     * El resultado se debe cachear en BD por categoría local para no repetir.
     */
    async predictCategory(accountId: string, query: string): Promise<{
        category_id: string;
        domain_id: string;
        category_name: string;
        candidates: { category_id: string; category_name: string; domain_id: string }[];
        raw: any[];
    }> {
        const accessToken = await this.getAccessToken(accountId);
        const encoded = encodeURIComponent(query.trim().slice(0, 100));
        const resp = await axios.get(
            `https://api.mercadolibre.com/sites/MLM/domain_discovery/search?q=${encoded}`,
            { headers: { Authorization: `Bearer ${accessToken}` } }
        );
        const results: any[] = resp.data || [];
        if (results.length === 0) {
            throw new Error(`predictCategory: MeLi no devolvió categorías para la query "${query}"`);
        }
        const top = results[0];
        logger.info(
            { accountId, query, category_id: top.category_id, domain_id: top.domain_id },
            'predictCategory: categoría sugerida por MeLi'
        );
        return {
            category_id: top.category_id,
            domain_id: top.domain_id,
            category_name: top.category_name || top.domain_name || '',
            candidates: results.slice(0, 10).map((r: any) => ({
                category_id: r.category_id,
                category_name: r.category_name || r.domain_name || '',
                domain_id: r.domain_id,
            })),
            raw: results,
        };
    }

    /**
     * getCategoryAttributes — Obtiene los atributos requeridos y opcionales de una categoría.
     * Llama GET /categories/{category_id}/attributes
     * Retorna listas separadas: required[], parent_pk[], child_pk[], optional[]
     * Cada atributo incluye id, name, type y valores permitidos si los tiene.
     */
    async getCategoryAttributes(accountId: string, categoryId: string): Promise<{
        required: any[];
        catalog_required: any[];
        parent_pk: any[];
        child_pk: any[];
        optional: any[];
        raw: any[];
    }> {
        const accessToken = await this.getAccessToken(accountId);
        const resp = await axios.get(
            `https://api.mercadolibre.com/categories/${categoryId}/attributes`,
            { headers: { Authorization: `Bearer ${accessToken}` } }
        );
        const raw: any[] = resp.data || [];

        const required         = raw.filter((a: any) => (a.tags || {}).required === true);
        const catalog_required = raw.filter((a: any) => (a.tags || {}).catalog_required === true);
        const parent_pk        = raw.filter((a: any) => (a.tags || {}).defines_picture === true
            || (a.tags || {}).is_identifier === true
            || a.id === 'BRAND' || a.id === 'MODEL');
        const child_pk         = raw.filter((a: any) =>
            (a.tags || {}).allow_variations === true &&
            !(a.tags || {}).defines_picture
        );
        const optional         = raw.filter((a: any) => !(a.tags || {}).required);

        logger.info(
            { accountId, categoryId, total: raw.length, required: required.length, catalog_required: catalog_required.length, parent_pk: parent_pk.length, child_pk: child_pk.length },
            'getCategoryAttributes completado'
        );
        return { required, catalog_required, parent_pk, child_pk, optional, raw };
    }

    /**
     * validateItem — Pre-vuelo de validación de un ítem sin crearlo.
     * POST /items/validate: 204 = válido; 400 = errores (cause[]).
     */
    async validateItem(accountId: string, itemBody: any): Promise<{ ok: boolean; errores?: Array<{ code?: string; message?: string }> }> {
        const accessToken = await this.getAccessToken(accountId);
        try {
            await axios.post('https://api.mercadolibre.com/items/validate', itemBody, {
                headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
            });
            return { ok: true };
        } catch (err: any) {
            const status = err.response?.status;
            const data = err.response?.data;
            const cause = data?.cause;
            if (status === 400 && Array.isArray(cause)) {
                // Filtrar avisos no bloqueantes de MeLi (ej. shipping.lost_me1_by_user: aviso de que la cuenta usa ME2 estándar y no ME1 fletes)
                const isNonBlocking = (c: any) => {
                    if (c?.type === 'warning') return true;
                    const code = String(c?.code || '').toLowerCase();
                    const msg = String(c?.message || '').toLowerCase();
                    if (code.includes('lost_me1') || msg.includes('lost_me1') || msg.includes('has not mode me1')) {
                        return true;
                    }
                    return false;
                };

                const blockingErrors = cause.filter((c: any) => !isNonBlocking(c));
                if (blockingErrors.length === 0) {
                    return { ok: true };
                }
                return {
                    ok: false,
                    errores: blockingErrors.map((c: any) => ({
                        code: c.code || c.type || 'validation_error',
                        message: c.message || JSON.stringify(c),
                    })),
                };
            }
            if (data?.message) {
                return {
                    ok: false,
                    errores: [{ code: data.error || 'error', message: data.message }],
                };
            }
            return {
                ok: false,
                errores: [{ code: 'validation_error', message: err.message || 'Error de validación desconocido' }],
            };
        }
    }

    /**
     * addCompatibilities — Escribe compatibilidades vehiculares de un ítem (autopartes).
     * POST /items/{id}/compatibilities o /user-products/{upId}/compatibilities.
     * Chunking automático respetando límites de MeLi:
     *   - products_families: máx. 10 por request (MeLi valida size between 0 and 10)
     *   - products: máx. 200 por request
     * Si un bloque de familias falla con HTTP 400, divide por modelo (y si persiste, 1 a 1)
     * para aislar incompatibilidades puntuales sin perder el resto.
     */
    async addCompatibilities(accountId: string, itemId: string, payload: any, userProductId?: string | null, categoryId?: string | null): Promise<any> {
        const accessToken = await this.getAccessToken(accountId);
        const endpoint = userProductId
            ? `https://api.mercadolibre.com/user-products/${userProductId}/compatibilities`
            : `https://api.mercadolibre.com/items/${itemId}/compatibilities`;
        const headers = { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' };
        const MAX_FAMILIES_CHUNK = 10;
        const MAX_PRODUCTS_CHUNK = 200;

        const baseMeta: any = {};
        if (userProductId) {
            if (payload?.domain_id) baseMeta.domain_id = payload.domain_id;
            if (categoryId) baseMeta.category_id = categoryId;
        }

        const rawProducts = Array.isArray(payload?.products)
            ? payload.products.map((p: any) => ({ creation_source: 'DEFAULT', ...p }))
            : [];
        const rawFamilies = Array.isArray(payload?.products_families)
            ? payload.products_families.map((f: any) => ({ creation_source: 'DEFAULT', ...f }))
            : [];

        const formatAxiosError = (err: any): string => {
            const data = err?.response?.data;
            if (data && typeof data === 'object') {
                return data.message ? `${data.message} (${JSON.stringify(data)})` : JSON.stringify(data);
            }
            return err?.message || String(err);
        };

        const extractModelGroupKey = (fam: any): string => {
            const attrs: any[] = Array.isArray(fam?.attributes) ? fam.attributes : [];
            const brand = attrs.find((a) => a?.id === 'BRAND');
            const model = attrs.find((a) => a?.id === 'CAR_AND_VAN_MODEL');
            const bKey = brand?.value_id ? String(brand.value_id) : String(brand?.value_name || '');
            const mKey = model?.value_id ? String(model.value_id) : String(model?.value_name || '');
            return `${bKey}||${mKey}`;
        };

        let totalCreated = 0;
        let lastData: any = {};
        let chunks = 0;
        let succeededChunks = 0;
        const warnings: string[] = [];

        const postBody = async (body: any) => {
            const resp = await axios.post(endpoint, body, { headers });
            chunks++;
            succeededChunks++;
            lastData = resp.data || {};
            if (typeof resp.data?.created_compatibilities_count === 'number') {
                totalCreated += resp.data.created_compatibilities_count;
            }
            return resp.data;
        };

        const BASE_COMPAT_ATTR_IDS = new Set(['BRAND', 'CAR_AND_VAN_MODEL', 'YEAR']);

        const postSingleFamilies = async (fams: any[], labelPrefix: string) => {
            for (const singleFam of fams) {
                const yr = (singleFam?.attributes || []).find((a: any) => a?.id === 'YEAR')?.value_name || '';
                try {
                    await postBody({ ...baseMeta, products_families: [singleFam] });
                } catch (sErr: any) {
                    const attrs: any[] = Array.isArray(singleFam?.attributes) ? singleFam.attributes : [];
                    const hasRefinedAttrs = attrs.some((a: any) => a?.id && !BASE_COMPAT_ATTR_IDS.has(a.id));
                    if (sErr?.response?.status === 400 && hasRefinedAttrs) {
                        // Respaldo de seguridad: si MeLi rechaza algún atributo secundario, reintentar 1 vez con la terna base + note
                        const baseFam = {
                            ...singleFam,
                            attributes: attrs.filter((a: any) => BASE_COMPAT_ATTR_IDS.has(a?.id)),
                        };
                        try {
                            await postBody({ ...baseMeta, products_families: [baseFam] });
                            warnings.push(
                                `${labelPrefix}${yr ? ` ${yr}` : ''}: se aplicó familia base (sin sub-atributos) tras 400: ${formatAxiosError(sErr)}`,
                            );
                            continue;
                        } catch (fbErr: any) {
                            warnings.push(`${labelPrefix}${yr ? ` ${yr}` : ''} (fallback base): ${formatAxiosError(fbErr)}`);
                            continue;
                        }
                    }
                    warnings.push(`${labelPrefix}${yr ? ` ${yr}` : ''}: ${formatAxiosError(sErr)}`);
                }
            }
        };

        const postFamilySlice = async (slice: any[], includeProducts?: any[]) => {
            const body: any = { ...baseMeta, products_families: slice };
            if (includeProducts && includeProducts.length > 0) {
                body.products = includeProducts;
            }
            try {
                await postBody(body);
            } catch (err: any) {
                const errDetail = formatAxiosError(err);
                if (err?.response?.status === 400 && slice.length > 1) {
                    if (includeProducts && includeProducts.length > 0) {
                        try {
                            await postBody({ ...baseMeta, products: includeProducts });
                        } catch (prodErr: any) {
                            warnings.push(`products(${includeProducts.length}): ${formatAxiosError(prodErr)}`);
                        }
                    }

                    const groups = new Map<string, any[]>();
                    for (const fam of slice) {
                        const gk = extractModelGroupKey(fam);
                        const list = groups.get(gk) || [];
                        list.push(fam);
                        groups.set(gk, list);
                    }

                    if (groups.size > 1) {
                        for (const [gk, groupSlice] of groups.entries()) {
                            try {
                                await postBody({ ...baseMeta, products_families: groupSlice });
                            } catch (gErr: any) {
                                if (gErr?.response?.status === 400 && groupSlice.length > 1) {
                                    await postSingleFamilies(groupSlice, `Modelo ${gk}`);
                                } else {
                                    warnings.push(`Modelo ${gk} (${groupSlice.length}): ${formatAxiosError(gErr)}`);
                                }
                            }
                        }
                        return;
                    }

                    const singleGk = extractModelGroupKey(slice[0]);
                    await postSingleFamilies(slice, `Modelo ${singleGk}`);
                    return;
                }
                warnings.push(`Bloque (${slice.length}): ${errDetail}`);
            }
        };

        if (rawFamilies.length > 0) {
            for (let i = 0; i < rawFamilies.length; i += MAX_FAMILIES_CHUNK) {
                const slice = rawFamilies.slice(i, i + MAX_FAMILIES_CHUNK);
                const includeProds = i === 0 && rawProducts.length > 0 && rawProducts.length <= MAX_PRODUCTS_CHUNK ? rawProducts : undefined;
                await postFamilySlice(slice, includeProds);
            }
        }

        if (rawProducts.length > MAX_PRODUCTS_CHUNK || (rawFamilies.length === 0 && rawProducts.length > 0)) {
            for (let i = 0; i < rawProducts.length; i += MAX_PRODUCTS_CHUNK) {
                const slice = rawProducts.slice(i, i + MAX_PRODUCTS_CHUNK);
                try {
                    await postBody({ ...baseMeta, products: slice });
                } catch (err: any) {
                    warnings.push(`products(${slice.length}): ${formatAxiosError(err)}`);
                }
            }
        }

        if (succeededChunks === 0 && (rawFamilies.length > 0 || rawProducts.length > 0)) {
            throw new Error(warnings[0] || 'Error enviando compatibilidades a MeLi');
        }

        return {
            ...lastData,
            created_compatibilities_count: totalCreated || lastData?.created_compatibilities_count || 0,
            chunks,
            warnings,
        };
    }

    /**
     * resolveCompatibilityFamilies — Sanitiza aplicaciones vehiculares, consulta cache persistente
     * (`meli_vehiculo_puente`) para `BRAND`/`CAR_AND_VAN_MODEL`/`YEAR`, y encadena `top_values`
     * en cascada para refinar cada familia con atributos específicos oficiales de MLM:
     * `CAR_AND_VAN_ENGINE`, `CAR_AND_VAN_BODY_TYPE`, `BODY_DOORS_NUMBER`,
     * `TRANSMISSION_CONTROL_TYPE`, `DRIVE_TYPE` y `note`.
     */
    async resolveCompatibilityFamilies(
        accountId: string,
        aplicaciones: any[],
    ): Promise<{
        products_families: any[];
        domain_id: string;
        stats?: {
            total_raw: number;
            sanitized: number;
            discarded: number;
            discarded_years: number;
            resolved_families: number;
            refined_families: number;
            refined_attributes_used: string[];
            disabled_secondary_attrs: string[];
            sample_families: string[];
            unresolved_models: string[];
            cache_hits: number;
            api_calls: number;
        };
    } | null> {
        if (!Array.isArray(aplicaciones) || aplicaciones.length === 0) return null;
        const DOMAIN = 'MLM-CARS_AND_VANS_FOR_COMPATIBILITIES';
        const MAX_FAMILIES = 1000;
        const MAX_SPEC_API_CALLS = 60;
        const MAX_BRANCHES_PER_YEAR = 6;
        const PRIMARY_TIMEOUT_MS = 8000;
        const SECONDARY_TIMEOUT_MS = 2500;
        const YEAR_CONCURRENCY = 4;
        const NEGATIVE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

        const { valid, discarded } = sanitizeDaiAplicaciones(aplicaciones);
        if (valid.length === 0) return null;

        const accessToken = await this.getAccessToken(accountId);

        let apiCalls = 0;
        let specApiCalls = 0;
        let cacheHits = 0;
        let discardedYears = 0;
        let refinedFamilies = 0;
        const refinedAttrsUsed = new Set<string>();
        const sampleFamilies: string[] = [];

        type SecondaryCompatAttrId =
            | 'CAR_AND_VAN_ENGINE'
            | 'CAR_AND_VAN_BODY_TYPE'
            | 'BODY_DOORS_NUMBER'
            | 'TRANSMISSION_CONTROL_TYPE'
            | 'DRIVE_TYPE';
        type AnyCompatAttrId = 'BRAND' | 'CAR_AND_VAN_MODEL' | 'YEAR' | SecondaryCompatAttrId;
        const SECONDARY_ATTR_IDS = new Set<string>([
            'CAR_AND_VAN_ENGINE',
            'CAR_AND_VAN_BODY_TYPE',
            'BODY_DOORS_NUMBER',
            'TRANSMISSION_CONTROL_TYPE',
            'DRIVE_TYPE',
        ]);
        const disabledSecondaryAttrs = new Set<SecondaryCompatAttrId>();
        const secondaryEmptyByModelAttr = new Map<string, number>();

        // Cache en memoria de la lista completa de top_values por (attrId, parentKey)
        const topValuesListCache = new Map<string, TopValueOption[]>();
        const brandResolvedCache = new Map<string, { id: string | null; name: string | null }>();
        const modelResolvedCache = new Map<string, { id: string | null; name: string | null }>();
        const yearResolvedCache = new Map<string, { id: string | null; name: string | null }>();
        const pendingDbUpserts = new Map<string, {
            domain_id: string;
            attr_id: 'BRAND' | 'CAR_AND_VAN_MODEL' | 'YEAR';
            parent_brand_id: string;
            parent_model_id: string;
            raw_key: string;
            meli_value_id: string | null;
            meli_value_name: string | null;
            verified_at: string;
        }>();

        const dbReadCache = async (
            attrId: 'BRAND' | 'CAR_AND_VAN_MODEL' | 'YEAR',
            parentBrandId: string,
            keys: string[],
            parentModelId: string = '',
        ): Promise<Map<string, { id: string | null; name: string | null }>> => {
            const out = new Map<string, { id: string | null; name: string | null }>();
            if (keys.length === 0) return out;
            try {
                const { data } = await supabase
                    .from('meli_vehiculo_puente')
                    .select('raw_key, meli_value_id, meli_value_name, verified_at')
                    .eq('domain_id', DOMAIN)
                    .eq('attr_id', attrId)
                    .eq('parent_brand_id', parentBrandId)
                    .eq('parent_model_id', parentModelId)
                    .in('raw_key', keys);
                const nowMs = Date.now();
                for (const row of data || []) {
                    const verifiedMs = row.verified_at ? new Date(row.verified_at).getTime() : 0;
                    // Si es cache negativo vencido (>7d), reintentar contra MeLi
                    if (!row.meli_value_id && nowMs - verifiedMs > NEGATIVE_TTL_MS) continue;
                    out.set(row.raw_key, {
                        id: row.meli_value_id ? String(row.meli_value_id) : null,
                        name: row.meli_value_name ? String(row.meli_value_name) : null,
                    });
                }
            } catch {
                // Fail-open si la tabla puente no estuviera disponible
            }
            return out;
        };

        const queueDbUpsert = (
            attrId: 'BRAND' | 'CAR_AND_VAN_MODEL' | 'YEAR',
            parentBrandId: string,
            rawKey: string,
            meliValueId: string | null,
            meliValueName: string | null,
            parentModelId: string = '',
        ) => {
            if (!rawKey) return;
            const k = `${attrId}||${parentBrandId}||${parentModelId}||${rawKey}`;
            pendingDbUpserts.set(k, {
                domain_id: DOMAIN,
                attr_id: attrId,
                parent_brand_id: parentBrandId,
                parent_model_id: parentModelId,
                raw_key: rawKey,
                meli_value_id: meliValueId,
                meli_value_name: meliValueName,
                verified_at: new Date().toISOString(),
            });
        };

        const fetchTopValuesList = async (
            attrId: AnyCompatAttrId,
            known: Array<{ id: string; value_id: string }>,
            parentKey: string,
            timeoutMs: number = PRIMARY_TIMEOUT_MS,
        ): Promise<TopValueOption[]> => {
            const cKey = `${attrId}||${parentKey}`;
            if (topValuesListCache.has(cKey)) return topValuesListCache.get(cKey)!;
            try {
                apiCalls++;
                const resp = await axios.post(
                    `https://api.mercadolibre.com/catalog_domains/${DOMAIN}/attributes/${attrId}/top_values`,
                    known.length ? { known_attributes: known } : {},
                    { headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' }, timeout: timeoutMs },
                );
                const list = (Array.isArray(resp.data) ? resp.data : [])
                    .filter((v: any) => v?.id && v?.name)
                    .map((v: any) => ({ id: String(v.id), name: String(v.name) }));
                topValuesListCache.set(cKey, list);
                return list;
            } catch {
                // Circuit breaker: si un atributo secundario falla o hace timeout, no reintentar en años restantes
                if (SECONDARY_ATTR_IDS.has(attrId)) {
                    disabledSecondaryAttrs.add(attrId as SecondaryCompatAttrId);
                }
                topValuesListCache.set(cKey, []);
                return [];
            }
        };

        const matchCandidatesInList = (
            list: Array<{ id: string; name: string }>,
            candidates: string[],
        ): { id: string; name: string; matchedCandidate: string } | null => {
            if (list.length === 0) return null;
            // Pasada 1: coincidencia exacta normalizada (sin acentos, lowercase)
            for (const cand of candidates) {
                const target = normalizeVehicleKey(cand);
                if (!target) continue;
                const hit = list.find((v) => normalizeVehicleKey(v.name) === target);
                if (hit) return { ...hit, matchedCandidate: cand };
            }
            // Pasada 2: coincidencia laxa (sin guiones ni espacios: MERCEDES-BENZ vs MERCEDES BENZ, CR-V vs CRV)
            for (const cand of candidates) {
                const target = normalizeLooseMatch(cand);
                if (!target) continue;
                const hit = list.find((v) => normalizeLooseMatch(v.name) === target);
                if (hit) return { ...hit, matchedCandidate: cand };
            }
            return null;
        };

        // Pre-cargar marcas conocidas desde meli_vehiculo_puente en 1 sola query
        const allBrandKeys = Array.from(
            new Set(valid.flatMap((v) => v.brandCandidates.map((c) => normalizeVehicleKey(c))).filter(Boolean)),
        );
        const brandDbHits = await dbReadCache('BRAND', '', allBrandKeys);

        const families: any[] = [];
        const seen = new Set<string>();
        const unresolvedModels: string[] = [];

        for (const app of valid) {
            const brandCandKeys = app.brandCandidates.map((c) => normalizeVehicleKey(c)).filter(Boolean);
            let brandHit: { id: string | null; name: string | null } | undefined =
                brandResolvedCache.get(app.brandKey);

            if (!brandHit) {
                // Buscar en el batch precargado de BD
                for (const bk of brandCandKeys) {
                    const hit = brandDbHits.get(bk);
                    if (hit && hit.id) {
                        brandHit = hit;
                        cacheHits++;
                        break;
                    }
                }
                if (!brandHit) {
                    // Si todos los candidatos estaban cacheados como negativos, respetarlo
                    const allNegative = brandCandKeys.length > 0 && brandCandKeys.every((bk) => brandDbHits.has(bk));
                    if (allNegative) {
                        brandHit = { id: null, name: null };
                        cacheHits++;
                    }
                }
                if (!brandHit) {
                    const brandList = await fetchTopValuesList('BRAND', [], '');
                    const matched = matchCandidatesInList(brandList, app.brandCandidates);
                    if (matched) {
                        brandHit = { id: matched.id, name: matched.name };
                        queueDbUpsert('BRAND', '', normalizeVehicleKey(matched.matchedCandidate), matched.id, matched.name);
                        if (app.brandKey !== normalizeVehicleKey(matched.matchedCandidate)) {
                            queueDbUpsert('BRAND', '', app.brandKey, matched.id, matched.name);
                        }
                    } else {
                        brandHit = { id: null, name: null };
                        if (brandList.length > 0) {
                            queueDbUpsert('BRAND', '', app.brandKey, null, null);
                        }
                    }
                }
                brandResolvedCache.set(app.brandKey, brandHit);
            }

            if (!brandHit?.id) {
                unresolvedModels.push(`${app.rawBrand} | ${app.rawModel} (sin marca MeLi)`);
                continue;
            }
            const brandId = brandHit.id;

            const modelMemKey = `${brandId}||${app.modelKey}`;
            let modelHit = modelResolvedCache.get(modelMemKey);
            if (!modelHit) {
                const modelCandKeys = app.modelCandidates.map((c) => normalizeVehicleKey(c)).filter(Boolean);
                const modelDbHits = await dbReadCache('CAR_AND_VAN_MODEL', brandId, modelCandKeys);

                for (const mk of modelCandKeys) {
                    const hit = modelDbHits.get(mk);
                    if (hit && hit.id) {
                        modelHit = hit;
                        cacheHits++;
                        break;
                    }
                }
                if (!modelHit) {
                    const allNegative = modelCandKeys.length > 0 && modelCandKeys.every((mk) => modelDbHits.has(mk));
                    if (allNegative) {
                        modelHit = { id: null, name: null };
                        cacheHits++;
                    }
                }
                if (!modelHit) {
                    const modelList = await fetchTopValuesList(
                        'CAR_AND_VAN_MODEL',
                        [{ id: 'BRAND', value_id: brandId }],
                        brandId,
                    );
                    const matched = matchCandidatesInList(modelList, app.modelCandidates);
                    if (matched) {
                        modelHit = { id: matched.id, name: matched.name };
                        queueDbUpsert('CAR_AND_VAN_MODEL', brandId, normalizeVehicleKey(matched.matchedCandidate), matched.id, matched.name);
                        if (app.modelKey !== normalizeVehicleKey(matched.matchedCandidate)) {
                            queueDbUpsert('CAR_AND_VAN_MODEL', brandId, app.modelKey, matched.id, matched.name);
                        }
                    } else {
                        modelHit = { id: null, name: null };
                        if (modelList.length > 0) {
                            queueDbUpsert('CAR_AND_VAN_MODEL', brandId, app.modelKey, null, null);
                        }
                    }
                }
                modelResolvedCache.set(modelMemKey, modelHit);
            }

            // Regla crítica anti-regresión: NUNCA emitir value_name crudo si falta brandId o modelId
            if (!modelHit?.id) {
                unresolvedModels.push(`${app.rawBrand} | ${app.rawModel}`);
                continue;
            }
            const modelId = modelHit.id;

            // Validar YEAR contra meli_vehiculo_puente + top_values('YEAR', [BRAND, MODEL])
            const uncachedYears = app.years
                .map((y) => String(y))
                .filter((yk) => !yearResolvedCache.has(`${brandId}||${modelId}||${yk}`));

            if (uncachedYears.length > 0) {
                const yearDbHits = await dbReadCache('YEAR', brandId, uncachedYears, modelId);
                const missingAfterDb: string[] = [];

                for (const yk of uncachedYears) {
                    const dbHit = yearDbHits.get(yk);
                    if (dbHit) {
                        yearResolvedCache.set(`${brandId}||${modelId}||${yk}`, dbHit);
                        cacheHits++;
                    } else {
                        missingAfterDb.push(yk);
                    }
                }

                if (missingAfterDb.length > 0) {
                    const yearList = await fetchTopValuesList(
                        'YEAR',
                        [
                            { id: 'BRAND', value_id: brandId },
                            { id: 'CAR_AND_VAN_MODEL', value_id: modelId },
                        ],
                        `${brandId}||${modelId}`,
                    );

                    if (yearList.length > 0) {
                        for (const yk of missingAfterDb) {
                            const hit = yearList.find((v) => v.name.trim() === yk);
                            if (hit) {
                                yearResolvedCache.set(`${brandId}||${modelId}||${yk}`, { id: hit.id, name: hit.name });
                                queueDbUpsert('YEAR', brandId, yk, hit.id, hit.name, modelId);
                            } else {
                                yearResolvedCache.set(`${brandId}||${modelId}||${yk}`, { id: null, name: null });
                                queueDbUpsert('YEAR', brandId, yk, null, null, modelId);
                            }
                        }
                    } else {
                        // Error transitorio o lista vacía en MeLi: passthrough en memoria sin cache negativo
                        for (const yk of missingAfterDb) {
                            yearResolvedCache.set(`${brandId}||${modelId}||${yk}`, { id: '__PASSTHROUGH__', name: yk });
                        }
                    }
                }
            }

            const refinementSteps: Array<{
                attrId: SecondaryCompatAttrId;
                shouldRun: boolean;
                matcher: (list: TopValueOption[]) => TopValueOption[];
            }> = [
                {
                    attrId: 'CAR_AND_VAN_ENGINE',
                    shouldRun: Boolean(app.engineDisplacement),
                    matcher: (list) => matchEngineTopValues(list, app),
                },
                {
                    attrId: 'CAR_AND_VAN_BODY_TYPE',
                    shouldRun: app.bodyTypeCandidates.length > 0,
                    matcher: (list) => matchBodyTypeTopValues(list, app.bodyTypeCandidates),
                },
                {
                    attrId: 'BODY_DOORS_NUMBER',
                    shouldRun: Boolean(app.doorsNumber),
                    matcher: (list) => matchDoorsTopValues(list, app.doorsNumber),
                },
                {
                    attrId: 'TRANSMISSION_CONTROL_TYPE',
                    shouldRun: Boolean(app.transmissionHint),
                    matcher: (list) => matchTransmissionTopValues(list, app.transmissionHint),
                },
                {
                    attrId: 'DRIVE_TYPE',
                    shouldRun: Boolean(app.driveTypeHint),
                    matcher: (list) => matchDriveTypeTopValues(list, app.driveTypeHint),
                },
            ];

            const validYears: number[] = [];
            for (const y of app.years) {
                const yKey = String(y);
                const yHit = yearResolvedCache.get(`${brandId}||${modelId}||${yKey}`);
                if (yHit && yHit.id === null) {
                    discardedYears++;
                    continue;
                }
                validYears.push(y);
            }

            const resolveYearFamilies = async (
                y: number,
            ): Promise<Array<{ attrs: any[]; labels: string[]; refined: boolean }>> => {
                const yKey = String(y);
                const yHit = yearResolvedCache.get(`${brandId}||${modelId}||${yKey}`);
                const yearAttr = yHit?.id && yHit.id !== '__PASSTHROUGH__'
                    ? { id: 'YEAR', value_id: yHit.id, value_name: yHit.name || yKey }
                    : { id: 'YEAR', value_name: yKey };

                const baseLabel = `${brandHit.name || app.rawBrand} ${modelHit.name || app.rawModel} ${yHit?.name || yKey}`;
                const baseAttrs: any[] = [
                    { id: 'BRAND', value_id: brandId },
                    { id: 'CAR_AND_VAN_MODEL', value_id: modelId },
                    yearAttr,
                ];
                // Conserva YEAR en known_attributes para 100% precisión por generación/año
                const known = baseAttrs
                    .filter((a: any) => a?.id && a?.value_id && a.value_id !== '__PASSTHROUGH__')
                    .map((a: any) => ({ id: String(a.id), value_id: String(a.value_id) }));
                const parentKey = known
                    .map((k) => `${k.id}=${k.value_id}`)
                    .sort()
                    .join('&');

                const activeSteps = refinementSteps.filter((step) => {
                    if (!step.shouldRun) return false;
                    if (disabledSecondaryAttrs.has(step.attrId)) return false;
                    const emptyKey = `${brandId}||${modelId}||${step.attrId}`;
                    if ((secondaryEmptyByModelAttr.get(emptyKey) ?? 0) >= 2) return false;
                    return true;
                });

                const stepMatches = await Promise.all(
                    activeSteps.map(async (step) => {
                        const cKey = `${step.attrId}||${parentKey}`;
                        let list: TopValueOption[] = [];
                        if (topValuesListCache.has(cKey)) {
                            list = topValuesListCache.get(cKey)!;
                        } else if (specApiCalls < MAX_SPEC_API_CALLS && !disabledSecondaryAttrs.has(step.attrId)) {
                            specApiCalls++;
                            list = await fetchTopValuesList(step.attrId, known, parentKey, SECONDARY_TIMEOUT_MS);
                            if (list.length === 0 && !disabledSecondaryAttrs.has(step.attrId)) {
                                const emptyKey = `${brandId}||${modelId}||${step.attrId}`;
                                secondaryEmptyByModelAttr.set(emptyKey, (secondaryEmptyByModelAttr.get(emptyKey) ?? 0) + 1);
                            }
                        }
                        const matched = list.length > 0 ? step.matcher(list) : [];
                        return { attrId: step.attrId, matched };
                    }),
                );

                let branches: Array<{ attrs: any[]; labels: string[]; refined: boolean }> = [
                    { attrs: baseAttrs, labels: [baseLabel], refined: false },
                ];

                for (const { attrId, matched } of stepMatches) {
                    if (matched.length === 0) continue;
                    refinedAttrsUsed.add(attrId);
                    const nextBranches: Array<{ attrs: any[]; labels: string[]; refined: boolean }> = [];
                    for (const br of branches) {
                        for (const m of matched) {
                            if (nextBranches.length >= MAX_BRANCHES_PER_YEAR) break;
                            nextBranches.push({
                                attrs: [...br.attrs, { id: attrId, value_id: m.id }],
                                labels: [...br.labels, m.name],
                                refined: true,
                            });
                        }
                        if (nextBranches.length >= MAX_BRANCHES_PER_YEAR) break;
                    }
                    if (nextBranches.length > 0) {
                        branches = nextBranches;
                    }
                }
                return branches;
            };

            // Sonda en el primer año primero (si un secundario falla o hace timeout, el circuit breaker corta en <=2.5s)
            const branchesByYear = new Map<number, Array<{ attrs: any[]; labels: string[]; refined: boolean }>>();
            if (validYears.length > 0) {
                branchesByYear.set(validYears[0], await resolveYearFamilies(validYears[0]));
                const restYears = validYears.slice(1);
                for (let i = 0; i < restYears.length; i += YEAR_CONCURRENCY) {
                    const wave = restYears.slice(i, i + YEAR_CONCURRENCY);
                    const waveResults = await Promise.all(wave.map((yr) => resolveYearFamilies(yr)));
                    wave.forEach((yr, idx) => {
                        branchesByYear.set(yr, waveResults[idx]);
                    });
                }
            }

            // Emitir en orden determinista de año
            for (const y of validYears) {
                const branches = branchesByYear.get(y) || [];
                for (const br of branches) {
                    const sig = br.attrs
                        .map((a: any) => `${a.id}=${a.value_id ?? a.value_name ?? ''}`)
                        .sort()
                        .join('|');
                    if (seen.has(sig)) continue;
                    seen.add(sig);

                    families.push({
                        domain_id: DOMAIN,
                        attributes: br.attrs,
                        ...(app.note ? { note: app.note } : {}),
                    });
                    if (br.refined) refinedFamilies++;
                    if (sampleFamilies.length < 10) {
                        sampleFamilies.push(br.labels.join(' · '));
                    }
                    if (families.length >= MAX_FAMILIES) break;
                }
                if (families.length >= MAX_FAMILIES) break;
            }
            if (families.length >= MAX_FAMILIES) break;
        }

        // Persistir cache puente en lote (best-effort)
        if (pendingDbUpserts.size > 0) {
            try {
                await supabase
                    .from('meli_vehiculo_puente')
                    .upsert(Array.from(pendingDbUpserts.values()), {
                        onConflict: 'domain_id,attr_id,parent_brand_id,parent_model_id,raw_key',
                    });
            } catch {
                // No bloquear publicación por fallo en escritura de cache
            }
        }

        return families.length > 0
            ? {
                  products_families: families,
                  domain_id: DOMAIN,
                  stats: {
                      total_raw: aplicaciones.length,
                      sanitized: valid.length,
                      discarded: discarded.length,
                      discarded_years: discardedYears,
                      resolved_families: families.length,
                      refined_families: refinedFamilies,
                      refined_attributes_used: Array.from(refinedAttrsUsed),
                      disabled_secondary_attrs: Array.from(disabledSecondaryAttrs),
                      sample_families: sampleFamilies,
                      unresolved_models: Array.from(new Set(unresolvedModels)).slice(0, 25),
                      cache_hits: cacheHits,
                      api_calls: apiCalls,
                  },
              }
            : null;
    }

    /**
     * createItem — Crea una publicación nueva en MeLi.
     * Soporta modelo User Products (UP): family_name, sin title, sin variations[].
     * Soporta modelo legacy: title, con variations[] si aplica.
     * El caller debe construir el body correcto y pasarlo completo.
     * Retorna la respuesta completa de MeLi: item_id, user_product_id, permalink, title generado, etc.
     */
    async createItem(accountId: string, itemBody: {
        // Modelo UP (obligatorio si model='up')
        family_name?: string;
        // Modelo legacy (obligatorio si model='legacy')
        title?: string;
        // Campos comunes obligatorios
        category_id: string;
        price: number;
        currency_id: string;
        available_quantity: number;
        buying_mode: string;
        listing_type_id: string;
        sale_terms: Array<{ id: string; value_name: string }>;
        pictures: Array<{ source: string }>;
        attributes: Array<{ id: string; value_name?: string; value_id?: string; value_struct?: { number: number; unit: string } }>;
        // Opcionales
        condition?: string;
        shipping?: any;
        channels?: string[];
        user_product_id?: string;
        family_id?: number | string;
        seller_custom_field?: string;
    }): Promise<{
        item_id: string;
        user_product_id: string | null;
        family_id: string | null;
        permalink: string;
        title: string;
        status: string;
        raw: any;
    }> {
        const accessToken = await this.getAccessToken(accountId);

        // Nunca enviar title en modelo UP — MeLi lo genera
        // Nunca enviar variations[] — en UP cada variante es un POST separado
        const body = { ...itemBody };

        logger.info(
            { accountId, family_name: body.family_name, title: body.title, category_id: body.category_id, price: body.price },
            'createItem: iniciando POST /items'
        );

        let respData: any;
        try {
            const resp = await axios.post(
                'https://api.mercadolibre.com/items',
                body,
                { headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' } }
            );
            respData = resp.data;
        } catch (err: any) {
            const meliError = err.response?.data;
            logger.error({ accountId, meliError, statusCode: err.response?.status }, 'createItem: MeLi rechazó el POST /items');
            // Re-lanzar con el cuerpo de error de MeLi visible
            throw new Error(
                `MeLi POST /items falló [${err.response?.status}]: ${JSON.stringify(meliError)}`
            );
        }

        logger.info(
            {
                accountId,
                item_id: respData.id,
                user_product_id: respData.user_product_id,
                title: respData.title,
                status: respData.status,
            },
            'createItem: publicación creada exitosamente en MeLi'
        );

        return {
            item_id: respData.id,
            user_product_id: respData.user_product_id || null,
            family_id: respData.family_id || null,
            permalink: respData.permalink || '',
            title: respData.title || '',
            status: respData.status || '',
            raw: respData,
        };
    }

    /**
     * validateItemDetailed — Ejecuta POST /items/validate en MeLi con detalle completo (solo lectura, sin publicar).
     */
    async validateItemDetailed(accountId: string, itemBody: Record<string, any>): Promise<{
        valid: boolean;
        status: number;
        data?: any;
        error?: any;
    }> {
        const accessToken = await this.getAccessToken(accountId);
        try {
            const resp = await axios.post(
                'https://api.mercadolibre.com/items/validate',
                itemBody,
                { headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' } }
            );
            return { valid: true, status: resp.status, data: resp.data };
        } catch (err: any) {
            return {
                valid: false,
                status: err.response?.status || 500,
                error: err.response?.data || err.message,
            };
        }
    }

    /**
     * uploadPicture — Sube una imagen (buffer) a MeLi y devuelve su picture_id.
     * POST /pictures/items/upload (multipart). Evita el estado 'paused' con
     * sub_status 'picture_download_pending' que ocurre al publicar con {source: url}.
     */
    async uploadPicture(accountId: string, imageBuffer: Buffer, contentType: string): Promise<string> {
        const accessToken = await this.getAccessToken(accountId);
        const ext = contentType?.includes('png') ? 'png' : 'jpg';
        const filename = `imagen.${ext}`;
        const boundary = `----autofichaje${Date.now()}${Math.floor(Math.random() * 1e6)}`;
        const head = Buffer.from(
            `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${contentType || 'image/jpeg'}\r\n\r\n`,
            'utf8',
        );
        const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
        const body = Buffer.concat([head, imageBuffer, tail]);
        const resp = await axios.post(
            'https://api.mercadolibre.com/pictures/items/upload',
            body,
            {
                headers: {
                    Authorization: `Bearer ${accessToken}`,
                    'Content-Type': `multipart/form-data; boundary=${boundary}`,
                    'Content-Length': body.length,
                },
                maxContentLength: Infinity,
                maxBodyLength: Infinity,
                timeout: 30000,
            },
        );
        const id: string = resp.data?.id || '';
        if (!id) throw new Error('uploadPicture: MeLi no devolvió picture id');
        logger.info({ accountId, pictureId: id }, 'uploadPicture: imagen subida a MeLi');
        return id;
    }

    /**
     * uploadPicturesFromUrls — Descarga cada URL y la sube a MeLi. Devuelve solo
     * los picture_id que se lograron subir; los fallos individuales se omiten.
     */
    async uploadPicturesFromUrls(accountId: string, urls: string[]): Promise<string[]> {
        const ids: string[] = [];
        for (const url of urls) {
            try {
                const dl = await axios.get(url, {
                    responseType: 'arraybuffer',
                    timeout: 20000,
                    maxContentLength: 10 * 1024 * 1024,
                });
                const buf = Buffer.from(dl.data);
                const contentType = (dl.headers?.['content-type'] as string) || 'image/jpeg';
                const id = await this.uploadPicture(accountId, buf, contentType);
                if (id) ids.push(id);
            } catch (err: any) {
                logger.warn({ accountId, url, error: err.message }, 'uploadPicturesFromUrls: imagen no subida');
            }
        }
        return ids;
    }

    /**
     * optinCatalogListing — Crea una publicación de CATÁLOGO vinculada a una
     * publicación tradicional (marketplace) existente vía "optin".
     * Endpoint oficial: POST /items/catalog_listings
     * Ref: https://developers.mercadolibre.com.uy/en_us/catalog-listing#Optin-from-a-traditional-publication
     */
    async optinCatalogListing(accountId: string, body: {
        item_id: string;
        catalog_product_id: string;
        variation_id?: number;
    }): Promise<{
        item_id: string;
        permalink: string;
        title: string;
        status: string;
        item_relations: Array<{ id: string; variation_id: number | null; stock_relation: number }>;
        raw: any;
    }> {
        const accessToken = await this.getAccessToken(accountId);
        logger.info(
            { accountId, item_id: body.item_id, catalog_product_id: body.catalog_product_id },
            'optinCatalogListing: iniciando POST /items/catalog_listings'
        );
        let respData: any;
        try {
            const resp = await axios.post(
                'https://api.mercadolibre.com/items/catalog_listings',
                body,
                { headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' } }
            );
            respData = resp.data;
        } catch (err: any) {
            const meliError = err.response?.data;
            logger.error(
                { accountId, meliError, statusCode: err.response?.status },
                'optinCatalogListing: MeLi rechazó el POST /items/catalog_listings'
            );
            throw new Error(
                `MeLi POST /items/catalog_listings falló [${err.response?.status}]: ${JSON.stringify(meliError)}`
            );
        }
        logger.info(
            { accountId, item_id: respData.id, title: respData.title, status: respData.status },
            'optinCatalogListing: catálogo creado y vinculado exitosamente'
        );
        return {
            item_id: respData.id,
            permalink: respData.permalink || '',
            title: respData.title || '',
            status: respData.status || '',
            item_relations: respData.item_relations || [],
            raw: respData,
        };
    }

    /**
     * getItem — Obtiene un item completo de MeLi (propietario).
     * GET /items/{item_id} con include_attributes=all para traer también
     * family_name (UP), seller_custom_field y attributes[] completos.
     * Usado por "nueva condición de venta" para derivar un 2º ítem del existente.
     */
    async getItem(accountId: string, itemId: string): Promise<any> {
        const accessToken = await this.getAccessToken(accountId);
        const resp = await axios.get(
            `https://api.mercadolibre.com/items/${itemId}?include_attributes=all`,
            { headers: { Authorization: `Bearer ${accessToken}` } },
        );
        logger.info({ accountId, itemId, status: resp.data?.status }, 'getItem completado');
        return resp.data;
    }

    /**
     * updateItem — Actualiza un item existente en MeLi.
     * PUT /items/{item_id} con el body de campos a modificar (title/family_name,
     * attributes, dimensions de envío, pictures, etc.).
     * Usado por "mejorar publicación existente".
     */
    async updateItem(accountId: string, itemId: string, body: any): Promise<any> {
        const accessToken = await this.getAccessToken(accountId);
        try {
            const resp = await axios.put(
                `https://api.mercadolibre.com/items/${itemId}`,
                body,
                { headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' } }
            );
            logger.info({ accountId, itemId, status: resp.data?.status }, 'updateItem completado');
            return resp.data;
        } catch (err: any) {
            const meliError = err.response?.data;
            logger.error({ accountId, itemId, meliError, statusCode: err.response?.status }, 'updateItem: MeLi rechazó el PUT /items');
            throw new Error(`MeLi PUT /items/${itemId} falló [${err.response?.status}]: ${JSON.stringify(meliError)}`);
        }
    }

    /**
     * getCatalogProduct — Obtiene la ficha de un producto del catálogo de MeLi.
     * GET /products/{catalog_product_id}. Devuelve name, attributes[] y pictures[].
     * Usado por "mejorar publicación" como fuente de última instancia.
     */
    async getCatalogProduct(accountId: string, catalogProductId: string): Promise<any | null> {
        const accessToken = await this.getAccessToken(accountId);
        try {
            const resp = await axios.get(
                `https://api.mercadolibre.com/products/${catalogProductId}`,
                { headers: { Authorization: `Bearer ${accessToken}` } },
            );
            return resp.data;
        } catch (err: any) {
            logger.warn({ accountId, catalogProductId, error: err.response?.data || err.message }, 'getCatalogProduct falló');
            return null;
        }
    }

    /**
     * getDescription — Devuelve la descripción en texto plano de un item.
     * GET /items/{item_id}/description
     */
    async getDescription(accountId: string, itemId: string): Promise<string> {
        const accessToken = await this.getAccessToken(accountId);
        try {
            const resp = await axios.get(
                `https://api.mercadolibre.com/items/${itemId}/description`,
                { headers: { Authorization: `Bearer ${accessToken}` } }
            );
            return resp.data?.plain_text || '';
        } catch {
            return '';
        }
    }

    /**
     * getItemStatus — Consulta si un item existe y su estado real en MeLi.
     * GET /items/{item_id}. Distingue 404 (eliminado) de otros errores.
     * Usado por la reconciliación de vitrinas enlazadas para detectar "fantasmas".
     */
    async getItemStatus(accountId: string, itemId: string): Promise<{ exists: boolean; status: string }> {
        const accessToken = await this.getAccessToken(accountId);
        try {
            const resp = await axios.get(
                `https://api.mercadolibre.com/items/${itemId}`,
                { headers: { Authorization: `Bearer ${accessToken}` } }
            );
            return { exists: true, status: resp.data?.status || 'unknown' };
        } catch (err: any) {
            if (err.response?.status === 404) return { exists: false, status: 'deleted' };
            throw err; // 401/429/red → re-lanzar para que el caller lo maneje
        }
    }

    /**
     * addDescription — Agrega descripción en texto plano a un item ya creado.
     * Llama POST /items/{item_id}/description
     * Debe llamarse DESPUÉS de createItem. No es posible incluirla en el POST inicial.
     */
    async addDescription(accountId: string, itemId: string, plainText: string): Promise<{
        item_id: string;
        ok: boolean;
        raw: any;
    }> {
        const accessToken = await this.getAccessToken(accountId);
        const text = plainText.trim().slice(0, 50000); // límite de MeLi

        logger.info({ accountId, itemId, length: text.length }, 'addDescription: iniciando POST /items/{id}/description');

        let respData: any;
        try {
            const resp = await axios.post(
                `https://api.mercadolibre.com/items/${itemId}/description`,
                { plain_text: text },
                { headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' } }
            );
            respData = resp.data;
        } catch (err: any) {
            const meliError = err.response?.data;
            logger.error({ accountId, itemId, meliError }, 'addDescription: MeLi rechazó el POST description');
            throw new Error(
                `MeLi POST /items/${itemId}/description falló [${err.response?.status}]: ${JSON.stringify(meliError)}`
            );
        }

        logger.info({ accountId, itemId }, 'addDescription: descripción agregada exitosamente');
        return { item_id: itemId, ok: true, raw: respData };
    }

    /**
     * updateDescription — Actualiza la descripción EXISTENTE de un item.
     * PUT /items/{id}/description. MeLi exige PUT cuando ya hay descripción
     * (POST devuelve item.description.invalid "use PUT instead").
     */
    async updateDescription(accountId: string, itemId: string, plainText: string): Promise<{
        item_id: string;
        ok: boolean;
        raw: any;
    }> {
        const accessToken = await this.getAccessToken(accountId);
        const text = plainText.trim().slice(0, 50000); // límite de MeLi

        let respData: any;
        try {
            const resp = await axios.put(
                `https://api.mercadolibre.com/items/${itemId}/description`,
                { plain_text: text },
                { headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' } }
            );
            respData = resp.data;
        } catch (err: any) {
            const meliError = err.response?.data;
            logger.error({ accountId, itemId, meliError }, 'updateDescription: MeLi rechazó el PUT description');
            throw new Error(
                `MeLi PUT /items/${itemId}/description falló [${err.response?.status}]: ${JSON.stringify(meliError)}`
            );
        }

        logger.info({ accountId, itemId }, 'updateDescription: descripción actualizada');
        return { item_id: itemId, ok: true, raw: respData };
    }

    /**
     * searchCatalog — Busca productos en el catálogo de MeLi (catalog_product_id)
     * por GTIN/EAN o texto libre. Devuelve los resultados del product search.
     */
    async searchCatalog(accountId: string, query: string): Promise<{ results: any[] }> {
        const accessToken = await this.getAccessToken(accountId);
        try {
            const trimmed = query.trim();
            const isGtin = /^\d{8,14}$/.test(trimmed);
            const resp = await axios.get('https://api.mercadolibre.com/products/search', {
                headers: { Authorization: `Bearer ${accessToken}` },
                params: isGtin
                    ? { status: 'active', site_id: 'MLM', product_identifier: trimmed, limit: 5 }
                    : { status: 'active', site_id: 'MLM', q: query, limit: 5 },
            });
            const results = Array.isArray(resp.data?.results) ? resp.data.results : [];
            logger.info({ accountId, query, count: results.length }, 'searchCatalog completado');
            return { results };
        } catch (err: any) {
            logger.error({ accountId, query, error: err.response?.data || err.message }, 'searchCatalog falló');
            return { results: [] };
        }
    }

    /**
     * updateListingType — Cambia el tipo de publicación de un item existente
     * (gold_special <-> gold_pro) sin crear duplicados. POST /items/{id}/listing_type.
     */
    async updateListingType(accountId: string, itemId: string, listingTypeId: string): Promise<any> {
        const accessToken = await this.getAccessToken(accountId);
        const resp = await axios.post(
            `https://api.mercadolibre.com/items/${itemId}/listing_type`,
            { id: listingTypeId },
            { headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' } }
        );
        logger.info({ accountId, itemId, listingTypeId }, 'updateListingType completado');
        return resp.data;
    }

    /**
     * getItemPrices — Obtiene los precios del item, incluyendo precios por cantidad (PxQ/mayorista).
     * Usa el header show-all-prices: true para ver también los nodos B2B.
     */
    async getItemPrices(accountId: string, itemId: string): Promise<any> {
        const accessToken = await this.getAccessToken(accountId);
        const resp = await axios.get(`https://api.mercadolibre.com/items/${itemId}/prices`, {
            headers: { Authorization: `Bearer ${accessToken}`, 'show-all-prices': 'true' },
        });
        return resp.data;
    }

    /**
     * addPriceByQuantity — Agrega "Precios mayoristas" (precio por cantidad B2B) a una publicación.
     * POST /items/{id}/prices con nodos "standard" y conditions.context_restrictions =
     * ["channel_marketplace", "user_type_business"] + min_purchase_unit.
     * Requiere vendedor con tag "business".
     */
    async addPriceByQuantity(
        accountId: string,
        itemId: string,
        tiers: Array<{ id: string; amount: number; min_purchase_unit: number; currency_id?: string }>,
    ): Promise<any> {
        const accessToken = await this.getAccessToken(accountId);
        const body = {
            prices: tiers.map(t => ({
                id: t.id,
                type: 'standard',
                amount: t.amount,
                currency_id: t.currency_id || 'MXN',
                conditions: {
                    context_restrictions: ['channel_marketplace', 'user_type_business'],
                    min_purchase_unit: t.min_purchase_unit,
                },
            })),
        };
        const resp = await axios.post(
            `https://api.mercadolibre.com/items/${itemId}/prices`,
            body,
            { headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' } }
        );
        logger.info({ accountId, itemId, tiers: tiers.length }, 'addPriceByQuantity completado');
        return resp.data;
    }

    /**
     * getItemDetails — Obtiene health, costs y visits (30 días) de una publicación
     * usando el token descifrado de marketplace_tokens (con auto-refresh).
     */
    async getItemDetails(accountId: string, itemId: string): Promise<{
        health: any | null;
        costs: any | null;
        visits: any | null;
    }> {
        const accessToken = await this.getAccessToken(accountId);
        const headers = { Authorization: `Bearer ${accessToken}` };

        const now = new Date();
        const dateFrom = new Date(now);
        dateFrom.setDate(dateFrom.getDate() - 30);
        const dateTo = now.toISOString().split('T')[0];
        const dateFromS = dateFrom.toISOString().split('T')[0];

        const [healthResult, costsResult, visitsResult] = await Promise.allSettled([
            axios.get(`https://api.mercadolibre.com/items/${itemId}/health`, { headers, timeout: 8000 }),
            axios.get(`https://api.mercadolibre.com/items/${itemId}/costs?quantity=1`, { headers, timeout: 8000 }),
            axios.get(
                `https://api.mercadolibre.com/visits/items/${itemId}?date_from=${dateFromS}&date_to=${dateTo}`,
                { headers, timeout: 8000 },
            ),
        ]);

        const health = healthResult.status === 'fulfilled' ? healthResult.value.data : null;
        const costs = costsResult.status === 'fulfilled' ? costsResult.value.data : null;
        let visits = visitsResult.status === 'fulfilled' ? visitsResult.value.data : null;

        if (!visits || visits.total_visits == null) {
            try {
                const fallbackResp = await axios.get(
                    `https://api.mercadolibre.com/items/${itemId}/visits/time_window?last=30&unit=day`,
                    { headers, timeout: 8000 },
                );
                if (fallbackResp.data) visits = fallbackResp.data;
            } catch { /* best-effort */ }
        }

        return { health, costs, visits };
    }

    /**
     * getCompatibilities — Lee compatibilidades vehiculares de un ítem / User Product origen en MeLi
     * para poder replicarlas al copiar entre cuentas si no existen localmente en BD.
     */
    async getCompatibilities(
        accountId: string,
        itemId: string,
        userProductId?: string | null,
    ): Promise<{ products?: any[]; products_families?: any[]; domain_id?: string } | null> {
        const accessToken = await this.getAccessToken(accountId);
        const headers = { Authorization: `Bearer ${accessToken}` };
        const endpoints = [
            ...(userProductId ? [`https://api.mercadolibre.com/user-products/${userProductId}/compatibilities`] : []),
            `https://api.mercadolibre.com/items/${itemId}/compatibilities`,
        ];

        let rawData: any = null;
        for (const ep of endpoints) {
            try {
                const resp = await axios.get(ep, { headers, timeout: 8000 });
                if (resp.data && ((resp.data.products?.length ?? 0) > 0 || (resp.data.products_families?.length ?? 0) > 0)) {
                    rawData = resp.data;
                    break;
                }
            } catch {
                // 404 / no compatibilidades en este endpoint; intentar fallback
            }
        }
        if (!rawData) return null;

        const products = Array.isArray(rawData.products)
            ? rawData.products
                .map((p: any) => {
                    const pid = p?.catalog_product_id || p?.id;
                    if (!pid) return null;
                    return {
                        id: pid,
                        ...(p.domain_id ? { domain_id: p.domain_id } : {}),
                        ...(p.note ? { note: p.note } : {}),
                        ...(p.restrictions ? { restrictions: p.restrictions } : {}),
                    };
                })
                .filter(Boolean)
            : [];

        const products_families = Array.isArray(rawData.products_families)
            ? rawData.products_families
                .map((f: any) => {
                    if (!Array.isArray(f?.attributes) || f.attributes.length === 0) return null;
                    return {
                        ...(f.domain_id ? { domain_id: f.domain_id } : {}),
                        attributes: f.attributes,
                        ...(f.note ? { note: f.note } : {}),
                        ...(f.restrictions ? { restrictions: f.restrictions } : {}),
                    };
                })
                .filter(Boolean)
            : [];

        if (products.length === 0 && products_families.length === 0) return null;

        const domain_id = rawData.domain_id
            || products[0]?.domain_id
            || products_families[0]?.domain_id
            || 'MLM-CARS_AND_VANS_FOR_COMPATIBILITIES';

        return {
            ...(products.length > 0 ? { products } : {}),
            ...(products_families.length > 0 ? { products_families } : {}),
            domain_id,
        };
    }

    /**
     * getItemsPackageAttributesBatch — MultiGET por bloques de 20 con concurrencia 3
     * usando include_attributes=all para leer SELLER_PACKAGE_* y PACKAGE_* (medición física MeLi).
     */
    async getItemsPackageAttributesBatch(accountId: string, itemIds: string[]): Promise<Map<string, MeliPackageSnapshot>> {
        const result = new Map<string, MeliPackageSnapshot>();
        const uniqueIds = Array.from(new Set(itemIds.map((id) => String(id || '').trim()).filter(Boolean)));
        if (uniqueIds.length === 0) return result;

        const accessToken = await this.getAccessToken(accountId);
        const chunks: string[][] = [];
        for (let i = 0; i < uniqueIds.length; i += 20) {
            chunks.push(uniqueIds.slice(i, i + 20));
        }

        const parseDimCm = (attr: any): number | null => {
            if (!attr) return null;
            const st = attr.value_struct;
            if (st && st.number != null && Number.isFinite(Number(st.number))) {
                const n = Number(st.number);
                const u = String(st.unit || 'cm').trim().toLowerCase();
                if (u === 'mm') return Math.round((n / 10) * 100) / 100;
                if (u === 'm') return Math.round(n * 100 * 100) / 100;
                if (u === '"' || u === 'in') return Math.round(n * 2.54 * 100) / 100;
                if (u === 'ft') return Math.round(n * 30.48 * 100) / 100;
                return n;
            }
            const raw = String(attr.value_name || '').trim();
            const m = raw.match(/(-?\d+(?:\.\d+)?)\s*(mm|cm|m|ft|in|")?/i);
            if (!m) return null;
            const n = Number(m[1]);
            if (!Number.isFinite(n)) return null;
            const u = (m[2] || 'cm').toLowerCase();
            if (u === 'mm') return Math.round((n / 10) * 100) / 100;
            if (u === 'm') return Math.round(n * 100 * 100) / 100;
            if (u === '"' || u === 'in') return Math.round(n * 2.54 * 100) / 100;
            if (u === 'ft') return Math.round(n * 30.48 * 100) / 100;
            return n;
        };

        const parseWeightG = (attr: any): number | null => {
            if (!attr) return null;
            const st = attr.value_struct;
            if (st && st.number != null && Number.isFinite(Number(st.number))) {
                const n = Number(st.number);
                const u = String(st.unit || 'g').trim().toLowerCase();
                if (u === 'kg') return Math.round(n * 1000);
                if (u === 'mg') return Math.round(n / 1000);
                if (u === 'lb') return Math.round(n * 453.592);
                if (u === 'oz') return Math.round(n * 28.3495);
                return Math.round(n);
            }
            const raw = String(attr.value_name || '').trim();
            const m = raw.match(/(-?\d+(?:\.\d+)?)\s*(kg|mg|g|lb|oz)?/i);
            if (!m) return null;
            const n = Number(m[1]);
            if (!Number.isFinite(n)) return null;
            const u = (m[2] || 'g').toLowerCase();
            if (u === 'kg') return Math.round(n * 1000);
            if (u === 'mg') return Math.round(n / 1000);
            if (u === 'lb') return Math.round(n * 453.592);
            if (u === 'oz') return Math.round(n * 28.3495);
            return Math.round(n);
        };

        const fetchChunk = async (chunk: string[]): Promise<any[]> => {
            const url = `https://api.mercadolibre.com/items?ids=${chunk.join(',')}&include_attributes=all`;
            const delays = [800, 1600, 2500];
            for (let attempt = 0; attempt <= delays.length; attempt++) {
                try {
                    const resp = await axios.get(url, {
                        headers: { Authorization: `Bearer ${accessToken}` },
                        timeout: 12000,
                    });
                    const list = Array.isArray(resp.data) ? resp.data : [];
                    const hasTransientEntry = list.some((e: any) => e?.code === 429 || (e?.code != null && e.code >= 500));
                    if (hasTransientEntry && attempt < delays.length) {
                        await new Promise((r) => setTimeout(r, delays[attempt]));
                        continue;
                    }
                    return list;
                } catch (err: any) {
                    const status = err?.response?.status;
                    if (attempt < delays.length && (status === 429 || status === 403 || (status != null && status >= 500) || !status)) {
                        await new Promise((r) => setTimeout(r, delays[attempt]));
                        continue;
                    }
                    logger.warn({ accountId, chunkSize: chunk.length, status, error: err?.message }, 'getItemsPackageAttributesBatch chunk falló');
                    return [];
                }
            }
            return [];
        };

        const ingestEntries = (entries: any[]) => {
            for (const entry of entries) {
                if (entry?.code !== 200 || !entry?.body?.id) continue;
                const item = entry.body;
                const attrMap = new Map<string, any>();
                for (const a of (item.attributes || [])) {
                    if (a?.id) attrMap.set(a.id, a);
                }
                const spH = parseDimCm(attrMap.get('SELLER_PACKAGE_HEIGHT'));
                const spW = parseDimCm(attrMap.get('SELLER_PACKAGE_WIDTH'));
                const spL = parseDimCm(attrMap.get('SELLER_PACKAGE_LENGTH'));
                const spG = parseWeightG(attrMap.get('SELLER_PACKAGE_WEIGHT'));
                const spType = attrMap.get('SELLER_PACKAGE_TYPE');

                const mH = parseDimCm(attrMap.get('PACKAGE_HEIGHT'));
                const mW = parseDimCm(attrMap.get('PACKAGE_WIDTH'));
                const mL = parseDimCm(attrMap.get('PACKAGE_LENGTH'));
                const mG = parseWeightG(attrMap.get('PACKAGE_WEIGHT'));
                const mSrc = attrMap.get('PACKAGE_DATA_SOURCE')?.value_name ?? null;

                const volumetric_weight_g =
                    spH != null && spW != null && spL != null && spH > 0 && spW > 0 && spL > 0
                        ? Math.round((spH * spW * spL) / 5)
                        : null;
                const billable_weight_g =
                    spG != null || volumetric_weight_g != null
                        ? Math.max(spG ?? 0, volumetric_weight_g ?? 0)
                        : null;

                const pictures = Array.isArray(item.pictures)
                    ? item.pictures
                        .map((p: any) => String(p?.secure_url || p?.url || '').trim())
                        .filter(Boolean)
                        .slice(0, 5)
                        .map((u: string) => u.replace(/^http:/i, 'https:').replace(/-[IVMC]\.(jpg|jpeg|png|webp)$/i, '-F.$1'))
                    : [];

                result.set(item.id, {
                    id: item.id,
                    status: item.status || '',
                    catalog_listing: item.catalog_listing === true || item.listing_type_id === 'gold_product_page',
                    catalog_product_id: item.catalog_product_id || null,
                    logistic_type: item.shipping?.logistic_type || null,
                    free_shipping: Boolean(item.shipping?.free_shipping),
                    shipping_tags: Array.isArray(item.shipping?.tags) ? item.shipping.tags : [],
                    date_created: item.date_created || null,
                    last_updated: item.last_updated || null,
                    seller_package: {
                        height_cm: spH,
                        width_cm: spW,
                        length_cm: spL,
                        weight_g: spG,
                        type_id: spType?.value_id != null ? String(spType.value_id) : null,
                        type_name: spType?.value_name ? String(spType.value_name) : null,
                    },
                    meli_measured: {
                        height_cm: mH,
                        width_cm: mW,
                        length_cm: mL,
                        weight_g: mG,
                        data_source: mSrc,
                    },
                    volumetric_weight_g,
                    billable_weight_g,
                    pictures,
                });
            }
        };

        for (let i = 0; i < chunks.length; i += 2) {
            const wave = chunks.slice(i, i + 2);
            const waveRes = await Promise.all(wave.map(fetchChunk));
            ingestEntries(waveRes.flat());
            if (i + 2 < chunks.length) {
                await new Promise((r) => setTimeout(r, 250));
            }
        }

        // Pasada de recuperación secuencial para chunks que hayan caído por rate limit
        const missingIds = uniqueIds.filter((id) => !result.has(id));
        if (missingIds.length > 0) {
            for (let i = 0; i < missingIds.length; i += 20) {
                await new Promise((r) => setTimeout(r, 350));
                const entries = await fetchChunk(missingIds.slice(i, i + 20));
                ingestEntries(entries);
            }
        }

        return result;
    }

    async refreshToken(accountId: string): Promise<void> {
        logger.info({ accountId }, 'Renovando token de Mercado Libre (motor atómico)...');
        try {
            await refreshMeliTokenAtomic(accountId, supabase, { forceRefresh: true });
            logger.info({ accountId }, 'Token de acceso MeLi renovado y encriptado exitosamente en BD.');
        } catch (oauthErr: any) {
            logger.error({ accountId, error: oauthErr?.message || oauthErr }, 'Fallo en renovación atómica con MeLi /oauth/token');
            throw oauthErr;
        }
    }
}

