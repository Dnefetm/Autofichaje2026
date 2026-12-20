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

export type VehicleFuelHint = 'diesel' | 'hybrid' | 'electric' | 'turbo' | 'flex';
export type VehicleTransmissionHint = 'automatic' | 'manual';
export type VehicleDriveTypeHint = '4WD' | 'AWD' | 'FWD' | 'RWD';

export interface TopValueOption {
    id: string;
    name: string;
}

export interface SanitizedAplicacion {
    rawBrand: string;
    rawModel: string;
    brandKey: string;
    modelKey: string;
    brandCandidates: string[];
    modelCandidates: string[];
    years: number[];
    // Especificidad vehicular extraída de forma determinista para acotar familias en MeLi
    engineDisplacement: string | null;
    cylinders: string | null;
    cylinderCount: number | null;
    fuelHint: VehicleFuelHint | null;
    bodyTypeCandidates: string[];
    doorsNumber: string | null;
    transmissionHint: VehicleTransmissionHint | null;
    driveTypeHint: VehicleDriveTypeHint | null;
    note: string | null;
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

function parseEngineFields(rawMotor: string, rawCilindros: string, rawEspec: string): {
    engineDisplacement: string | null;
    cylinders: string | null;
    cylinderCount: number | null;
    fuelHint: VehicleFuelHint | null;
} {
    const motorNorm = normalizeVehicleKey(rawMotor);
    const cilNorm = normalizeVehicleKey(rawCilindros);
    const especNorm = normalizeVehicleKey(rawEspec);
    const combined = `${motorNorm} ${cilNorm} ${especNorm}`.trim();

    let engineDisplacement: string | null = null;
    const dispMatch = String(rawMotor ?? '').match(/(?:^|[^0-9])(\d)[.,](\d)(?=[^0-9]|$)/);
    if (dispMatch) {
        const major = parseInt(dispMatch[1], 10);
        if (major >= 0 && major <= 8) {
            engineDisplacement = `${dispMatch[1]}.${dispMatch[2]}`;
        }
    }

    let cylinders: string | null = null;
    let cylinderCount: number | null = null;
    const cylMatch = `${rawCilindros ?? ''} ${rawMotor ?? ''}`.match(/\b([lvi])\s*[-.]?\s*(\d{1,2})\b/i);
    if (cylMatch) {
        const count = parseInt(cylMatch[2], 10);
        if (count >= 2 && count <= 16) {
            cylinders = `${cylMatch[1].toUpperCase()}${count}`;
            cylinderCount = count;
        }
    } else {
        const numOnly = String(rawCilindros ?? '').match(/\b(3|4|5|6|8|10|12)\s*(?:cil|cyl)?\b/i);
        if (numOnly) {
            cylinderCount = parseInt(numOnly[1], 10);
        }
    }

    let fuelHint: VehicleFuelHint | null = null;
    if (/\b(?:diesel|tdi|cdti|hdi|d4d)\b/i.test(combined)) {
        fuelHint = 'diesel';
    } else if (/\b(?:hibrid[oa]?|hybrid)\b/i.test(combined)) {
        fuelHint = 'hybrid';
    } else if (/\b(?:electr(?:ic|ico|ica))\b/i.test(combined)) {
        fuelHint = 'electric';
    } else if (/\b(?:turbo|tsi|tfsi|ecoboost)\b/i.test(combined)) {
        fuelHint = 'turbo';
    } else if (/\bflex\b/i.test(combined)) {
        fuelHint = 'flex';
    }

    return { engineDisplacement, cylinders, cylinderCount, fuelHint };
}

function parseBodyTypeCandidates(rawEspec: string): string[] {
    const norm = normalizeVehicleKey(rawEspec);
    if (!norm) return [];
    const out: string[] = [];

    if (/\bcoupe\b/i.test(norm)) out.push('Coupe', 'Coupé');
    if (/\bsedan\b/i.test(norm)) out.push('Sedan', 'Sedán');
    if (/\bhatch(?:back)?\b/i.test(norm)) out.push('Hatchback');
    if (/\bsuv\b/i.test(norm)) out.push('SUV');
    if (/\bmini\s*van\b/i.test(norm)) out.push('Minivan');
    else if (/\b(?:van|cargo|panel)\b/i.test(norm)) out.push('Van', 'Furgón', 'Minivan');
    if (/\b(?:pick\s*up|cabina|crew\s*cab|double\s*cab|doble\s*cabina)\b/i.test(norm)) {
        out.push('Pickup', 'Pick-Up', 'Pick Up');
    }
    if (/\b(?:wagon|station\s*wagon|vagoneta|guayin)\b/i.test(norm)) out.push('Station Wagon', 'Wagon');
    if (/\b(?:convertible|cabrio(?:let)?)\b/i.test(norm)) out.push('Convertible');

    return dedupeStrings(out);
}

function parseDoorsNumber(rawEspec: string): string | null {
    const norm = normalizeVehicleKey(rawEspec);
    if (!norm) return null;
    const m = norm.match(/\b([2-5])\s*(?:puertas?|ptas?|p\.?)(?=\b|$)/i);
    return m ? m[1] : null;
}

function parseTransmissionHint(rawEspec: string, rawAplicacion: string): VehicleTransmissionHint | null {
    const combined = `${String(rawEspec ?? '')} ${String(rawAplicacion ?? '')}`.trim();
    if (!combined) return null;

    // IMPORTANTE: evitar falsos positivos con palabras como "AUTO", "AUTOMOVIL" o "AUTOPARTE"
    const isAuto = /\b(?:transmisi[oó]n\s+aut\.?|trans\.?\s+aut\.?|autom[aá]tic[ao]|aut\.?(?=\s|$|[.,;:/)]))/i.test(combined);
    const isManual = /\b(?:transmisi[oó]n\s+std\.?|trans\.?\s+std\.?|est[aá]ndar|manual|std\.?(?=\s|$|[.,;:/)]))/i.test(combined);

    if (isAuto && !isManual) return 'automatic';
    if (isManual && !isAuto) return 'manual';
    return null;
}

