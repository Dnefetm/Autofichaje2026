import { supabase } from '@gestor/shared/lib/supabase';
import logger from '@gestor/shared/lib/logger';
import { refreshMeliTokenAtomic } from '@gestor/shared/lib/meli-token';

export class MeliTokenManager {
    private static readonly MARGIN_MS = 10 * 60 * 1000; // 10 minutos de margen

    /**
     * Verifica y renueva tokens que están por expirar (en los próximos 10 minutos)
     * delegando en el motor atómico único para evitar colisiones de refresh_token.
     */
    static async refreshExpiringTokens() {
        logger.info('Verificando tokens de Mercado Libre por vencer...');

        const bufferTime = new Date(Date.now() + this.MARGIN_MS);

        const { data: tokens, error } = await supabase
            .from('marketplace_tokens')
            .select('marketplace_id, expires_at, marketplace_configs!inner(marketplace, is_active)')
            .in('marketplace_configs.marketplace', ['meli', 'mercadolibre'])
            .eq('marketplace_configs.is_active', true)
            .lt('expires_at', bufferTime.toISOString());

        if (error) {
            logger.error({ error }, 'Error al consultar tokens por vencer en Supabase');
            return;
        }

        if (!tokens || tokens.length === 0) {
            logger.info('No hay tokens de MeLi por renovar en este momento.');
            return;
        }

        for (const token of tokens) {
            try {
                await refreshMeliTokenAtomic(token.marketplace_id, supabase, {
                    marginMs: this.MARGIN_MS,
                });
                logger.info({ marketplace_id: token.marketplace_id }, 'Token de Mercado Libre renovado con éxito');
            } catch (err: any) {
                logger.error({
                    marketplace_id: token.marketplace_id,
                    error: err?.message || err,
                }, 'Error crítico al renovar token de Mercado Libre');
            }
        }
    }
}
