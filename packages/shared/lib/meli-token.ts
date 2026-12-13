import crypto from 'crypto';
import axios from 'axios';
import { encrypt, decrypt } from './crypto';

export interface TokenRefreshOptions {
    marginMs?: number;
    forceRefresh?: boolean;
}

interface TokenRow {
    access_token: string;
    refresh_token: string | null;
    expires_at: string;
    updated_at?: string | null;
}

const DEFAULT_MARGIN_MS = 5 * 60 * 1000;
const LOCK_TTL_MS = 20_000;
const LOCK_POLL_MAX = 6;
const LOCK_POLL_INTERVAL_MS = 500;
const MELI_OAUTH_URL = 'https://api.mercadolibre.com/oauth/token';

const inFlightRefreshes = new Map<string, Promise<string>>();

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function isTokenStillValid(expiresAtIso: string, marginMs: number): boolean {
    const expiresAt = new Date(expiresAtIso).getTime();
    if (!Number.isFinite(expiresAt)) return false;
    return Date.now() < expiresAt - marginMs;
}

async function readTokenRow(accountId: string, supabaseAdmin: any): Promise<TokenRow | null> {
    const { data, error } = await supabaseAdmin
        .from('marketplace_tokens')
        .select('access_token, refresh_token, expires_at, updated_at')
        .eq('marketplace_id', accountId)
        .single();

    if (error || !data) return null;
    return data as TokenRow;
}

async function acquireRefreshLock(supabaseAdmin: any, lockTopic: string, owner: string): Promise<boolean> {
    try {
        const nowIso = new Date().toISOString();
        const cutoffIso = new Date(Date.now() - LOCK_TTL_MS).toISOString();

        const { data: updated, error: updateErr } = await supabaseAdmin
            .from('webhook_config')
            .update({ label: owner, updated_at: nowIso })
            .eq('topic', lockTopic)
            .lt('updated_at', cutoffIso)
            .select('topic');

        if (!updateErr && updated && updated.length > 0) {
            return true;
        }

        const { data: existing, error: selectErr } = await supabaseAdmin
            .from('webhook_config')
            .select('topic')
            .eq('topic', lockTopic)
            .maybeSingle();

        if (!selectErr && !existing) {
            const { error: insertErr } = await supabaseAdmin
                .from('webhook_config')
                .insert({
                    topic: lockTopic,
                    window_seconds: 20,
                    dispatch_immediate: false,
                    enabled: true,
                    label: owner,
                    updated_at: nowIso,
                });
            return !insertErr;
        }

        return false;
    } catch {
        return false;
    }
}

async function releaseRefreshLock(supabaseAdmin: any, lockTopic: string, owner: string): Promise<void> {
    try {
        await supabaseAdmin
            .from('webhook_config')
            .update({ label: null, updated_at: '1970-01-01T00:00:00.000Z' })
            .eq('topic', lockTopic)
            .eq('label', owner);
    } catch {
        // Mejor esfuerzo: el TTL de 20s libera automáticamente locks huérfanos.
    }
}

async function resolveOAuthCredentials(
    accountId: string,
    supabaseAdmin: any
): Promise<{ clientId: string; clientSecret: string }> {
    let settingsClientId: string | undefined;
    let settingsClientSecret: string | undefined;

    try {
        const { data: config } = await supabaseAdmin
            .from('marketplace_configs')
            .select('settings')
            .eq('id', accountId)
            .maybeSingle();
        settingsClientId = config?.settings?.client_id;
        settingsClientSecret = config?.settings?.client_secret;
    } catch {
        // Fallback a env vars globales
    }

    const clientId = settingsClientId || process.env.MELI_CLIENT_ID || '';
    const clientSecret = settingsClientSecret || process.env.MELI_CLIENT_SECRET || '';

    if (!clientId || !clientSecret) {
        throw new Error(
            `Faltan credenciales OAuth (MELI_CLIENT_ID / MELI_CLIENT_SECRET) para la cuenta ${accountId}.`
        );
    }

    return { clientId, clientSecret };
}