function parseDriveTypeHint(rawEspec: string): VehicleDriveTypeHint | null {
    const norm = normalizeVehicleKey(rawEspec);
    if (!norm) return null;
    if (/\b(?:4wd|4x4)\b/i.test(norm)) return '4WD';
    if (/\bawd\b/i.test(norm)) return 'AWD';
    if (/\bfwd\b/i.test(norm)) return 'FWD';
    if (/\b(?:rwd|4x2)\b/i.test(norm)) return 'RWD';
    return null;
}

function buildFitmentNote(
    rawMotor: string,
    rawCilindros: string,
    rawEspec: string,
    rawAplicacion: string,
): string | null {
    const parts: string[] = [];
    const motorLabel = [String(rawMotor ?? '').trim(), String(rawCilindros ?? '').trim()].filter(Boolean).join(' ');
    if (motorLabel) parts.push(`Motor ${motorLabel}`);

    const espec = String(rawEspec ?? '').replace(/\s+/g, ' ').trim();
    if (espec) parts.push(espec);

    // Quitar listas largas de números OEM del texto de aplicación
    const shortApl = String(rawAplicacion ?? '')
        .replace(/\bOEM\b[\s\S]*$/i, '')
        .replace(/\s+/g, ' ')
        .replace(/[\s,.;:-]+$/g, '')
        .trim();
    if (shortApl) parts.push(shortApl);

    if (parts.length === 0) return null;
    const joined = parts.join(' · ');
    return joined.length > 200 ? joined.slice(0, 197).trimEnd() + '...' : joined;
}

function buildSpecificityKey(app: {
    engineDisplacement: string | null;
    cylinders: string | null;
    fuelHint: VehicleFuelHint | null;
    bodyTypeCandidates: string[];
    doorsNumber: string | null;
    transmissionHint: VehicleTransmissionHint | null;
    driveTypeHint: VehicleDriveTypeHint | null;
}): string {
    return [
        app.engineDisplacement || '',
        app.cylinders || '',
        app.fuelHint || '',
        app.bodyTypeCandidates.length > 0 ? normalizeVehicleKey(app.bodyTypeCandidates[0]) : '',
        app.doorsNumber || '',
        app.transmissionHint || '',
        app.driveTypeHint || '',
    ].join('|');
}

// ---------------------------------------------------------------------------
// Matchers puros y testeables para listas `top_values` de Mercado Libre (MLM)
// ---------------------------------------------------------------------------

/**
 * Empareja `CAR_AND_VAN_ENGINE` desde `top_values` de MeLi usando cilindrada, cilindros y combustible.
 */
