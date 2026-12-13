-- Fase 2: Detección de Publicación Base por user_product_id, separación de firma de kits
-- en fn_publicaciones_pendientes_replicar y conteo de asociadas por UP/catálogo.
-- Cumple Gate DDL obligatorio: RLS / search_path = '' / REVOKE PUBLIC, anon, authenticated.

CREATE INDEX IF NOT EXISTS idx_pub_ext_mkt_up_active
    ON public.publicaciones_externas (marketplace_id, user_product_id)
    WHERE user_product_id IS NOT NULL AND external_variation_id = '0';

DROP FUNCTION IF EXISTS public.fn_publicaciones_pendientes_replicar(UUID, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER);

CREATE OR REPLACE FUNCTION public.fn_publicaciones_pendientes_replicar(
    p_source_marketplace_id UUID,
    p_target_marketplace_id UUID,
    p_search TEXT DEFAULT NULL,
    p_brand TEXT DEFAULT NULL,
    p_category_id TEXT DEFAULT NULL,
    p_catalog_filter TEXT DEFAULT 'all',
    p_mapped_filter TEXT DEFAULT 'all',
    p_stock_filter TEXT DEFAULT 'all',
    p_error_filter TEXT DEFAULT 'all',
    p_limit INTEGER DEFAULT 50,
    p_offset INTEGER DEFAULT 0
)
RETURNS TABLE (
    publicacion_id UUID,
    external_item_id TEXT,
    titulo TEXT,
    url_imagen TEXT,
    permalink TEXT,
    precio_venta NUMERIC,
    stock_publicado INTEGER,
    status_externo TEXT,
    listing_type_id TEXT,
    category_id TEXT,
    domain_id TEXT,
    logistic_type TEXT,
    free_shipping BOOLEAN,
    seller_sku TEXT,
    brand TEXT,
    model TEXT,
    gtin TEXT,
    es_bundle BOOLEAN,
    esta_mapeado BOOLEAN,
    effective_catalog_product_id TEXT,
    variations_count INTEGER,
    articulo_id TEXT,
    cantidad_requerida INTEGER,
    articulo_nombre TEXT,
    articulo_codigo_universal TEXT,
    articulo_codigo_sat TEXT,
    local_stock INTEGER,
    total_count BIGINT,
    last_error_status TEXT,
    last_error_code TEXT,
    last_error_message TEXT,
    last_attempt_at TIMESTAMPTZ,
    is_excluded BOOLEAN,
    exclude_reason TEXT,
    has_overrides BOOLEAN,
    overrides_json JSONB,
    user_product_id TEXT,
    associated_conditions_count INTEGER,
    associated_conditions_json JSONB,
    catalog_decision TEXT,
    approved_catalog_product_id TEXT
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
SET plan_cache_mode = 'force_custom_plan'
AS $function$
#variable_conflict use_column
BEGIN
    RETURN QUERY
    WITH dst_pubs AS MATERIALIZED (
        SELECT
            dp.id,
            dp.seller_sku,
            dp.seller_custom_field,
            dp.gtin
        FROM public.publicaciones_externas dp
        WHERE dp.marketplace_id = p_target_marketplace_id
          AND dp.status_externo IN ('active', 'paused', 'under_review')
          AND dp.external_variation_id = '0'
    ),
    dst_sig_set AS MATERIALIZED (
        SELECT DISTINCT sub.comp_sig
        FROM (
            SELECT
                STRING_AGG(m.articulo_id || ':' || COALESCE(m.cantidad_requerida, 1)::text, '|' ORDER BY m.articulo_id) AS comp_sig
            FROM dst_pubs dp
            JOIN public.mapeo_publicacion_articulo m
              ON m.publicacion_id = dp.id
            WHERE m.articulo_id IS NOT NULL
            GROUP BY dp.id
        ) sub
        WHERE sub.comp_sig IS NOT NULL
    ),
    dst_by_sku AS MATERIALIZED (
        SELECT DISTINCT UPPER(BTRIM(s.sku)) AS sku_norm
        FROM dst_pubs dp
        CROSS JOIN LATERAL (VALUES (dp.seller_sku), (dp.seller_custom_field)) AS s(sku)
        WHERE s.sku IS NOT NULL
          AND BTRIM(s.sku) <> ''
          AND s.sku !~ '^[0-9a-fA-F]{8}$'
    ),
    dst_by_gtin AS MATERIALIZED (
        SELECT DISTINCT BTRIM(dp.gtin) AS gtin
        FROM dst_pubs dp
        WHERE dp.gtin IS NOT NULL
          AND BTRIM(dp.gtin) ~ '^[0-9]{8,14}$'
    ),
    src_active AS MATERIALIZED (
        SELECT
            p_src.id,
            p_src.external_item_id,
            NULLIF(BTRIM(p_src.user_product_id), '') AS user_product_id,
            COALESCE(NULLIF(BTRIM(p_src.user_product_id), ''), 'item:' || p_src.external_item_id) AS up_group_key,
            p_src.titulo,
            p_src.url_imagen,
            p_src.permalink,
            p_src.precio_venta,
            p_src.stock_publicado,
            p_src.status_externo,
            p_src.listing_type_id,
            p_src.category_id,
            p_src.domain_id,
            p_src.logistic_type,
            COALESCE(p_src.free_shipping, false) AS free_shipping,
            p_src.seller_sku,
            p_src.seller_custom_field,
            p_src.brand,
            p_src.model,
            p_src.gtin,
            COALESCE(p_src.es_bundle, false) AS es_bundle,
            NULLIF(BTRIM(p_src.id_producto_catalogo), '') AS direct_catalog_product_id,
            COALESCE(p_src.sold_quantity, 0) AS sold_quantity,
            p_src.tipo_publicacion
        FROM public.publicaciones_externas p_src
        WHERE p_src.marketplace_id = p_source_marketplace_id
          AND p_src.external_variation_id = '0'
          AND p_src.status_externo = 'active'
          AND p_src.tipo_publicacion IN ('tradicional', 'up')
          AND p_src.channels IS DISTINCT FROM ARRAY['private']::text[]
    ),
    src_bases AS (
        SELECT DISTINCT ON (sa.up_group_key)
            sa.*
        FROM src_active sa
        ORDER BY
            sa.up_group_key,
            CASE WHEN sa.tipo_publicacion IN ('tradicional', 'up') THEN 0 ELSE 1 END ASC,
            CASE WHEN sa.listing_type_id = 'gold_special' THEN 0 WHEN sa.listing_type_id = 'gold_pro' THEN 2 ELSE 1 END ASC,
            CASE WHEN sa.free_shipping = false THEN 0 ELSE 1 END ASC,
            COALESCE(sa.precio_venta, 999999999) ASC,
            sa.sold_quantity DESC,
            sa.external_item_id ASC
    ),
    base_candidates AS (
        SELECT
            p_src.id AS publicacion_id,
            p_src.external_item_id,
            p_src.user_product_id,
            p_src.up_group_key,
            p_src.titulo,
            p_src.url_imagen,
            p_src.permalink,
            p_src.precio_venta,
            p_src.stock_publicado,
            p_src.status_externo,
            p_src.listing_type_id,
            p_src.category_id,
            p_src.domain_id,
            p_src.logistic_type,
            p_src.free_shipping,
            COALESCE(
                NULLIF(BTRIM(p_src.seller_custom_field), ''),
                NULLIF(BTRIM(p_src.seller_sku), '')
            ) AS effective_sku_raw,
            p_src.brand,
            p_src.model,
            BTRIM(p_src.gtin) AS effective_gtin,
            (p_src.es_bundle OR COALESCE(sm.comp_count, 0) > 1) AS es_bundle,
            (sm.articulo_id IS NOT NULL) AS esta_mapeado,
            p_src.direct_catalog_product_id,
            sm.articulo_id,
            COALESCE(sm.cantidad_requerida, 1) AS cantidad_requerida,
            p_src.sold_quantity,
            CASE
                WHEN last_attempt.status IN ('failed_validation', 'failed_error', 'failed_policy') THEN last_attempt.status
                ELSE NULL
            END AS last_error_status,
            CASE
                WHEN last_attempt.status IN ('failed_validation', 'failed_error', 'failed_policy') THEN last_attempt.error_code
                ELSE NULL
            END AS last_error_code,
            CASE
                WHEN last_attempt.status IN ('failed_validation', 'failed_error', 'failed_policy') THEN last_attempt.error_message
                ELSE NULL
            END AS last_error_message,
            CASE
                WHEN last_attempt.status IN ('failed_validation', 'failed_error', 'failed_policy') THEN last_attempt.created_at
                ELSE NULL::timestamptz
            END AS last_attempt_at,
            COALESCE(ris.excluded, false) AS is_excluded,
            ris.exclude_reason,
            (ris.overrides_json IS NOT NULL AND ris.overrides_json <> '{}'::jsonb) AS has_overrides,
            COALESCE(ris.overrides_json, '{}'::jsonb) AS overrides_json,
            CASE
                WHEN COALESCE(ris.overrides_json->>'catalog_decision', '') IN ('approve', 'discard') THEN ris.overrides_json->>'catalog_decision'
                WHEN COALESCE((ris.overrides_json->>'skip_catalog')::boolean, false) = true THEN 'discard'
                ELSE NULL
            END AS catalog_decision,
            NULLIF(BTRIM(ris.overrides_json->>'approved_catalog_product_id'), '') AS approved_catalog_product_id
        FROM src_bases p_src
        LEFT JOIN LATERAL (
            SELECT
                (ARRAY_AGG(m.articulo_id ORDER BY m.created_at ASC))[1] AS articulo_id,
                COALESCE((ARRAY_AGG(COALESCE(m.cantidad_requerida, 1) ORDER BY m.created_at ASC))[1], 1) AS cantidad_requerida,
                COUNT(*)::integer AS comp_count,
                STRING_AGG(m.articulo_id || ':' || COALESCE(m.cantidad_requerida, 1)::text, '|' ORDER BY m.articulo_id) AS comp_sig
            FROM public.mapeo_publicacion_articulo m
            WHERE m.publicacion_id = p_src.id
              AND m.articulo_id IS NOT NULL
        ) sm ON true
        LEFT JOIN public.replication_item_state ris
          ON ris.target_marketplace_id = p_target_marketplace_id
         AND ris.source_publicacion_id = p_src.id
        LEFT JOIN LATERAL (
            SELECT
                rbi.status,
                rbi.error_code,
                rbi.error_message,
                rbi.created_at
            FROM public.replication_batch_items rbi
            WHERE rbi.target_marketplace_id = p_target_marketplace_id
              AND rbi.source_publicacion_id = p_src.id
            ORDER BY rbi.created_at DESC
            LIMIT 1
        ) last_attempt ON true
        WHERE NOT (
              sm.comp_sig IS NOT NULL
              AND EXISTS (
                  SELECT 1 FROM dst_sig_set ds
                  WHERE ds.comp_sig = sm.comp_sig
              )
          )
          AND NOT (
              COALESCE(NULLIF(BTRIM(p_src.seller_custom_field), ''), NULLIF(BTRIM(p_src.seller_sku), '')) IS NOT NULL
              AND COALESCE(NULLIF(BTRIM(p_src.seller_custom_field), ''), NULLIF(BTRIM(p_src.seller_sku), '')) !~ '^[0-9a-fA-F]{8}$'
              AND EXISTS (
                  SELECT 1 FROM dst_by_sku ds
                  WHERE ds.sku_norm = UPPER(COALESCE(NULLIF(BTRIM(p_src.seller_custom_field), ''), NULLIF(BTRIM(p_src.seller_sku), '')))
              )
          )
          AND NOT (
              (p_src.es_bundle OR COALESCE(sm.comp_count, 0) > 1) = false
              AND BTRIM(COALESCE(p_src.gtin, '')) ~ '^[0-9]{8,14}$'
              AND EXISTS (
                  SELECT 1 FROM dst_by_gtin dg
                  WHERE dg.gtin = BTRIM(p_src.gtin)
              )
          )
          AND (
              (COALESCE(p_error_filter, 'all') = 'excluded' AND COALESCE(ris.excluded, false) = true)
              OR (COALESCE(p_error_filter, 'all') = 'clean' AND COALESCE(ris.excluded, false) = false AND NOT (COALESCE(last_attempt.status, '') IN ('failed_validation', 'failed_error', 'failed_policy')))
              OR (COALESCE(p_error_filter, 'all') = 'failed' AND COALESCE(ris.excluded, false) = false AND COALESCE(last_attempt.status, '') IN ('failed_validation', 'failed_error', 'failed_policy'))
              OR (COALESCE(p_error_filter, 'all') = 'all' AND COALESCE(ris.excluded, false) = false)
          )
          AND (
              NULLIF(BTRIM(p_search), '') IS NULL
              OR p_src.titulo ILIKE '%' || BTRIM(p_search) || '%'
              OR p_src.external_item_id ILIKE '%' || BTRIM(p_search) || '%'
              OR COALESCE(p_src.seller_sku, '') ILIKE '%' || BTRIM(p_search) || '%'
              OR COALESCE(p_src.seller_custom_field, '') ILIKE '%' || BTRIM(p_search) || '%'
              OR COALESCE(p_src.brand, '') ILIKE '%' || BTRIM(p_search) || '%'
              OR COALESCE(p_src.model, '') ILIKE '%' || BTRIM(p_search) || '%'
              OR COALESCE(p_src.gtin, '') ILIKE '%' || BTRIM(p_search) || '%'
              OR COALESCE(sm.articulo_id, '') ILIKE '%' || BTRIM(p_search) || '%'
          )
          AND (
              NULLIF(BTRIM(p_brand), '') IS NULL
              OR UPPER(BTRIM(COALESCE(p_src.brand, ''))) = UPPER(BTRIM(p_brand))
          )
          AND (
              NULLIF(BTRIM(p_category_id), '') IS NULL
              OR p_src.category_id = BTRIM(p_category_id)
          )
          AND (
              COALESCE(p_mapped_filter, 'all') = 'all'
              OR (p_mapped_filter = 'mapped' AND sm.articulo_id IS NOT NULL)
              OR (p_mapped_filter = 'unmapped' AND sm.articulo_id IS NULL)
          )
          AND (
              COALESCE(p_stock_filter, 'all') = 'all'
              OR (p_stock_filter = 'with_stock' AND COALESCE(p_src.stock_publicado, 0) > 0)
              OR (p_stock_filter = 'zero_stock' AND COALESCE(p_src.stock_publicado, 0) = 0)
              OR (p_stock_filter = 'full' AND p_src.logistic_type = 'fulfillment')
              OR (p_stock_filter = 'non_full' AND COALESCE(p_src.logistic_type, '') <> 'fulfillment')
          )
          AND (
              COALESCE(p_catalog_filter, 'all') = 'all'
              OR (
                  p_catalog_filter = 'with_catalog' AND (
                      p_src.direct_catalog_product_id IS NOT NULL
                      OR EXISTS (
                          SELECT 1
                          FROM public.publicaciones_externas c
                          WHERE c.marketplace_id = p_source_marketplace_id
                            AND c.par_item_id = p_src.external_item_id
                            AND c.id_producto_catalogo IS NOT NULL
                            AND c.status_externo <> 'closed'
                      )
                  )
              )
              OR (
                  p_catalog_filter = 'without_catalog' AND (
                      p_src.direct_catalog_product_id IS NULL
                      AND NOT EXISTS (
                          SELECT 1
                          FROM public.publicaciones_externas c
                          WHERE c.marketplace_id = p_source_marketplace_id
                            AND c.par_item_id = p_src.external_item_id
                            AND c.id_producto_catalogo IS NOT NULL
                            AND c.status_externo <> 'closed'
                      )
                  )
              )
          )
    ),
    paged AS MATERIALIZED (
        SELECT
            b.*,
            COUNT(*) OVER()::bigint AS total_count
        FROM base_candidates b
        ORDER BY b.esta_mapeado DESC, (b.last_error_status IS NOT NULL) ASC, b.sold_quantity DESC, b.titulo ASC
        LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 200)
        OFFSET GREATEST(COALESCE(p_offset, 0), 0)
    )
    SELECT
        p.publicacion_id,
        p.external_item_id,
        p.titulo,
        p.url_imagen,
        p.permalink,
        p.precio_venta,
        p.stock_publicado,
        p.status_externo,
        p.listing_type_id,
        p.category_id,
        p.domain_id,
        p.logistic_type,
        p.free_shipping,
        CASE
            WHEN p.effective_sku_raw IS NOT NULL AND p.effective_sku_raw ~ '^[0-9a-fA-F]{8}$' THEN NULL
            ELSE p.effective_sku_raw
        END AS seller_sku,
        p.brand,
        p.model,
        p.effective_gtin AS gtin,
        p.es_bundle,
        p.esta_mapeado,
        COALESCE(p.direct_catalog_product_id, scc.id_producto_catalogo) AS effective_catalog_product_id,
        COALESCE(sv.var_count, 0)::integer AS variations_count,
        p.articulo_id,
        p.cantidad_requerida,
        art.nombre AS articulo_nombre,
        art.codigo_universal AS articulo_codigo_universal,
        art.codigo_sat AS articulo_codigo_sat,
        CASE
            WHEN art.articulo_id IS NULL THEN NULL
            ELSE GREATEST(0, COALESCE(inv.physical_stock, 0) + COALESCE(inv.dropship_stock, 0) - COALESCE(inv.reserved_stock, 0))::integer
        END AS local_stock,
        p.total_count,
        p.last_error_status,
        p.last_error_code,
        p.last_error_message,
        p.last_attempt_at,
        p.is_excluded,
        p.exclude_reason,
        p.has_overrides,
        p.overrides_json,
        p.user_product_id,
        COALESCE(assoc.assoc_count, 0)::integer AS associated_conditions_count,
        COALESCE(assoc.assoc_json, '[]'::jsonb) AS associated_conditions_json,
        p.catalog_decision,
        p.approved_catalog_product_id
    FROM paged p
    LEFT JOIN LATERAL (
        SELECT
            COUNT(*)::integer AS assoc_count,
            COALESCE(
                JSONB_AGG(
                    JSONB_BUILD_OBJECT(
                        'external_item_id', sa.external_item_id,
                        'listing_type_id', sa.listing_type_id,
                        'free_shipping', sa.free_shipping,
                        'precio_venta', sa.precio_venta,
                        'sold_quantity', sa.sold_quantity
                    )
                    ORDER BY sa.free_shipping ASC, sa.precio_venta ASC
                ),
                '[]'::jsonb
            ) AS assoc_json
        FROM src_active sa
        WHERE p.user_product_id IS NOT NULL
          AND sa.user_product_id = p.user_product_id
          AND sa.external_item_id <> p.external_item_id
    ) assoc ON true
    LEFT JOIN LATERAL (
        SELECT c.id_producto_catalogo
        FROM public.publicaciones_externas c
        WHERE p.direct_catalog_product_id IS NULL
          AND c.marketplace_id = p_source_marketplace_id
          AND c.par_item_id = p.external_item_id
          AND c.id_producto_catalogo IS NOT NULL
          AND c.status_externo <> 'closed'
        ORDER BY (c.status_externo = 'active') DESC
        LIMIT 1
    ) scc ON true
    LEFT JOIN LATERAL (
        SELECT COUNT(*)::integer AS var_count
        FROM public.publicaciones_externas v
        WHERE v.marketplace_id = p_source_marketplace_id
          AND v.external_item_id = p.external_item_id
          AND v.external_variation_id <> '0'
          AND v.status_externo <> 'closed'
    ) sv ON true
    LEFT JOIN public.articulos art
      ON art.articulo_id = p.articulo_id
    LEFT JOIN public.inventory_snapshot inv
      ON inv.sku = p.articulo_id
    ORDER BY p.esta_mapeado DESC, (p.last_error_status IS NOT NULL) ASC, p.sold_quantity DESC, p.titulo ASC;
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.fn_publicaciones_pendientes_replicar(UUID, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_publicaciones_pendientes_replicar(UUID, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER) TO service_role;

CREATE OR REPLACE FUNCTION public.recalcular_associated_count(p_account_id uuid, p_item_ids text[])
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $function$
  UPDATE public.publicaciones_externas pe
  SET associated_count = (
    SELECT COUNT(DISTINCT b.external_item_id)::integer
    FROM public.publicaciones_externas b
    WHERE b.marketplace_id = pe.marketplace_id
      AND b.external_item_id <> pe.external_item_id
      AND b.external_variation_id = '0'
      AND b.status_externo <> 'closed'
      AND (
          (pe.id_producto_catalogo IS NOT NULL AND b.id_producto_catalogo = pe.id_producto_catalogo)
          OR (pe.user_product_id IS NOT NULL AND b.user_product_id = pe.user_product_id)
      )
  )
  WHERE pe.marketplace_id = p_account_id
    AND pe.external_item_id = ANY(p_item_ids)
    AND pe.external_variation_id = '0'
    AND (pe.id_producto_catalogo IS NOT NULL OR pe.user_product_id IS NOT NULL);
$function$;

REVOKE EXECUTE ON FUNCTION public.recalcular_associated_count(uuid, text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.recalcular_associated_count(uuid, text[]) TO service_role;
