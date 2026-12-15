/**
 * Sanitizador y normalizador determinista de aplicaciones vehiculares (ej. catálogo DAI)
 * antes de consultar `top_values` y `meli_vehiculo_puente` para Mercado Libre (MLM).
 *
 * Objetivo:
 * - Filtrar modelos/años basura (`AUTOS`, `CAMIONETAS`, `VARIOS`, `NA`) que provocan HTTP 400
 *   y abortan todo el lote de compatibilidades.
 * - Generar candidatos de búsqueda ordenados para variantes mexicanas y prefijos duplicados
 *   (`RAM 1500` -> `1500`, `VW` -> `VOLKSWAGEN`, `NISSAN GSR` -> `TSURU`).
 * - Deduplicar filas repetidas por motor manteniendo el rango completo de años válido.
 */

export interface SanitizedAplicacion {
    rawBrand: string;
    rawModel: string;
    brandKey: string;
    modelKey: string;
    brandCandidates: string[];
    modelCandidates: string[];
    years: number[];
}

export interface SanitizeResult {
    valid: SanitizedAplicacion[];
    discarded: Array<{
        marca: string;
        modelo: string;
        anio: string;
        anioF: string;
        reason: string;
    }>;
}

export const GARBAGE_MODEL_RE =
    /^(?:autos?|autom[oó]viles?|camionetas?|cami[oó]n|camiones|varios|universal|todos|todas|n\/?a|sin\s+modelo|aplicaci[oó]n\s+general|general|-+|\.+)$/i;

export const GARBAGE_BRAND_RE =
    /^(?:varios|universal|todos|todas|n\/?a|sin\s+marca|-+|\.+)$/i;

export const BRAND_ALIASES: Record<string, string[]> = {
    vw: ['volkswagen'],
    volkswagen: ['volkswagen'],
    gm: ['chevrolet', 'gmc'],
    chevy: ['chevrolet'],
    'mercedes benz': ['mercedes-benz'],
    mercedes: ['mercedes-benz'],
    chery: ['chirey', 'chery'],
    'dodge ram': ['ram', 'dodge'],
    'mini cooper': ['mini'],
    'land rover': ['land rover'],
    bmw: ['bmw'],
    fiat: ['fiat'],
    ram: ['ram', 'dodge'],
};

export const MODEL_ALIASES: Record<string, Record<string, string[]>> = {
    nissan: {
        gsr: ['tsuru'],
        'gsr 2000': ['tsuru'],
        'pick up': ['np300', 'd21', 'pickup'],
        pickup: ['np300', 'd21', 'pickup'],
        d21: ['pickup', 'd21', 'np300'],
        estacas: ['np300', 'pickup'],
    },
    volkswagen: {
        vocho: ['sedan'],
        beetle: ['beetle', 'new beetle'],
        combi: ['combi', 'transporter'],
        caribe: ['golf', 'caribe'],
    },
    chevrolet: {
        chevy: ['chevy', 'corsa'],
        'pick up': ['silverado', 'c1500', 's10'],
        pickup: ['silverado', 'c1500', 's10'],
    },
};

/**
 * Normaliza un texto de marca o modelo: minúsculas, sin acentos, espacios colapsados.
 */
export function normalizeVehicleKey(raw: string): string {
    return String(raw ?? '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9\s\-./]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Normalización laxa (sin guiones ni espacios) para empatar `MERCEDES-BENZ` con `MERCEDES BENZ`
 * o `CR-V` con `CRV`.
 */
export function normalizeLooseMatch(raw: string): string {
    return normalizeVehicleKey(raw).replace(/[-\s./]+/g, '');
}

function dedupeStrings(items: string[]): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const it of items) {
        const clean = String(it ?? '').trim();
        if (!clean) continue;
        const key = normalizeVehicleKey(clean);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        out.push(clean);
    }
    return out;
}

function buildBrandCandidates(rawBrand: string): string[] {
    const key = normalizeVehicleKey(rawBrand);
    const aliases = BRAND_ALIASES[key] || [];
    return dedupeStrings([...aliases, rawBrand]);
}