export function matchEngineTopValues(
    list: TopValueOption[],
    app: Pick<SanitizedAplicacion, 'engineDisplacement' | 'cylinders' | 'cylinderCount' | 'fuelHint'>,
    maxMatches: number = 4,
): TopValueOption[] {
    if (!Array.isArray(list) || list.length === 0 || !app.engineDisplacement) return [];
    const dispEsc = app.engineDisplacement.replace('.', '[.,]');
    const dispRe = new RegExp(`(?:^|[^0-9])${dispEsc}(?=[^0-9]|$)`);

    let candidates = list.filter((v) => dispRe.test(String(v.name ?? '')));
    if (candidates.length === 0) return [];

    // Filtrar por combustible si DAI lo especifica
    if (app.fuelHint === 'diesel') {
        const dieselHits = candidates.filter((v) => /diesel/i.test(normalizeVehicleKey(v.name)));
        if (dieselHits.length > 0) candidates = dieselHits;
    } else if (app.fuelHint === 'hybrid') {
        const hybHits = candidates.filter((v) => /hibrid|hybrid/i.test(normalizeVehicleKey(v.name)));
        if (hybHits.length > 0) candidates = hybHits;
    } else if (app.fuelHint === 'electric') {
        const elecHits = candidates.filter((v) => /electr/i.test(normalizeVehicleKey(v.name)));
        if (elecHits.length > 0) candidates = elecHits;
    } else if (app.fuelHint === 'turbo') {
        const turboHits = candidates.filter((v) => /turbo|tsi|tfsi|ecoboost/i.test(normalizeVehicleKey(v.name)));
        if (turboHits.length > 0) candidates = turboHits;
    } else {
        // Si DAI NO indica diesel/híbrido/eléctrico, excluir esos motores explícitos si quedan alternativas
        const excluded = /diesel|hibrid|hybrid|electr/i;
        const standardHits = candidates.filter((v) => !excluded.test(normalizeVehicleKey(v.name)));
        if (standardHits.length > 0) candidates = standardHits;
    }

    // Estrechar por cilindros cuando tanto DAI como el texto de MeLi lo expresan
    if (app.cylinderCount != null) {
        const cylRe = new RegExp(`(?:\\b[lvi]\\s*[-.]?\\s*${app.cylinderCount}\\b|\\b${app.cylinderCount}\\s*(?:cil|cyl)\\b)`, 'i');
        const cylHits = candidates.filter((v) => cylRe.test(String(v.name ?? '')));
        if (cylHits.length > 0) candidates = cylHits;
    }
    if (app.cylinders) {
        const cfgLetter = app.cylinders.charAt(0);
        const cfgNum = app.cylinders.slice(1);
        const exactCfgRe = new RegExp(`\\b${cfgLetter}\\s*[-.]?\\s*${cfgNum}\\b`, 'i');
        const exactHits = candidates.filter((v) => exactCfgRe.test(String(v.name ?? '')));
        if (exactHits.length > 0) candidates = exactHits;
    }

    return candidates.slice(0, maxMatches);
}

/**
 * Empareja `CAR_AND_VAN_BODY_TYPE` desde `top_values` de MeLi.
 */
