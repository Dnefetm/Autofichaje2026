-- 20261215000004: Traer fn_auto_create_inventory_snapshot + trigger a Git,
-- recalcular stock real en AFTER INSERT ON articulos (evita race condition
-- cuando ingresos de AppSheet/Sheets llega antes que articulos) y backfill
-- idempotente de los 56 artículos desincronizados.

CREATE OR REPLACE FUNCTION public.fn_auto_create_inventory_snapshot()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
    PERFORM public.fn_recalcular_stock(NEW.articulo_id);
    RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.fn_auto_create_inventory_snapshot() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_auto_create_inventory_snapshot ON public.articulos;
CREATE TRIGGER trg_auto_create_inventory_snapshot
    AFTER INSERT ON public.articulos
    FOR EACH ROW
    EXECUTE FUNCTION public.fn_auto_create_inventory_snapshot();

-- Backfill idempotente: recalcula solo artículos donde inventory_snapshot difiere de
-- GREATEST(0, disponibles + ingresos - egresos).
DO $backfill$
DECLARE
    v_art_id text;
BEGIN
    FOR v_art_id IN
        WITH mov AS (
            SELECT articulo_id,
                   SUM(ing)::int AS total_ing,
                   SUM(egr)::int AS total_egr
            FROM (
                SELECT articulo_id, cantidad::int AS ing, 0 AS egr FROM public.ingresos
                UNION ALL
                SELECT articulo_id, 0 AS ing, cantidad::int AS egr FROM public.egresos
            ) x
            GROUP BY articulo_id
        )
        SELECT a.articulo_id
        FROM public.articulos a
        LEFT JOIN mov m ON m.articulo_id = a.articulo_id
        LEFT JOIN public.inventory_snapshot s ON s.sku = a.articulo_id
        WHERE COALESCE(s.physical_stock, 0) <>
              GREATEST(0, COALESCE(a.disponibles, 0) + COALESCE(m.total_ing, 0) - COALESCE(m.total_egr, 0))
    LOOP
        PERFORM public.fn_recalcular_stock(v_art_id);
    END LOOP;
END;
$backfill$;