async function executeAtomicRefresh(
    accountId: string,
    supabaseAdmin: any,
    options?: TokenRefreshOptions,
    initialRow?: TokenRow
): Promise<string> {
    const marginMs = options?.marginMs ?? DEFAULT_MARGIN_MS;
    const forceRefresh = Boolean(options?.forceRefresh);

    let row = initialRow ?? (await readTokenRow(accountId, supabaseAdmin));
    if (!row) {
        throw new Error(`Cuenta no vinculada o sin tokens en la base de datos (${accountId}). Re-autoriza en /settings.`);
    }

    if (!forceRefresh && isTokenStillValid(row.expires_at, marginMs)) {
        return decrypt(row.access_token);
    }

    const lockTopic = `oauth_refresh_lock:${accountId}`;
    const owner = crypto.randomUUID();
    let lockAcquired = await acquireRefreshLock(supabaseAdmin, lockTopic, owner);

    if (!lockAcquired) {
        for (let attempt = 0; attempt < LOCK_POLL_MAX; attempt++) {
            await sleep(LOCK_POLL_INTERVAL_MS);
            const fresh = await readTokenRow(accountId, supabaseAdmin);
            if (!fresh) continue;

            const updatedByOther = Boolean(fresh.updated_at && fresh.updated_at !== row.updated_at);
            if (isTokenStillValid(fresh.expires_at, marginMs) && (!forceRefresh || updatedByOther)) {
                return decrypt(fresh.access_token);
            }
        }

        lockAcquired = await acquireRefreshLock(supabaseAdmin, lockTopic, owner);
        if (!lockAcquired) {
            const lastCheck = await readTokenRow(accountId, supabaseAdmin);
            if (lastCheck && isTokenStillValid(lastCheck.expires_at, marginMs)) {
                return decrypt(lastCheck.access_token);
            }
            throw new Error(`Timeout esperando lock de renovación OAuth MeLi para cuenta ${accountId}.`);
        }
    }

    try {
        // Double-check tras adquirir el lock: otro worker pudo haber renovado justo antes.
        const latest = await readTokenRow(accountId, supabaseAdmin);
        if (latest) {
            const updatedByOther = Boolean(latest.updated_at && latest.updated_at !== row.updated_at);
            if (
                (!forceRefresh && isTokenStillValid(latest.expires_at, marginMs)) ||
                (forceRefresh && updatedByOther && isTokenStillValid(latest.expires_at, marginMs))
            ) {
                return decrypt(latest.access_token);
            }
            row = latest;
        }

        if (!row.refresh_token) {
            throw new Error(`No hay refresh_token guardado para la cuenta ${accountId}. Re-autoriza en /settings.`);
        }

        const currentRefreshToken = decrypt(row.refresh_token);
        const { clientId, clientSecret } = await resolveOAuthCredentials(accountId, supabaseAdmin);

        const body = new URLSearchParams({
            grant_type: 'refresh_token',
            client_id: clientId,
            client_secret: clientSecret,
            refresh_token: currentRefreshToken,
        });

        let freshTokens: any;
        try {
            const response = await axios.post(MELI_OAUTH_URL, body.toString(), {
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded',
                    Accept: 'application/json',
                },
                timeout: 10000,
            });
            freshTokens = response.data;
        } catch (err: any) {
            const meliError = err.response?.data?.error;
            if (meliError === 'invalid_grant' || err.response?.status === 400) {
                const afterErr = await readTokenRow(accountId, supabaseAdmin);
                if (
                    afterErr &&
                    afterErr.updated_at !== row.updated_at &&
                    isTokenStillValid(afterErr.expires_at, marginMs)
                ) {
                    return decrypt(afterErr.access_token);
                }
                throw new Error(`Token de refresh inválido para cuenta ${accountId}. Re-autorizar cuenta en /settings.`);
            }
            throw new Error(`Error al refrescar token de MeLi: ${err.response?.data?.message || err.message}`);
        }

        const { access_token, refresh_token: newRefreshToken, expires_in } = freshTokens;
        if (!access_token || !expires_in) {
            throw new Error(`Respuesta incompleta de MeLi al refrescar token para cuenta ${accountId}.`);
        }

        const nowIso = new Date().toISOString();
        const newExpiresAt = new Date(Date.now() + Number(expires_in) * 1000).toISOString();
        const encryptedRefresh = newRefreshToken ? encrypt(newRefreshToken) : row.refresh_token;

        const { error: updateErr } = await supabaseAdmin
            .from('marketplace_tokens')
            .update({
                access_token: encrypt(access_token),
                refresh_token: encryptedRefresh,
                expires_at: newExpiresAt,
                updated_at: nowIso,
            })
            .eq('marketplace_id', accountId);

        if (updateErr) {
            throw new Error(`Error al guardar token renovado para cuenta ${accountId}: ${updateErr.message}`);
        }

        return access_token;
    } finally {
        await releaseRefreshLock(supabaseAdmin, lockTopic, owner);
    }
}

/**
 * Fuente única para renovar tokens MeLi con mutex en memoria + lock distribuido en Supabase.
 */
export async function refreshMeliTokenAtomic(
    accountId: string,
    supabaseAdmin: any,
    options?: TokenRefreshOptions,
    initialRow?: TokenRow
): Promise<string> {
    const existing = inFlightRefreshes.get(accountId);
    if (existing) {
        return existing;
    }

    const promise = executeAtomicRefresh(accountId, supabaseAdmin, options, initialRow).finally(() => {
        inFlightRefreshes.delete(accountId);
    });

    inFlightRefreshes.set(accountId, promise);
    return promise;
}

/**
 * Obtiene un access_token válido para una cuenta de MeLi.
 * Ruta rápida sin locks si el token está vigente; si está próximo a vencer, usa refreshMeliTokenAtomic.
 */
export async function getValidAccessToken(
    accountId: string,
    supabaseAdmin: any,
    options?: TokenRefreshOptions
): Promise<string> {
    const marginMs = options?.marginMs ?? DEFAULT_MARGIN_MS;
    const forceRefresh = Boolean(options?.forceRefresh);

    const tokenRow = await readTokenRow(accountId, supabaseAdmin);
    if (!tokenRow) {
        throw new Error('Cuenta no vinculada o sin tokens en la base de datos. Re-autoriza en /settings.');
    }

    if (!forceRefresh && isTokenStillValid(tokenRow.expires_at, marginMs)) {
        return decrypt(tokenRow.access_token);
    }

    return refreshMeliTokenAtomic(accountId, supabaseAdmin, options, tokenRow);
}
