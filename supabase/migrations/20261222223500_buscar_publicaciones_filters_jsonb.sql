-- Migración: agregar p_filters jsonb a public.buscar_publicaciones para aplicar
-- todos los filtros del sidebar de Vitrinas en SQL antes de LIMIT/OFFSET y devolver total_count real.
-- Cumple Gate DDL: SECURITY DEFINER con SET search_path = '' y REVOKE/GRANT explícitos.

BEGIN;

DROP FUNCTION IF EXISTS public.buscar_publicaciones(text, uuid, integer, integer);

CREATE OR REPLACE FUNCTION public.buscar_publicaciones(
  p_term text,
  p_marketplace_id uuid DEFAULT NULL::uuid,
  p_limit integer DEFAULT 100,
  p_offset integer DEFAULT 0,
  p_filters jsonb DEFAULT '{}'::jsonb
)
RETURNS TABLE(
  id uuid,
  external_item_id text,
  external_variation_id text,
  titulo text,
  tipo_publicacion text,
  status_externo text,
  listing_type_id text,
  precio_venta numeric,
  sold_quantity integer,
  stock_publicado integer,
  health double precision,
  seller_custom_field text,
  seller_sku text,
  brand text,
  url_imagen text,
  par_item_id text,
  id_producto_catalogo text,
  catalog_count integer,
  associated_count integer,
  posible_eliminada boolean,
  es_bundle boolean,
  free_shipping boolean,
  logistic_type text,
  original_price numeric,
  domain_id text,
  condition text,
  tags text[],
  permalink text,
  esta_mapeado boolean,
  marketplace_id uuid,
  sync_disabled boolean,
  model text,
  ean text,
  gtin text,
  upc text,
  variation_attributes jsonb,
  comision_porcentaje numeric,
  visits_30d integer,
  relevance_score integer,
  total_count bigint
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  WITH params AS (
    SELECT
      lower(btrim(COALESCE(p_term, ''))) AS term,
      btrim(COALESCE(p_term, '')) AS raw_term,
      COALESCE(p_filters, '{}'::jsonb) AS f,
      COALESCE(NULLIF(btrim(COALESCE(p_filters, '{}'::jsonb)->>'mapeoFilter'), ''), 'all') AS mapeo_filter,
      CASE
        WHEN jsonb_typeof(COALESCE(p_filters, '{}'::jsonb)->'posiblesEliminadas') = 'boolean'
          THEN (COALESCE(p_filters, '{}'::jsonb)->>'posiblesEliminadas')::boolean
        ELSE false
      END AS posibles_eliminadas,
      CASE
        WHEN jsonb_typeof(COALESCE(p_filters, '{}'::jsonb)->'statusExterno') = 'array'
          THEN ARRAY(SELECT jsonb_array_elements_text(COALESCE(p_filters, '{}'::jsonb)->'statusExterno'))
        ELSE ARRAY[]::text[]
      END AS status_externo,
      CASE
        WHEN jsonb_typeof(COALESCE(p_filters, '{}'::jsonb)->'tipoPublicacion') = 'array'
          THEN ARRAY(SELECT jsonb_array_elements_text(COALESCE(p_filters, '{}'::jsonb)->'tipoPublicacion'))
        ELSE ARRAY[]::text[]
      END AS tipo_publicacion,
      COALESCE(NULLIF(btrim(COALESCE(p_filters, '{}'::jsonb)->>'bundleFilter'), ''), 'all') AS bundle_filter,
      CASE
        WHEN jsonb_typeof(COALESCE(p_filters, '{}'::jsonb)->'brands') = 'array'
          THEN ARRAY(SELECT jsonb_array_elements_text(COALESCE(p_filters, '{}'::jsonb)->'brands'))
        ELSE ARRAY[]::text[]
      END AS brands,
      CASE
        WHEN jsonb_typeof(COALESCE(p_filters, '{}'::jsonb)->'domainIds') = 'array'
          THEN ARRAY(SELECT jsonb_array_elements_text(COALESCE(p_filters, '{}'::jsonb)->'domainIds'))
        ELSE ARRAY[]::text[]
      END AS domain_ids,
      CASE
        WHEN jsonb_typeof(COALESCE(p_filters, '{}'::jsonb)->'listingTypes') = 'array'
          THEN ARRAY(SELECT jsonb_array_elements_text(COALESCE(p_filters, '{}'::jsonb)->'listingTypes'))
        ELSE ARRAY[]::text[]
      END AS listing_types,
      CASE
        WHEN jsonb_typeof(COALESCE(p_filters, '{}'::jsonb)->'logisticTypes') = 'array'
          THEN ARRAY(SELECT jsonb_array_elements_text(COALESCE(p_filters, '{}'::jsonb)->'logisticTypes'))
        ELSE ARRAY[]::text[]
      END AS logistic_types,
      CASE
        WHEN jsonb_typeof(COALESCE(p_filters, '{}'::jsonb)->'freeShipping') = 'boolean'
          THEN (COALESCE(p_filters, '{}'::jsonb)->>'freeShipping')::boolean
        ELSE NULL::boolean
      END AS free_shipping,
      NULLIF(btrim(COALESCE(p_filters, '{}'::jsonb)->>'condition'), '') AS condition,
      CASE
        WHEN jsonb_typeof(COALESCE(p_filters, '{}'::jsonb)->'priceMin') = 'number'
          THEN (COALESCE(p_filters, '{}'::jsonb)->>'priceMin')::numeric
        ELSE NULL::numeric
      END AS price_min,
      CASE
        WHEN jsonb_typeof(COALESCE(p_filters, '{}'::jsonb)->'priceMax') = 'number'
          THEN (COALESCE(p_filters, '{}'::jsonb)->>'priceMax')::numeric
        ELSE NULL::numeric
      END AS price_max,
      NULLIF(btrim(COALESCE(p_filters, '{}'::jsonb)->>'healthRange'), '') AS health_range,
      NULLIF(btrim(COALESCE(p_filters, '{}'::jsonb)->>'salesRange'), '') AS sales_range,
      NULLIF(btrim(COALESCE(p_filters, '{}'::jsonb)->>'stockRange'), '') AS stock_range,
      COALESCE(NULLIF(btrim(COALESCE(p_filters, '{}'::jsonb)->>'auditoriaPrecioFilter'), ''), 'all') AS auditoria_precio,
      COALESCE(NULLIF(btrim(COALESCE(p_filters, '{}'::jsonb)->>'brechaPrecioFilter'), ''), 'all') AS brecha_precio
  ),
  scored AS (
    SELECT
      pe.id,
      pe.sold_quantity,
      CASE
        WHEN lower(pe.seller_custom_field) = q.term
          OR lower(pe.seller_sku) = q.term
          OR lower(pe.external_item_id) = q.term
          OR lower(pe.inventory_id) = q.term
        THEN 100
        WHEN lower(pe.ean) = q.term
          OR lower(pe.gtin) = q.term
          OR lower(pe.upc) = q.term
        THEN 95
        WHEN lower(pe.model) = q.term
        THEN 90
        WHEN strpos(lower(COALESCE(pe.seller_custom_field, '')), q.term) = 1
          OR strpos(lower(COALESCE(pe.seller_sku, '')), q.term) = 1
          OR strpos(lower(COALESCE(pe.inventory_id, '')), q.term) = 1
        THEN 80
        WHEN strpos(lower(COALESCE(pe.external_item_id, '')), q.term) = 1
        THEN 60
        WHEN strpos(lower(COALESCE(pe.model, '')), q.term) = 1
        THEN 50
        WHEN strpos(lower(COALESCE(pe.titulo, '')), q.term) > 0
        THEN 20
        WHEN strpos(lower(COALESCE(pe.brand, '')), q.term) > 0
        THEN 15
        WHEN strpos(lower(COALESCE(pe.model, '')), q.term) > 0
        THEN 10
        ELSE 10
      END AS relevance_score
    FROM public.publicaciones_externas pe
    CROSS JOIN params q
    WHERE
      (p_marketplace_id IS NULL OR pe.marketplace_id = p_marketplace_id)
      AND pe.external_variation_id = '0'
      AND NOT ('private' = ANY(COALESCE(pe.channels, '{}'::text[])) AND NOT ('marketplace' = ANY(COALESCE(pe.channels, '{}'::text[]))))
      AND (
        pe.titulo                 ILIKE '%' || q.raw_term || '%'
        OR pe.brand               ILIKE '%' || q.raw_term || '%'
        OR pe.model               ILIKE '%' || q.raw_term || '%'
        OR pe.external_item_id    ILIKE q.raw_term || '%'
        OR pe.inventory_id        ILIKE q.raw_term || '%'
        OR pe.seller_custom_field ILIKE q.raw_term || '%'
        OR pe.seller_sku          ILIKE q.raw_term || '%'
        OR pe.ean                 = q.raw_term
        OR pe.gtin                = q.raw_term
        OR pe.upc                 = q.raw_term
      )
      -- Filtro: Mapeo a Bodega
      AND (
        q.mapeo_filter = 'all'
        OR (q.mapeo_filter = 'mapped'   AND pe.esta_mapeado = true)
        OR (q.mapeo_filter = 'unmapped' AND COALESCE(pe.esta_mapeado, false) = false)
      )
      -- Filtro: Posibles eliminadas / Estado en MeLi
      AND (
        CASE
          WHEN q.posibles_eliminadas THEN pe.posible_eliminada = true
          WHEN COALESCE(cardinality(q.status_externo), 0) > 0 THEN pe.status_externo = ANY(q.status_externo)
          ELSE pe.status_externo IN ('active', 'paused', 'under_review')
        END
      )
      -- Filtro: Tipo de publicación
      AND (
        COALESCE(cardinality(q.tipo_publicacion), 0) = 0
        OR pe.tipo_publicacion = ANY(q.tipo_publicacion)
      )
      -- Filtro: Bundles / Kits
      AND (
        q.bundle_filter = 'all'
        OR (q.bundle_filter = 'only_bundles' AND COALESCE(pe.tags, ARRAY[]::text[]) @> ARRAY['bundle']::text[])
        OR (q.bundle_filter = 'hide_bundles' AND NOT (COALESCE(pe.tags, ARRAY[]::text[]) @> ARRAY['bundle']::text[]))
      )
      -- Filtros de facetas
      AND (COALESCE(cardinality(q.brands), 0) = 0 OR pe.brand = ANY(q.brands))
      AND (COALESCE(cardinality(q.domain_ids), 0) = 0 OR pe.domain_id = ANY(q.domain_ids))
      AND (COALESCE(cardinality(q.listing_types), 0) = 0 OR pe.listing_type_id = ANY(q.listing_types))
      AND (COALESCE(cardinality(q.logistic_types), 0) = 0 OR pe.logistic_type = ANY(q.logistic_types))
      AND (q.free_shipping IS NULL OR pe.free_shipping = q.free_shipping)
      AND (q.condition IS NULL OR pe.condition = q.condition)
      AND (q.price_min IS NULL OR pe.precio_venta >= q.price_min)
      AND (q.price_max IS NULL OR pe.precio_venta <= q.price_max)
      -- Filtro: Salud
      AND (
        q.health_range IS NULL
        OR (q.health_range = 'high'   AND pe.health >= 0.7)
        OR (q.health_range = 'medium' AND pe.health >= 0.4 AND pe.health < 0.7)
        OR (q.health_range = 'low'    AND pe.health < 0.4)
        OR (q.health_range = 'none'   AND pe.health IS NULL)
      )
      -- Filtro: Ventas acumuladas
      AND (
        q.sales_range IS NULL
        OR (q.sales_range = '0'     AND COALESCE(pe.sold_quantity, 0) = 0)
        OR (q.sales_range = '1-10'  AND pe.sold_quantity BETWEEN 1 AND 10)
        OR (q.sales_range = '11-50' AND pe.sold_quantity BETWEEN 11 AND 50)
        OR (q.sales_range = '50+'   AND pe.sold_quantity >= 51)
      )
      -- Filtro: Stock (Full usa stock_full cuando solo está seleccionado fulfillment)
      AND (
        q.stock_range IS NULL
        OR (
          CASE
            WHEN q.logistic_types = ARRAY['fulfillment']::text[] THEN pe.stock_full
            ELSE pe.stock_publicado
          END
        ) IS NOT NULL
        AND (
          CASE
            WHEN q.stock_range = '0' THEN (
              CASE WHEN q.logistic_types = ARRAY['fulfillment']::text[] THEN pe.stock_full ELSE pe.stock_publicado END
            ) = 0
            WHEN q.stock_range = '1-5' THEN (
              CASE WHEN q.logistic_types = ARRAY['fulfillment']::text[] THEN pe.stock_full ELSE pe.stock_publicado END
            ) BETWEEN 1 AND 5
            WHEN q.stock_range = '6-20' THEN (
              CASE WHEN q.logistic_types = ARRAY['fulfillment']::text[] THEN pe.stock_full ELSE pe.stock_publicado END
            ) BETWEEN 6 AND 20
            WHEN q.stock_range = '20+' THEN (
              CASE WHEN q.logistic_types = ARRAY['fulfillment']::text[] THEN pe.stock_full ELSE pe.stock_publicado END
            ) >= 21
            ELSE true
          END
        )
      )
      -- Filtro: Auditoría de precio
      AND (
        q.auditoria_precio = 'all'
        OR (q.auditoria_precio = 'sin_auditar' AND pe.ultima_auditoria_precio_el IS NULL)
        OR (q.auditoria_precio = 'mas_7_dias'  AND pe.ultima_auditoria_precio_el IS NOT NULL AND pe.ultima_auditoria_precio_el < (now() - interval '7 days'))
        OR (q.auditoria_precio = 'auditado'    AND pe.ultima_auditoria_precio_el >= (now() - interval '7 days'))
      )
      -- Filtro: Brecha de precio con motor (costo activo)
      AND (
        q.brecha_precio = 'all'
        OR EXISTS (
          SELECT 1
          FROM public.publication_pricing_drafts d
          WHERE d.publicacion_id = pe.id
            AND d.draft_price > 0
            AND d.pricing_status <> 'missing_cost'
            AND (
              q.brecha_precio = 'con_costo'
              OR (q.brecha_precio = 'sin_precio'  AND COALESCE(pe.precio_venta, 0) <= 0)
              OR (q.brecha_precio = 'perdida'     AND COALESCE(pe.precio_venta, 0) > 0 AND pe.precio_venta < d.draft_price)
              OR (q.brecha_precio = 'sobreprecio' AND COALESCE(pe.precio_venta, 0) > 0 AND pe.precio_venta > d.draft_price)
              OR (q.brecha_precio = 'alineado'    AND COALESCE(pe.precio_venta, 0) = d.draft_price)
            )
        )
      )
  ),
  totals AS (
    SELECT COUNT(*)::bigint AS total_count
    FROM scored
  ),
  top_page AS MATERIALIZED (
    SELECT s.id, s.relevance_score
    FROM scored s
    ORDER BY s.relevance_score DESC, s.sold_quantity DESC NULLS LAST, s.id ASC
    LIMIT GREATEST(COALESCE(p_limit, 100), 1)
    OFFSET GREATEST(COALESCE(p_offset, 0), 0)
  )
  SELECT
    pe.id, pe.external_item_id, pe.external_variation_id,
    pe.titulo, pe.tipo_publicacion, pe.status_externo,
    pe.listing_type_id, pe.precio_venta, pe.sold_quantity,
    pe.stock_publicado, pe.health, pe.seller_custom_field,
    pe.seller_sku, pe.brand, pe.url_imagen, pe.par_item_id,
    pe.id_producto_catalogo, pe.catalog_count, pe.associated_count,
    pe.posible_eliminada,
    pe.es_bundle, pe.free_shipping, pe.logistic_type,
    pe.original_price, pe.domain_id, pe.condition,
    pe.tags, pe.permalink, pe.esta_mapeado, pe.marketplace_id,
    pe.sync_disabled, pe.model, pe.ean, pe.gtin, pe.upc, pe.variation_attributes,
    pe.comision_porcentaje, pe.visits_30d,
    tp.relevance_score,
    t.total_count
  FROM top_page tp
  JOIN public.publicaciones_externas pe ON pe.id = tp.id
  CROSS JOIN totals t
  ORDER BY tp.relevance_score DESC, pe.sold_quantity DESC NULLS LAST, pe.id ASC;
$function$;

REVOKE ALL ON FUNCTION public.buscar_publicaciones(text, uuid, integer, integer, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.buscar_publicaciones(text, uuid, integer, integer, jsonb) TO anon, authenticated, service_role;

COMMIT;
