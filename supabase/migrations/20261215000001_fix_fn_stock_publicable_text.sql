-- 20261215000001: Corregir firma fn_stock_publicable (uuid -> text) + Gate DDL.
-- articulos.articulo_id y proveedor_articulos_alias.articulo_id son TEXT (UUID o hex 8 chars).
-- Se elimina la firma vieja (uuid, text) para evitar sobrecarga ambigua y se restringe EXECUTE a service_role.

DROP FUNCTION IF EXISTS public.fn_stock_publicable(uuid, text);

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
    v_modo text;
    v_stock_fijo integer;
    v_fraccion numeric;
    v_stock integer;
BEGIN
    IF v_proveedor IS NULL THEN
        SELECT pa.proveedor INTO v_proveedor
        FROM public.proveedor_articulos_alias pa
        WHERE pa.articulo_id = p_articulo_id
        ORDER BY pa.locked DESC, pa.ultima_vez_visto DESC NULLS LAST
        LIMIT 1;
    END IF;

    SELECT ps.modo, ps.stock_fijo, ps.fraccion_maxima
    INTO v_modo, v_stock_fijo, v_fraccion
    FROM public.politica_stock ps
    WHERE ps.proveedor = v_proveedor AND ps.activo = true
    LIMIT 1;

    IF v_modo IS NULL OR v_modo IN ('fisico', 'manual') THEN
        RETURN jsonb_build_object('stock', NULL, 'modo', COALESCE(v_modo, 'sin_politica'));
    END IF;

    IF v_modo = 'fijo' THEN
        RETURN jsonb_build_object('stock', GREATEST(0, COALESCE(v_stock_fijo, 0)), 'modo', v_modo);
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
            'modo', v_modo
        );
    END IF;

    RETURN jsonb_build_object('stock', NULL, 'modo', v_modo);
END;
$$;

REVOKE EXECUTE ON FUNCTION public.fn_stock_publicable(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_stock_publicable(text, text) TO service_role;