function buildModelCandidates(rawBrand: string, brandCandidates: string[], rawModel: string): string[] {
    const candidates: string[] = [rawModel];

    // Quitar prefijo de marca duplicado en el modelo: ej. RAM | RAM 1500 -> 1500, DODGE | DODGE RAM 1500 -> 1500
    const brandPrefixes = dedupeStrings([rawBrand, ...brandCandidates]);
    for (const prefix of brandPrefixes) {
        const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp(`^${escaped}\\s+(.+)$`, 'i');
        const m = rawModel.match(re);
        if (m?.[1]?.trim()) {
            candidates.push(m[1].trim());
        }
    }
    // Caso especial "DODGE RAM 1500" cuando marca es "RAM"
    const dodgeRamMatch = rawModel.match(/^dodge\s+ram\s+(.+)$/i);
    if (dodgeRamMatch?.[1]?.trim()) {
        candidates.push(dodgeRamMatch[1].trim());
    }

    // Aliases por marca (usando tanto clave original como primer candidato de marca)
    const modelKey = normalizeVehicleKey(rawModel);
    for (const b of [rawBrand, ...brandCandidates]) {
        const bKey = normalizeVehicleKey(b);
        const mapped = MODEL_ALIASES[bKey]?.[modelKey];
        if (mapped) candidates.push(...mapped);
    }

    // Quitar paréntesis técnicos ej. "SENTRA (B14)" -> "SENTRA"
    if (/\([^)]*\)/.test(rawModel)) {
        const noParen = rawModel.replace(/\s*\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
        if (noParen) candidates.push(noParen);
    }

    // Variantes con/sin barra o guion
    if (rawModel.includes('/')) {
        for (const part of rawModel.split('/')) {
            const p = part.trim();
            if (p && !GARBAGE_MODEL_RE.test(p)) candidates.push(p);
        }
    }

    return dedupeStrings(candidates);
}

/**
 * Limpia, valida, deduplica y normaliza una lista de aplicaciones vehiculares cruda (DAI u otro).
 */
export function sanitizeDaiAplicaciones(aplicaciones: any[]): SanitizeResult {
    const validMap = new Map<string, { app: SanitizedAplicacion; yearSet: Set<number> }>();
    const discarded: SanitizeResult['discarded'] = [];

    if (!Array.isArray(aplicaciones)) {
        return { valid: [], discarded };
    }

    for (const a of aplicaciones) {
        const rawBrand = String(a?.marca ?? '').trim();
        const rawModel = String(a?.modelo ?? '').trim();
        const rawAnio = String(a?.anio ?? a?.['año'] ?? '').trim();
        const rawAnioF = String(a?.anioF ?? a?.['añoF'] ?? '').trim();

        if (!rawBrand || GARBAGE_BRAND_RE.test(rawBrand)) {
            discarded.push({ marca: rawBrand, modelo: rawModel, anio: rawAnio, anioF: rawAnioF, reason: 'invalid_brand' });
            continue;
        }
        if (!rawModel || GARBAGE_MODEL_RE.test(rawModel)) {
            discarded.push({ marca: rawBrand, modelo: rawModel, anio: rawAnio, anioF: rawAnioF, reason: 'garbage_model' });
            continue;
        }

        const anioIni = parseInt(rawAnio, 10);
        const anioFin = parseInt(rawAnioF, 10);
        if (isNaN(anioIni) || anioIni < 1950 || anioIni > 2035) {
            discarded.push({ marca: rawBrand, modelo: rawModel, anio: rawAnio, anioF: rawAnioF, reason: 'invalid_year' });
            continue;
        }
        const fin = !isNaN(anioFin) && anioFin >= anioIni && anioFin <= 2035 ? anioFin : anioIni;
        const yearsRow: number[] = [];
        for (let y = anioIni; y <= fin && yearsRow.length < 40; y++) {
            yearsRow.push(y);
        }

        const brandCandidates = buildBrandCandidates(rawBrand);
        const modelCandidates = buildModelCandidates(rawBrand, brandCandidates, rawModel);
        if (brandCandidates.length === 0 || modelCandidates.length === 0) {
            discarded.push({ marca: rawBrand, modelo: rawModel, anio: rawAnio, anioF: rawAnioF, reason: 'empty_candidates' });
            continue;
        }

        const brandKey = normalizeVehicleKey(brandCandidates[0]);
        const modelKey = normalizeVehicleKey(modelCandidates[0]);
        const groupKey = `${brandKey}||${modelKey}`;

        let entry = validMap.get(groupKey);
        if (!entry) {
            entry = {
                app: {
                    rawBrand,
                    rawModel,
                    brandKey,
                    modelKey,
                    brandCandidates,
                    modelCandidates,
                    years: [],
                },
                yearSet: new Set<number>(),
            };
            validMap.set(groupKey, entry);
        } else {
            // Combinar posibles candidatos adicionales si venían de variantes equivalentes
            entry.app.brandCandidates = dedupeStrings([...entry.app.brandCandidates, ...brandCandidates]);
            entry.app.modelCandidates = dedupeStrings([...entry.app.modelCandidates, ...modelCandidates]);
        }

        for (const y of yearsRow) {
            entry.yearSet.add(y);
        }
    }

    const valid: SanitizedAplicacion[] = [];
    for (const { app, yearSet } of validMap.values()) {
        app.years = Array.from(yearSet).sort((a, b) => a - b);
        if (app.years.length > 0) valid.push(app);
    }

    return { valid, discarded };
}