export function matchBodyTypeTopValues(
    list: TopValueOption[],
    candidates: string[],
    maxMatches: number = 3,
): TopValueOption[] {
    if (!Array.isArray(list) || list.length === 0 || !Array.isArray(candidates) || candidates.length === 0) {
        return [];
    }
    const candKeys = candidates.map((c) => normalizeVehicleKey(c)).filter(Boolean);
    const out: TopValueOption[] = [];
    const seen = new Set<string>();

    // Pasada 1: coincidencia exacta normalizada
    for (const v of list) {
        const vk = normalizeVehicleKey(v.name);
        if (candKeys.includes(vk) && !seen.has(v.id)) {
            seen.add(v.id);
            out.push(v);
        }
    }
    if (out.length > 0) return out.slice(0, maxMatches);

    // Pasada 2: coincidencia por límite de palabra
    for (const v of list) {
        const vk = normalizeVehicleKey(v.name);
        if (candKeys.some((ck) => new RegExp(`\\b${ck.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(vk))) {
            if (!seen.has(v.id)) {
                seen.add(v.id);
                out.push(v);
            }
        }
    }
    return out.slice(0, maxMatches);
}

/**
 * Empareja `BODY_DOORS_NUMBER` desde `top_values` de MeLi.
 */
export function matchDoorsTopValues(list: TopValueOption[], doorsNumber: string | null): TopValueOption[] {
    if (!Array.isArray(list) || list.length === 0 || !doorsNumber) return [];
    const d = String(doorsNumber).trim();
    const re = new RegExp(`^${d}(?:\\b|\\s|$)`, 'i');
    const exact = list.filter((v) => String(v.name ?? '').trim() === d);
    if (exact.length > 0) return exact.slice(0, 1);
    return list.filter((v) => re.test(String(v.name ?? '').trim())).slice(0, 1);
}

/**
 * Empareja `TRANSMISSION_CONTROL_TYPE` desde `top_values` de MeLi.
 */
export function matchTransmissionTopValues(
    list: TopValueOption[],
    hint: VehicleTransmissionHint | null,
): TopValueOption[] {
    if (!Array.isArray(list) || list.length === 0 || !hint) return [];
    if (hint === 'automatic') {
        return list.filter((v) => /autom/i.test(normalizeVehicleKey(v.name))).slice(0, 2);
    }
    return list.filter((v) => /\b(?:manual|estandar|std)\b/i.test(normalizeVehicleKey(v.name))).slice(0, 2);
}

/**
 * Empareja `DRIVE_TYPE` desde `top_values` de MeLi.
 */
export function matchDriveTypeTopValues(
    list: TopValueOption[],
    hint: VehicleDriveTypeHint | null,
): TopValueOption[] {
    if (!Array.isArray(list) || list.length === 0 || !hint) return [];
    const reMap: Record<VehicleDriveTypeHint, RegExp> = {
        '4WD': /\b(?:4wd|4x4)\b/i,
        AWD: /\bawd\b/i,
        FWD: /\b(?:fwd|delantera)\b/i,
        RWD: /\b(?:rwd|4x2|trasera)\b/i,
    };
    const re = reMap[hint];
    return list.filter((v) => re.test(normalizeVehicleKey(v.name))).slice(0, 2);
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
        const rawMotor = String(a?.motor ?? '').trim();
        const rawCilindros = String(a?.cilindros ?? '').trim();
        const rawEspec = String(a?.especificaciones ?? '').trim();
        const rawAplicacion = String(a?.aplicacion ?? '').trim();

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

        const { engineDisplacement, cylinders, cylinderCount, fuelHint } = parseEngineFields(rawMotor, rawCilindros, rawEspec);
        const bodyTypeCandidates = parseBodyTypeCandidates(rawEspec);
        const doorsNumber = parseDoorsNumber(rawEspec);
        const transmissionHint = parseTransmissionHint(rawEspec, rawAplicacion);
        const driveTypeHint = parseDriveTypeHint(rawEspec);
        const note = buildFitmentNote(rawMotor, rawCilindros, rawEspec, rawAplicacion);

        const brandKey = normalizeVehicleKey(brandCandidates[0]);
        const modelKey = normalizeVehicleKey(modelCandidates[0]);
        const specKey = buildSpecificityKey({
            engineDisplacement,
            cylinders,
            fuelHint,
            bodyTypeCandidates,
            doorsNumber,
            transmissionHint,
            driveTypeHint,
        });
        const groupKey = `${brandKey}||${modelKey}||${specKey}`;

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
                    engineDisplacement,
                    cylinders,
                    cylinderCount,
                    fuelHint,
                    bodyTypeCandidates,
                    doorsNumber,
                    transmissionHint,
                    driveTypeHint,
                    note,
                },
                yearSet: new Set<number>(),
            };
            validMap.set(groupKey, entry);
        } else {
            // Combinar posibles candidatos adicionales si venían de variantes equivalentes
            entry.app.brandCandidates = dedupeStrings([...entry.app.brandCandidates, ...brandCandidates]);
            entry.app.modelCandidates = dedupeStrings([...entry.app.modelCandidates, ...modelCandidates]);
            if (!entry.app.note && note) entry.app.note = note;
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

// ---------------------------------------------------------------------------
// Detector de discrepancias de rango de años (título/lista vs web fabricante)
// ---------------------------------------------------------------------------

export interface YearDiscrepancy {
    texto_rango: string;
    compat_rango: string;
    texto_raw: string;
    mensaje: string;
}

function expandTwoDigitYear(yy: number): number {
    return yy < 35 ? 2000 + yy : 1900 + yy;
}

const NON_YEAR_UNIT_RE = /^\s*(?:mm|cm|m|km|kg|gr?|ml|lts?|l|pulg|in|ft|oz|lb|psi|bar|v|w|a|hp|cc|rpm|pzas?|pz|piezas?|puertas?|ptas?|cil|vel|%|°|"|'')\b/i;

/**
 * Extrae el rango de años vehicular desde un título o descripción comercial.
 * Soporta `2006-2011`, `2004 a 2010`, `2011-13`, `04-10`, `06-11`, `94-00`.
 * Evita falsos positivos con OEMs (`50820-SNB-05`), viscosidades (`10W-40`) o medidas (`10-12 mm`).
 */
export function extractYearRangeFromText(
    rawText: string | null | undefined,
): { min: number; max: number; raw: string } | null {
    const text = String(rawText ?? '');
    if (!text) return null;

    // 1) Rangos con año inicial de 4 dígitos: 2006-2011, 2004 a 2010, 2011-13
    const re4 = /(?<![A-Za-z0-9-])((?:19|20)\d{2})\s*(?:[-–—/]|(?:\s+a\s+))\s*((?:(?:19|20)\d{2})|\d{2})(?![A-Za-z0-9-])/gi;
    let m: RegExpExecArray | null;
    while ((m = re4.exec(text)) !== null) {
        const after = text.slice(m.index + m[0].length);
        if (NON_YEAR_UNIT_RE.test(after)) continue;
        const y1 = parseInt(m[1], 10);
        const y2Raw = m[2];
        const y2 = y2Raw.length === 2 ? Math.floor(y1 / 100) * 100 + parseInt(y2Raw, 10) : parseInt(y2Raw, 10);
        if (y1 >= 1950 && y2 >= y1 && y2 <= 2035 && y2 - y1 <= 35) {
            return { min: y1, max: y2, raw: m[0].trim() };
        }
    }

    // 2) Rangos con 2 dígitos: 04-10, 06-11, 94-00
    const re2 = /(?<![A-Za-z0-9-])(\d{2})\s*[-–—]\s*(\d{2})(?![A-Za-z0-9-])/g;
    while ((m = re2.exec(text)) !== null) {
        const after = text.slice(m.index + m[0].length);
        if (NON_YEAR_UNIT_RE.test(after)) continue;
        const y1 = expandTwoDigitYear(parseInt(m[1], 10));
        const y2 = expandTwoDigitYear(parseInt(m[2], 10));
        if (y1 >= 1950 && y2 >= y1 && y2 <= 2035 && y2 - y1 <= 35) {
            return { min: y1, max: y2, raw: m[0].trim() };
        }
    }

    return null;
}

/**
 * Compara el rango de años presente en un texto (título, catálogo o lista de precios)
 * contra el rango real de las compatibilidades técnicas del fabricante.
 */
export function detectYearRangeDiscrepancy(
    text: string | null | undefined,
    sanitizedOrRawApps: SanitizedAplicacion[] | any[],
): YearDiscrepancy | null {
    const parsed = extractYearRangeFromText(text);
    if (!parsed || !Array.isArray(sanitizedOrRawApps) || sanitizedOrRawApps.length === 0) {
        return null;
    }

    const years: number[] = [];
    const first = sanitizedOrRawApps[0];
    if (first && Array.isArray(first.years)) {
        for (const app of sanitizedOrRawApps as SanitizedAplicacion[]) {
            if (Array.isArray(app.years)) {
                for (const y of app.years) {
                    if (typeof y === 'number' && y >= 1950 && y <= 2035) years.push(y);
                }
            }
        }
    } else {
        const { valid } = sanitizeDaiAplicaciones(sanitizedOrRawApps);
        for (const app of valid) {
            for (const y of app.years) years.push(y);
        }
    }

    if (years.length === 0) return null;
    const cMin = Math.min(...years);
    const cMax = Math.max(...years);

    if (parsed.min === cMin && parsed.max === cMax) return null;

    const textoRango = `${parsed.min}-${parsed.max}`;
    const compatRango = `${cMin}-${cMax}`;
    return {
        texto_rango: textoRango,
        compat_rango: compatRango,
        texto_raw: parsed.raw,
        mensaje: `Discrepancia de años: el título/catálogo indica ${textoRango} (${parsed.raw}), pero el catálogo técnico del fabricante indica ${compatRango}.`,
    };
}
