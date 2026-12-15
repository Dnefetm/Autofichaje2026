-- 20261215000002: Limpiar duplicados históricos en ficha_imagenes y asegurar unicidad por (ficha_id, storage_path).
-- Preserva la fila más antigua (menor created_at, desempate por id) por cada par duplicado.

WITH ranked AS (
    SELECT
        id,
        ROW_NUMBER() OVER (
            PARTITION BY ficha_id, storage_path
            ORDER BY created_at ASC NULLS LAST, id ASC
        ) AS rn
    FROM public.ficha_imagenes
    WHERE storage_path IS NOT NULL
)
DELETE FROM public.ficha_imagenes
WHERE id IN (SELECT id FROM ranked WHERE rn > 1);

CREATE UNIQUE INDEX IF NOT EXISTS idx_ficha_imagenes_ficha_path_uidx
    ON public.ficha_imagenes (ficha_id, storage_path)
    WHERE storage_path IS NOT NULL;
