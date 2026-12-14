-- Fase 3: RPC unificada de Mesa de Trabajo (6 estaciones por publicación base agrupada por UP)
-- Cumple Gate DDL obligatorio: SECURITY DEFINER / search_path = '' / REVOKE PUBLIC, anon, authenticated.

DROP FUNCTION IF EXISTS public.fn_mesa_trabajo_publicaciones(UUID, UUID, TEXT, BOOLEAN, TEXT, INTEGER, INTEGER);

CREATE OR REPLACE FUNCTION public.fn_mesa_trabajo_publicaciones(
    p_source_marketplace_id UUID,
    p_target_marketplace_id UUID,
    p_stage_filter TEXT DEFAULT 'all',
    p_only_with_stock BOOLEAN DEFAULT false,
    p_search TEXT DEFAULT NULL,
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
    logistic_type TEXT,
    free_shipping BOOLEAN,
    seller_sku TEXT,
    brand TEXT,
    model TEXT,
    gtin TEXT,
    es_bundle BOOLEAN,
    esta_mapeado BOOLEAN,
    pictures_count INTEGER,
    health NUMERIC,
    user_product_id TEXT,
    sold_quantity INTEGER,
    articulo_id TEXT,
    cantidad_requerida INTEGER,
    articulo_nombre TEXT,
    articulo_codigo_sat TEXT,
    local_stock INTEGER,
    pricing_categoria TEXT,
    draft_price NUMERIC,
    precio_equilibrio NUMERIC,
    gap_dinero NUMERIC,
    ultima_auditoria_precio_el TIMESTAMPTZ,
    ultima_auditoria_pub_el TIMESTAMPTZ,
    source_catalog_product_id TEXT,
    catalog_decision TEXT,
    approved_catalog_product_id TEXT,
    replicated_in_target BOOLEAN,
    target_publicacion_id UUID,
    target_item_id TEXT,
    source_conditions_count INTEGER,
    target_conditions_count INTEGER,
    associated_conditions_json JSONB,
    linked_conditions_selected_json JSONB,
    stage_mapeo BOOLEAN,
    stage_calidad BOOLEAN,
    stage_precio BOOLEAN,
    stage_catalogo BOOLEAN,
    stage_replica BOOLEAN,
    stage_condiciones BOOLEAN,
    completed_stages INTEGER,
    next_action TEXT,
    total_count BIGINT,
    kpi_total BIGINT,
    kpi_ready_to_replicate BIGINT,
    kpi_missing_mapping BIGINT,
    kpi_missing_price BIGINT,
    kpi_missing_sat BIGINT,
    kpi_missing_catalog BIGINT,
    kpi_missing_conditions BIGINT,
    kpi_under_review BIGINT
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
            dp.external_item_id,
            NULLIF(BTRIM(dp.user_product_id), '') AS user_product_id,
            dp.seller_sku,
            dp.seller_custom_field,
            dp.gtin,
            dp.tipo_publicacion,
            dp.listing_type_id,
            COALESCE(dp.free_shipping, false) AS free_shipping
        FROM public.publicaciones_externas dp
        WHERE dp.marketplace_id = p_target_marketplace_id
          AND dp.status_externo IN ('active', 'paused', 'under_review')
          AND dp.external_variation_id = '0'
          AND dp.tipo_publicacion IN ('tradicional', 'up')
    ),
    dst_up_counts AS MATERIALIZED (
        SELECT dp.user_product_id, COUNT(*)::integer AS cond_count
        FROM dst_pubs dp
        WHERE dp.user_product_id IS NOT NULL
        GROUP BY dp.user_product_id
    ),
    dst_by_sig AS MATERIALIZED (
        SELECT DISTINCT ON (sub.comp_sig)
            sub.comp_sig,
            sub.id AS target_publicacion_id,
            sub.external_item_id AS target_item_id,
            sub.user_product_id AS target_up
        FROM (
            SELECT
                dp.id,
                dp.external_item_id,
                dp.user_product_id,
                dp.listing_type_id,
                dp.free_shipping,
                STRING_AGG(m.articulo_id || ':' || COALESCE(m.cantidad_requerida, 1)::text, '|' ORDER BY m.articulo_id) AS comp_sig
            FROM dst_pubs dp
            JOIN public.mapeo_publicacion_articulo m
              ON m.publicacion_id = dp.id
            WHERE m.articulo_id IS NOT NULL
            GROUP BY dp.id, dp.external_item_id, dp.user_product_id, dp.listing_type_id, dp.free_shipping
        ) sub
        WHERE sub.comp_sig IS NOT NULL
        ORDER BY
            sub.comp_sig,
            CASE WHEN sub.listing_type_id = 'gold_special' THEN 0 WHEN sub.listing_type_id = 'gold_pro' THEN 2 ELSE 1 END ASC,
            CASE WHEN sub.free_shipping = false THEN 0 ELSE 1 END ASC,
            sub.external_item_id ASC
    ),
    dst_by_sku AS MATERIALIZED (
        SELECT DISTINCT ON (UPPER(BTRIM(s.sku)))
            UPPER(BTRIM(s.sku)) AS sku_norm,
            dp.id AS target_publicacion_id,
            dp.external_item_id AS target_item_id,
            dp.user_product_id AS target_up
        FROM dst_pubs dp
        CROSS JOIN LATERAL (VALUES (dp.seller_sku), (dp.seller_custom_field)) AS s(sku)
        WHERE s.sku IS NOT NULL
          AND BTRIM(s.sku) <> ''
          AND s.sku !~ '^[0-9a-fA-F]{8}$'
        ORDER BY
            UPPER(BTRIM(s.sku)),
            CASE WHEN dp.listing_type_id = 'gold_special' THEN 0 WHEN dp.listing_type_id = 'gold_pro' THEN 2 ELSE 1 END ASC,
            CASE WHEN dp.free_shipping = false THEN 0 ELSE 1 END ASC,
            dp.external_item_id ASC
    ),
    dst_by_gtin AS MATERIALIZED (
        SELECT DISTINCT ON (BTRIM(dp.gtin))
            BTRIM(dp.gtin) AS gtin,
            dp.id AS target_publicacion_id,
            dp.external_item_id AS target_item_id,
            dp.user_product_id AS target_up
        FROM dst_pubs dp
        WHERE dp.gtin IS NOT NULL
          AND BTRIM(dp.gtin) ~ '^[0-9]{8,14}$'
        ORDER BY
            BTRIM(dp.gtin),
            CASE WHEN dp.listing_type_id = 'gold_special' THEN 0 WHEN dp.listing_type_id = 'gold_pro' THEN 2 ELSE 1 END ASC,
            CASE WHEN dp.free_shipping = false THEN 0 ELSE 1 END ASC,
            dp.external_item_id ASC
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
            p_src.logistic_type,
            COALESCE(p_src.free_shipping, false) AS free_shipping,
            p_src.seller_sku,
            p_src.seller_custom_field,
            p_src.brand,
            p_src.model,
            p_src.gtin,
            COALESCE(p_src.es_bundle, false) AS es_bundle,
            COALESCE(p_src.pictures_count, 0) AS pictures_count,
            p_src.health,
            NULLIF(BTRIM(p_src.id_producto_catalogo), '') AS direct_catalog_product_id,
            COALESCE(p_src.sold_quantity, 0) AS sold_quantity,
            p_src.ultima_auditoria_precio_el,
            p_src.ultima_auditoria_pub_el,
            p_src.tipo_publicacion
        FROM public.publicaciones_externas p_src
        WHERE p_src.marketplace_id = p_source_marketplace_id
          AND p_src.external_variation_id = '0'
          AND p_src.status_externo IN ('active', 'under_review')
          AND p_src.tipo_publicacion IN ('tradicional', 'up')
          AND p_src.channels IS DISTINCT FROM ARRAY['private']::text[]
    ),
    src_up_stats AS MATERIALIZED (
        SELECT
            sa.up_group_key,
            COUNT(*)::integer AS group_cond_count,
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
            ) AS all_conds_json
        FROM src_active sa
        GROUP BY sa.up_group_key
    ),
    src_bases AS MATERIALIZED (
        SELECT DISTINCT ON (sa.up_group_key)
            sa.*
        FROM src_active sa
        ORDER BY
            sa.up_group_key,
            CASE WHEN sa.status_externo = 'active' THEN 0 ELSE 1 END ASC,
            CASE WHEN sa.listing_type_id = 'gold_special' THEN 0 WHEN sa.listing_type_id = 'gold_pro' THEN 2 ELSE 1 END ASC,
            CASE WHEN sa.free_shipping = false THEN 0 ELSE 1 END ASC,
            COALESCE(sa.precio_venta, 999999999) ASC,
            sa.sold_quantity DESC,
            sa.external_item_id ASC
    ),
    src_cat_children AS MATERIALIZED (
        SELECT DISTINCT ON (c.par_item_id)
            c.par_item_id,
            c.id_producto_catalogo
        FROM public.publicaciones_externas c
        WHERE c.marketplace_id = p_source_marketplace_id
          AND c.par_item_id IS NOT NULL
          AND c.id_producto_catalogo IS NOT NULL
          AND c.status_externo <> 'closed'
        ORDER BY c.par_item_id, (c.status_externo = 'active') DESC
    ),
    src_maps AS MATERIALIZED (
        SELECT
            m.publicacion_id,
            (ARRAY_AGG(m.articulo_id ORDER BY m.created_at ASC))[1] AS articulo_id,
            COALESCE((ARRAY_AGG(COALESCE(m.cantidad_requerida, 1) ORDER BY m.created_at ASC))[1], 1) AS cantidad_requerida,
            COUNT(*)::integer AS comp_count,
            STRING_AGG(m.articulo_id || ':' || COALESCE(m.cantidad_requerida, 1)::text, '|' ORDER BY m.articulo_id) AS comp_sig
        FROM public.mapeo_publicacion_articulo m
        JOIN src_bases sb ON sb.id = m.publicacion_id
        WHERE m.articulo_id IS NOT NULL
        GROUP BY m.publicacion_id
    ),
    evaluated AS MATERIALIZED (
        SELECT
            b.id AS publicacion_id,
            b.external_item_id,
            b.titulo,
            b.url_imagen,
            b.permalink,
            b.precio_venta,
            b.stock_publicado,
            b.status_externo,
            b.listing_type_id,
            b.category_id,
            b.logistic_type,
            b.free_shipping,
            CASE
                WHEN COALESCE(NULLIF(BTRIM(b.seller_custom_field), ''), NULLIF(BTRIM(b.seller_sku), '')) ~ '^[0-9a-fA-F]{8}$' THEN NULL
                ELSE COALESCE(NULLIF(BTRIM(b.seller_custom_field), ''), NULLIF(BTRIM(b.seller_sku), ''))
            END AS seller_sku,
            b.brand,
            b.model,
            NULLIF(BTRIM(b.gtin), '') AS gtin,
            (b.es_bundle OR COALESCE(sm.comp_count, 0) > 1) AS es_bundle,
            (sm.articulo_id IS NOT NULL) AS esta_mapeado,
            b.pictures_count,
            b.health,
            b.user_product_id,
            b.sold_quantity,
            sm.articulo_id,
            COALESCE(sm.cantidad_requerida, 1) AS cantidad_requerida,
            art.nombre AS articulo_nombre,
            art.codigo_sat AS articulo_codigo_sat,
            CASE
                WHEN art.articulo_id IS NULL THEN NULL
                ELSE GREATEST(0, COALESCE(inv.physical_stock, 0) + COALESCE(inv.dropship_stock, 0) - COALESCE(inv.reserved_stock, 0))::integer
            END AS local_stock,
            calc.pricing_categoria,
            d.draft_price,
            calc.precio_equilibrio,
            calc.gap_dinero,
            b.ultima_auditoria_precio_el,
            b.ultima_auditoria_pub_el,
            COALESCE(b.direct_catalog_product_id, scc.id_producto_catalogo) AS source_catalog_product_id,
            CASE
                WHEN COALESCE(ris.overrides_json->>'catalog_decision', '') IN ('approve', 'discard') THEN ris.overrides_json->>'catalog_decision'
                WHEN COALESCE((ris.overrides_json->>'skip_catalog')::boolean, false) = true THEN 'discard'
                ELSE NULL
            END AS catalog_decision,
            NULLIF(BTRIM(ris.overrides_json->>'approved_catalog_product_id'), '') AS approved_catalog_product_id,
            (tgt.target_publicacion_id IS NOT NULL) AS replicated_in_target,
            tgt.target_publicacion_id,
            tgt.target_item_id,
            COALESCE(sus.group_cond_count, 1)::integer AS source_conditions_count,
            CASE
                WHEN tgt.target_publicacion_id IS NULL THEN 0
                ELSE GREATEST(1, COALESCE(duc.cond_count, 1))::integer
            END AS target_conditions_count,
            CASE
                WHEN b.user_product_id IS NULL THEN '[]'::jsonb
                ELSE COALESCE(
                    (
                        SELECT JSONB_AGG(el)
                        FROM JSONB_ARRAY_ELEMENTS(sus.all_conds_json) el
                        WHERE el->>'external_item_id' <> b.external_item_id
                    ),
                    '[]'::jsonb
                )
            END AS associated_conditions_json,
            COALESCE(ris.overrides_json->'linked_conditions', '[]'::jsonb) AS linked_conditions_selected_json,
            -- 6 Estaciones booleanas
            (sm.articulo_id IS NOT NULL) AS stage_mapeo,
            (b.status_externo <> 'under_review' AND COALESCE(art.codigo_sat, '') ~ '^[0-9]{8}$') AS stage_calidad,
            (
                b.ultima_auditoria_precio_el IS NOT NULL
                AND COALESCE(calc.pricing_categoria, '') <> 'perdida'
            ) AS stage_precio,
            (
                CASE
                    WHEN COALESCE(ris.overrides_json->>'catalog_decision', '') IN ('approve', 'discard')
                      OR COALESCE((ris.overrides_json->>'skip_catalog')::boolean, false) = true THEN true
                    WHEN COALESCE(b.direct_catalog_product_id, scc.id_producto_catalogo) IS NULL
                      AND NULLIF(BTRIM(COALESCE(b.gtin, '')), '') IS NULL THEN true
                    ELSE false
                END
            ) AS stage_catalogo,
            (tgt.target_publicacion_id IS NOT NULL) AS stage_replica,
            (
                tgt.target_publicacion_id IS NOT NULL
                AND (
                    COALESCE(sus.group_cond_count, 1) <= 1
                    OR GREATEST(1, COALESCE(duc.cond_count, 1)) >= COALESCE(sus.group_cond_count, 1)
                )
            ) AS stage_condiciones
        FROM src_bases b
        LEFT JOIN src_maps sm ON sm.publicacion_id = b.id
        LEFT JOIN public.articulos art ON art.articulo_id = sm.articulo_id
        LEFT JOIN public.inventory_snapshot inv ON inv.sku = sm.articulo_id
        LEFT JOIN public.publication_pricing_drafts d ON d.publicacion_id = b.id
        LEFT JOIN LATERAL (
            SELECT
                ROUND(COALESCE((d.details->>'subtotal')::numeric, d.draft_price), 2) AS precio_equilibrio,
                CASE
                    WHEN d.draft_price > 0 AND d.pricing_status <> 'missing_cost'
                    THEN COALESCE(b.precio_venta, 0) - ROUND(COALESCE((d.details->>'subtotal')::numeric, d.draft_price), 2)
                    ELSE NULL
                END AS gap_dinero,
                CASE
                    WHEN d.draft_price IS NULL OR d.draft_price <= 0 OR d.pricing_status = 'missing_cost' THEN 'sin_auditar'
                    WHEN COALESCE(b.precio_venta, 0) <= 0 THEN 'perdida'
                    WHEN (COALESCE(b.precio_venta, 0) - ROUND(COALESCE((d.details->>'subtotal')::numeric, d.draft_price), 2)) < 0 THEN 'perdida'
                    WHEN (COALESCE(b.precio_venta, 0) - ROUND(COALESCE((d.details->>'subtotal')::numeric, d.draft_price), 2)) > 0 THEN 'sobreprecio'
                    ELSE 'alineado'
                END AS pricing_categoria
        ) calc ON true
        LEFT JOIN src_cat_children scc ON b.direct_catalog_product_id IS NULL AND scc.par_item_id = b.external_item_id
        LEFT JOIN public.replication_item_state ris
          ON ris.target_marketplace_id = p_target_marketplace_id
         AND ris.source_publicacion_id = b.id
        LEFT JOIN src_up_stats sus ON sus.up_group_key = b.up_group_key
        LEFT JOIN dst_by_sig dsig ON sm.comp_sig IS NOT NULL AND dsig.comp_sig = sm.comp_sig
        LEFT JOIN dst_by_sku dsku
          ON dsig.target_publicacion_id IS NULL
         AND COALESCE(NULLIF(BTRIM(b.seller_custom_field), ''), NULLIF(BTRIM(b.seller_sku), '')) IS NOT NULL
         AND COALESCE(NULLIF(BTRIM(b.seller_custom_field), ''), NULLIF(BTRIM(b.seller_sku), '')) !~ '^[0-9a-fA-F]{8}$'
         AND dsku.sku_norm = UPPER(COALESCE(NULLIF(BTRIM(b.seller_custom_field), ''), NULLIF(BTRIM(b.seller_sku), '')))
        LEFT JOIN dst_by_gtin dgtin
          ON dsig.target_publicacion_id IS NULL
         AND dsku.target_publicacion_id IS NULL
         AND (b.es_bundle OR COALESCE(sm.comp_count, 0) > 1) = false
         AND BTRIM(COALESCE(b.gtin, '')) ~ '^[0-9]{8,14}$'
         AND dgtin.gtin = BTRIM(b.gtin)
        LEFT JOIN LATERAL (
            SELECT
                COALESCE(dsig.target_publicacion_id, dsku.target_publicacion_id, dgtin.target_publicacion_id) AS target_publicacion_id,
                COALESCE(dsig.target_item_id, dsku.target_item_id, dgtin.target_item_id) AS target_item_id,
                COALESCE(dsig.target_up, dsku.target_up, dgtin.target_up) AS target_up
        ) tgt ON true
        LEFT JOIN dst_up_counts duc ON duc.user_product_id = tgt.target_up
        WHERE COALESCE(ris.excluded, false) = false
          AND (
              NOT COALESCE(p_only_with_stock, false)
              OR COALESCE(
                  CASE
                      WHEN art.articulo_id IS NULL THEN NULL
                      ELSE GREATEST(0, COALESCE(inv.physical_stock, 0) + COALESCE(inv.dropship_stock, 0) - COALESCE(inv.reserved_stock, 0))
                  END,
                  b.stock_publicado,
                  0
              ) > 0
          )
          AND (
              NULLIF(BTRIM(p_search), '') IS NULL
              OR b.titulo ILIKE '%' || BTRIM(p_search) || '%'
              OR b.external_item_id ILIKE '%' || BTRIM(p_search) || '%'
              OR COALESCE(b.seller_sku, '') ILIKE '%' || BTRIM(p_search) || '%'
              OR COALESCE(b.seller_custom_field, '') ILIKE '%' || BTRIM(p_search) || '%'
              OR COALESCE(b.brand, '') ILIKE '%' || BTRIM(p_search) || '%'
              OR COALESCE(b.model, '') ILIKE '%' || BTRIM(p_search) || '%'
              OR COALESCE(sm.articulo_id, '') ILIKE '%' || BTRIM(p_search) || '%'
          )
    ),
    kpis AS MATERIALIZED (
        SELECT
            COUNT(*)::bigint AS kpi_total,
            COUNT(*) FILTER (WHERE NOT replicated_in_target AND stage_mapeo AND stage_calidad AND stage_precio AND stage_catalogo)::bigint AS kpi_ready_to_replicate,
            COUNT(*) FILTER (WHERE NOT stage_mapeo)::bigint AS kpi_missing_mapping,
            COUNT(*) FILTER (WHERE NOT stage_precio)::bigint AS kpi_missing_price,
            COUNT(*) FILTER (WHERE stage_mapeo AND COALESCE(articulo_codigo_sat, '') !~ '^[0-9]{8}$')::bigint AS kpi_missing_sat,
            COUNT(*) FILTER (WHERE NOT stage_catalogo)::bigint AS kpi_missing_catalog,
            COUNT(*) FILTER (WHERE replicated_in_target AND NOT stage_condiciones)::bigint AS kpi_missing_conditions,
            COUNT(*) FILTER (WHERE status_externo = 'under_review')::bigint AS kpi_under_review
        FROM evaluated
    ),
    filtered AS (
        SELECT
            ev.*,
            (
                (CASE WHEN ev.stage_mapeo THEN 1 ELSE 0 END)
                + (CASE WHEN ev.stage_calidad THEN 1 ELSE 0 END)
                + (CASE WHEN ev.stage_precio THEN 1 ELSE 0 END)
                + (CASE WHEN ev.stage_catalogo THEN 1 ELSE 0 END)
                + (CASE WHEN ev.stage_replica THEN 1 ELSE 0 END)
                + (CASE WHEN ev.stage_condiciones THEN 1 ELSE 0 END)
            )::integer AS completed_stages,
            CASE
                WHEN NOT ev.stage_mapeo THEN 'mapear'
                WHEN ev.status_externo = 'under_review' THEN 'revisar_bloqueo'
                WHEN COALESCE(ev.articulo_codigo_sat, '') !~ '^[0-9]{8}$' THEN 'completar_sat'
                WHEN NOT ev.stage_precio THEN 'auditar_precio'
                WHEN NOT ev.stage_catalogo THEN 'validar_catalogo'
                WHEN NOT ev.replicated_in_target THEN 'replicar'
                WHEN NOT ev.stage_condiciones THEN 'agregar_condiciones'
                ELSE 'completa'
            END AS next_action
        FROM evaluated ev
        WHERE COALESCE(p_stage_filter, 'all') = 'all'
           OR (p_stage_filter = 'ready_to_replicate' AND NOT ev.replicated_in_target AND ev.stage_mapeo AND ev.stage_calidad AND ev.stage_precio AND ev.stage_catalogo)
           OR (p_stage_filter = 'missing_mapping' AND NOT ev.stage_mapeo)
           OR (p_stage_filter = 'missing_price' AND NOT ev.stage_precio)
           OR (p_stage_filter = 'missing_sat' AND ev.stage_mapeo AND COALESCE(ev.articulo_codigo_sat, '') !~ '^[0-9]{8}$')
           OR (p_stage_filter = 'missing_catalog' AND NOT ev.stage_catalogo)
           OR (p_stage_filter = 'missing_conditions' AND ev.replicated_in_target AND NOT ev.stage_condiciones)
           OR (p_stage_filter = 'under_review' AND ev.status_externo = 'under_review')
    )
    SELECT
        f.publicacion_id,
        f.external_item_id,
        f.titulo,
        f.url_imagen,
        f.permalink,
        f.precio_venta,
        f.stock_publicado,
        f.status_externo,
        f.listing_type_id,
        f.category_id,
        f.logistic_type,
        f.free_shipping,
        f.seller_sku,
        f.brand,
        f.model,
        f.gtin,
        f.es_bundle,
        f.esta_mapeado,
        f.pictures_count,
        f.health,
        f.user_product_id,
        f.sold_quantity,
        f.articulo_id,
        f.cantidad_requerida,
        f.articulo_nombre,
        f.articulo_codigo_sat,
        f.local_stock,
        f.pricing_categoria,
        f.draft_price,
        f.precio_equilibrio,
        f.gap_dinero,
        f.ultima_auditoria_precio_el,
        f.ultima_auditoria_pub_el,
        f.source_catalog_product_id,
        f.catalog_decision,
        f.approved_catalog_product_id,
        f.replicated_in_target,
        f.target_publicacion_id,
        f.target_item_id,
        f.source_conditions_count,
        f.target_conditions_count,
        f.associated_conditions_json,
        f.linked_conditions_selected_json,
        f.stage_mapeo,
        f.stage_calidad,
        f.stage_precio,
        f.stage_catalogo,
        f.stage_replica,
        f.stage_condiciones,
        f.completed_stages,
        f.next_action,
        COUNT(*) OVER()::bigint AS total_count,
        k.kpi_total,
        k.kpi_ready_to_replicate,
        k.kpi_missing_mapping,
        k.kpi_missing_price,
        k.kpi_missing_sat,
        k.kpi_missing_catalog,
        k.kpi_missing_conditions,
        k.kpi_under_review
    FROM filtered f
    CROSS JOIN kpis k
    ORDER BY
        (COALESCE(f.local_stock, f.stock_publicado, 0) > 0) DESC,
        f.sold_quantity DESC,
        f.completed_stages DESC,
        f.titulo ASC
    LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 200)
    OFFSET GREATEST(COALESCE(p_offset, 0), 0);
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.fn_mesa_trabajo_publicaciones(UUID, UUID, TEXT, BOOLEAN, TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_mesa_trabajo_publicaciones(UUID, UUID, TEXT, BOOLEAN, TEXT, INTEGER, INTEGER) TO service_role;
