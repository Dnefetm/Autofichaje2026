-- 20261219000001: Priorizar stock físico en bodega (0 días de preparación) y agregar
-- dias_preparacion configurable por proveedor (default DAI Autopartes = 4 días).
-- Gate DDL: SECURITY DEFINER, SET search_path = '', tablas calificadas public.*,
-- REVOKE EXECUTE FROM PUBLIC, anon, authenticated; GRANT TO service_role.

ALTER TABLE public.politica_stock
    ADD COLUMN IF NOT EXISTS priorizar_bodega boolean NOT NULL DEFAULT true;

ALTER TABLE public.politica_stock
    ADD COLUMN IF NOT EXISTS dias_preparacion integer NOT NULL DEFAULT 0;

DO $chk$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'politica_stock_dias_preparacion_check'
          AND conrelid = 'public.politica_stock'::regclass
    ) THEN
        ALTER TABLE public.politica_stock
            ADD CONSTRAINT politica_stock_dias_preparacion_check
            CHECK (dias_preparacion BETWEEN 0 AND 60);
    END IF;
END;
$chk$;

-- Configuración inicial solicitada para DAI Autopartes:
-- Bodega > 0 => stock real + 0 días + sincronizar_stock = true
-- Bodega = 0 => política fija (10) + 4 días de preparación (editable en /reglas)
UPDATE public.politica_stock
SET priorizar_bodega = true,
    dias_preparacion = 4,
    actualizado_el = NOW()
WHERE proveedor = 'DAI Autopartes';

CREATE OR REPLACE FUNCTION public.fn_stock_publicable(
    p_articulo_id text,
    p_proveedor text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_proveedor text := p_proveedor;
    v_fisico integer := 0;
    v_modo text;
    v_stock_fijo integer;
    v_fraccion numeric;
    v_priorizar_bodega boolean;
    v_dias_prep integer;
    v_stock integer;
BEGIN
    -- Stock físico real disponible en bodega (inventory_snapshot.sku = articulo_id)
    SELECT GREATEST(0, COALESCE(SUM(COALESCE(s.physical_stock, 0) - COALESCE(s.reserved_stock, 0)), 0))::integer
      INTO v_fisico
    FROM public.inventory_snapshot s
    WHERE s.sku = p_articulo_id;

    IF v_proveedor IS NULL THEN
        SELECT pa.proveedor INTO v_proveedor
        FROM public.proveedor_articulos_alias pa
        WHERE pa.articulo_id = p_articulo_id
        ORDER BY pa.locked DESC, pa.ultima_vez_visto DESC NULLS LAST
        LIMIT 1;
    END IF;

    SELECT ps.modo, ps.stock_fijo, ps.fraccion_maxima, ps.priorizar_bodega, ps.dias_preparacion
      INTO v_modo, v_stock_fijo, v_fraccion, v_priorizar_bodega, v_dias_prep
    FROM public.politica_stock ps
    WHERE ps.proveedor = v_proveedor AND ps.activo = true
    LIMIT 1;

    -- Regla 1: Si existe stock físico en bodega y la política prioriza bodega (default true),
    -- publicar stock físico real con 0 días de preparación (envío inmediato).
    IF COALESCE(v_priorizar_bodega, true) = true AND v_fisico > 0 AND COALESCE(v_modo, '') <> 'manual' THEN
        RETURN jsonb_build_object(
            'stock', v_fisico,
            'modo', 'fisico_bodega',
            'dias_preparacion', 0,
            'stock_bodega', v_fisico
        );
    END IF;

    IF v_modo IS NULL OR v_modo IN ('fisico', 'manual') THEN
        RETURN jsonb_build_object(
            'stock', NULL,
            'modo', COALESCE(v_modo, 'sin_politica'),
            'dias_preparacion', 0,
            'stock_bodega', v_fisico
        );
    END IF;

    IF v_modo = 'fijo' THEN
        RETURN jsonb_build_object(
            'stock', GREATEST(0, COALESCE(v_stock_fijo, 0)),
            'modo', v_modo,
            'dias_preparacion', GREATEST(0, LEAST(60, COALESCE(v_dias_prep, 0))),
            'stock_bodega', v_fisico
        );
    END IF;

    IF v_modo = 'proveedor' THEN
        SELECT cp.stock INTO v_stock
        FROM public.proveedor_articulos_alias pa
        JOIN public.catalogo_proveedor cp
            ON cp.proveedor = pa.proveedor
            AND cp.sku_norm = public.fn_sku_norm(COALESCE(pa.modelo_excel, ''))
        WHERE pa.articulo_id = p_articulo_id
        ORDER BY pa.locked DESC, cp.actualizado_el DESC
        LIMIT 1;

        v_stock := GREATEST(0, COALESCE(v_stock, 0));
        RETURN jsonb_build_object(
            'stock',
            CASE WHEN v_stock > 0 THEN GREATEST(1, floor(v_stock * COALESCE(v_fraccion, 0.2))) ELSE 0 END,
            'modo', v_modo,
            'dias_preparacion', GREATEST(0, LEAST(60, COALESCE(v_dias_prep, 0))),
            'stock_bodega', v_fisico
        );
    END IF;

    RETURN jsonb_build_object(
        'stock', NULL,
        'modo', v_modo,
        'dias_preparacion', 0,
        'stock_bodega', v_fisico
    );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.fn_stock_publicable(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_stock_publicable(text, text) TO service_role;
