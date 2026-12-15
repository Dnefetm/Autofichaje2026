-- Puente/cache persistente de valores oficiales de compatibilidades vehiculares de Mercado Libre
-- (BRAND, CAR_AND_VAN_MODEL, YEAR) para evitar llamadas repetidas a top_values y prevenir
-- envios de textos sucios no resueltos que provocan HTTP 400.

CREATE TABLE IF NOT EXISTS public.meli_vehiculo_puente (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    domain_id text NOT NULL DEFAULT 'MLM-CARS_AND_VANS_FOR_COMPATIBILITIES',
    attr_id text NOT NULL CHECK (attr_id IN ('BRAND', 'CAR_AND_VAN_MODEL', 'YEAR')),
    parent_brand_id text NOT NULL DEFAULT '',
    parent_model_id text NOT NULL DEFAULT '',
    raw_key text NOT NULL,
    meli_value_id text NULL,
    meli_value_name text NULL,
    verified_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_meli_vehiculo_puente_uidx
    ON public.meli_vehiculo_puente (domain_id, attr_id, parent_brand_id, parent_model_id, raw_key);

CREATE INDEX IF NOT EXISTS idx_meli_vehiculo_puente_lookup
    ON public.meli_vehiculo_puente (domain_id, attr_id, parent_brand_id, raw_key);

-- Gate DDL obligatorio: RLS + bloqueo estricto a anon/authenticated
ALTER TABLE public.meli_vehiculo_puente ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.meli_vehiculo_puente FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.meli_vehiculo_puente TO service_role;
