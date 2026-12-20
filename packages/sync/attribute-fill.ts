/**
 * attribute-fill.ts — Relleno DETERMINÍSTICO de características secundarias.
 *
 * Solo rellena un atributo si su valor se puede derivar de los datos del
 * producto. Si no hay respaldo, lo omite (nunca inventa). Es la forma más
 * segura de cumplir "no alucinar": sin IA, sin datos fabricados.
 */

export interface OptionalAttr {
    id: string;
    name: string;
    type?: string;
    values?: Array<{ id: string; name: string }>;
}

// Atributos fiscales/admin/sistema que NO son características del producto.
const SKIP_OPT_IDS = new Set([
    'SIZE_GRID_ID', 'EXCLUSIVE_CHANNEL', 'ITEM_CONDITION', 'SELLER_CUSTOM_FIELD',
    'SELLER_SKU', 'GTIN', 'EAN', 'UPC', 'BRAND', 'MODEL',
    'SAT_KEY', 'MEASURE_UNIT_KEY', 'MEASURE_UNIT_DESCRIPTION',
    'IMPORT_DECLARATION_NUMBER', 'INVOICE_PRODUCT_NAME',
    'IVA_FOR_RESALE', 'IEPS', 'SALE_FORMAT', 'UNITS_PER_PACK',
]);

/** Filtra los atributos opcionales crudos de MeLi a los rellenables. */
export function filterOptionalAttrs(attrs: any[]): OptionalAttr[] {
    const FILLABLE = new Set(['list', 'string', 'boolean', 'number', 'number_unit']);
    return (attrs || [])
        .filter((a: any) => a && FILLABLE.has(a.value_type) && !SKIP_OPT_IDS.has(a.id) && !(a.tags || {}).hidden)
        .slice(0, 40)
        .map((a: any) => ({
            id: a.id,
            name: a.name,
            type: a.value_type,
            values: (a.values || []).slice(0, 50).map((v: any) => ({ id: String(v.id), name: v.name })),
        }));
}

export interface ProductData {
    nombre: string;
    marca: string;
    modelo: string;
    variante?: string;
    descripcion?: string;
    materiales?: string;
    atributos_especificos?: any;
    peso_kg?: number;
    largo_cm?: number;
    ancho_cm?: number;
    alto_cm?: number;
}

function norm(s: unknown): string {
    return String(s ?? '').trim().toLowerCase();
}

/** Mapeo directo por id de atributo para valores libres/number_unit. */
function deriveByAttrId(attrId: string, d: ProductData): string | null {
    switch (attrId) {
        case 'MATERIAL':
            return d.materiales ? norm(d.materiales) : null;
        case 'LENGTH':
        case 'PACKAGE_LENGTH':
            return d.largo_cm != null ? `${Math.round(d.largo_cm)} cm` : null;
        case 'WIDTH':
        case 'PACKAGE_WIDTH':
            return d.ancho_cm != null ? `${Math.round(d.ancho_cm)} cm` : null;
        case 'HEIGHT':
        case 'PACKAGE_HEIGHT':
            return d.alto_cm != null ? `${Math.round(d.alto_cm)} cm` : null;
        case 'WEIGHT':
        case 'PACKAGE_WEIGHT':
            return d.peso_kg != null ? `${Math.round(d.peso_kg * 1000)} g` : null;
        default:
            return null;
    }
}

function escapeRegExp(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesWholeWord(haystack: string, needle: string): boolean {
    if (!needle || needle.length < 3) return false;
    const re = new RegExp(`(?:^|[^a-z0-9áéíóúñü])${escapeRegExp(needle)}(?:$|[^a-z0-9áéíóúñü])`, 'i');
    return re.test(haystack);
}

export function fillOptionalFromData(
    optionalAttrs: OptionalAttr[],
    data: ProductData,
): Array<{ id: string; value_name?: string; value_id?: string }> {
    const hay = [
        data.nombre, data.marca, data.modelo, data.variante, data.descripcion, data.materiales,
        data.atributos_especificos ? JSON.stringify(data.atributos_especificos) : '',
    ].join(' ').toLowerCase();

    const filled: Array<{ id: string; value_name?: string; value_id?: string }> = [];

    for (const attr of optionalAttrs) {
        if (!attr || !attr.id) continue;
        // Nunca autoadivinar booleanos (evita falsos positivos con "no"/"si" dentro de texto)
        if (attr.type === 'boolean') continue;

        if (attr.values && attr.values.length > 0) {
            // Lista cerrada: rellenar SOLO si una opción aparece como palabra completa en los datos.
            const match = attr.values.find(v => {
                const vn = norm(v.name);
                return matchesWholeWord(hay, vn);
            });
            if (match) filled.push({ id: attr.id, value_id: match.id, value_name: match.name });
        } else {
            // Libre / number_unit: mapeo directo por id conocido.
            const derived = deriveByAttrId(attr.id, data);
            if (derived) filled.push({ id: attr.id, value_name: derived });
        }
    }

    return filled;
}

// ---------------------------------------------------------------------------
// Resolución determinista de atributos requeridos (cascada estricta)
// ---------------------------------------------------------------------------

function normAttrText(s: unknown): string {
    return String(s ?? '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .trim();
}

export interface AllowedAttrOption {
    id: string;
    name: string;
    norm: string;
}

export function buildAllowedAttrOptions(values: any[] | undefined | null): AllowedAttrOption[] {
    if (!Array.isArray(values)) return [];
    return values
        .filter((v: any) => v?.id != null && v?.name != null)
        .map((v: any) => ({
            id: String(v.id),
            name: String(v.name),
            norm: normAttrText(v.name),
        }));
}

/**
 * Nivel 1 universal: resuelve cualquier atributo requerido (no read_only) que
 * tenga exactamente 1 opción oficial permitida (tags.fixed o value_type='list').
 */
export function resolveSingleValueRequiredAttrs(
    requiredAttrs: any[],
    existingIds: Set<string>,
): Array<{ id: string; value_id: string; value_name: string }> {
    const out: Array<{ id: string; value_id: string; value_name: string }> = [];
    if (!Array.isArray(requiredAttrs)) return out;

    for (const a of requiredAttrs) {
        if (!a?.id || existingIds.has(a.id) || a.tags?.read_only) continue;
        const isFixedOrList = a.tags?.fixed === true || a.value_type === 'list';
        if (!isFixedOrList || !Array.isArray(a.values) || a.values.length !== 1) continue;
        const only = a.values[0];
        if (only?.id == null || !only?.name) continue;
        out.push({
            id: String(a.id),
            value_id: String(only.id),
            value_name: String(only.name),
        });
    }
    return out;
}

/**
 * Resolución determinista de VEHICLE_TYPE sin marcas ni compatibilidades:
 *   1) values.length === 1 -> única opción oficial.
 *   2) categoryPathIds / categoryPath oficial de MeLi (MLM).
 *   3) Términos explícitos e inequívocos en nombre + descripcion (exactamente 1 tipo).
 *   Si sigue ambiguo -> null (nunca usa vals[0] a ciegas; delega a IA / operario).
 */
export function resolveVehicleTypeDeterministic(
    vtAttr: any,
    ctx: {
        categoryPathIds?: string[];
        categoryPath?: string | null;
        nombre?: string | null;
        descripcion?: string | null;
    },
): { id: 'VEHICLE_TYPE'; value_id: string; value_name: string } | null {
    if (!vtAttr || vtAttr.tags?.read_only) return null;
    const vals = buildAllowedAttrOptions(vtAttr.values);
    if (vals.length === 0) return null;

    // Nivel 1: lista con 1 único valor oficial
    if (vals.length === 1) {
        return { id: 'VEHICLE_TYPE', value_id: vals[0].id, value_name: vals[0].name };
    }

    const pick = (re: RegExp): { id: 'VEHICLE_TYPE'; value_id: string; value_name: string } | null => {
        const matches = vals.filter((v) => re.test(v.norm));
        return matches.length === 1
            ? { id: 'VEHICLE_TYPE', value_id: matches[0].id, value_name: matches[0].name }
            : null;
    };

    // Nivel 2: ruta oficial de categorías MeLi (MLM) — IDs conocidos o texto normalizado del path (solo si es inequívoco)
    const pathIds = new Set((ctx.categoryPathIds || []).map((id) => String(id).trim()));
    const pathNorm = normAttrText(ctx.categoryPath);
    const pathMatches: RegExp[] = [];
    if (pathIds.has('MLM1748') || pathIds.has('MLM5320') || /\bautos?\s+y\s+camionetas?\b/.test(pathNorm)) {
        pathMatches.push(/carro|auto|camioneta/);
    }
    if (
        pathIds.has('MLM92474') ||
        pathIds.has('MLM92153') ||
        pathIds.has('MLM458209') ||
        /\b(?:motos?|cuatrimotos?|motocicletas?)\b/.test(pathNorm)
    ) {
        pathMatches.push(/moto|cuatriciclo/);
    }
    if (pathIds.has('MLM419936') || pathIds.has('MLM438041') || /\blinea\s+pesada\b/.test(pathNorm)) {
        pathMatches.push(/\bpesad[ao]s?\b|\bcamion\b/);
    }
    if (pathIds.has('MLM422167') || pathIds.has('MLM456046') || /\bnautic[ao]s?\b/.test(pathNorm)) {
        pathMatches.push(/nautic/);
    }
    if (/\bagro\b|\bagricol[ao]s?\b/.test(pathNorm)) {
        pathMatches.push(/agricol/);
    }
    if (pathMatches.length === 1) {
        const hit = pick(pathMatches[0]);
        if (hit) return hit;
    }

    // Nivel 3: términos explícitos en nombre + descripción (SIN marcas y SIN compatibilidades)
    const textNorm = normAttrText([ctx.nombre, ctx.descripcion].filter(Boolean).join(' '));
    if (!textNorm) return null;

    const buckets: Array<{ re: RegExp; pickRe: RegExp }> = [
        { re: /\b(?:motocicleta|cuatriciclo|cuatrimoto|scooter|motoneta)\b/, pickRe: /moto|cuatriciclo/ },
        { re: /\b(?:tractocamion|linea\s+pesada|camion\s+pesado|autobus|tracto\s+camion)\b/, pickRe: /\bpesad[ao]s?\b|\bcamion\b/ },
        { re: /\b(?:agricola|tractor)\b/, pickRe: /agricol/ },
        { re: /\b(?:nautic[oa]|lancha|embarcacion)\b/, pickRe: /nautic/ },
        { re: /\b(?:carro|camioneta|automovil|sedan|hatchback|pickup|minivan|suv)\b/, pickRe: /carro|auto|camioneta/ },
    ];

    const hits = buckets.filter((b) => b.re.test(textNorm));
    // Solo decidir cuando existe exactamente 1 tipo inequívoco
    if (hits.length === 1) {
        return pick(hits[0].pickRe);
    }

    return null;
}

/**
 * Valida y rescata un atributo de lista devuelto por la IA:
 *  - value_id oficial válido -> lo devuelve con value_name oficial.
 *  - value_name normalizado exacto -> rescata con su value_id oficial.
 *  - substring único SOLO si tanto targetNorm como o.norm miden >= 4 caracteres.
 */
export function rescueAllowedAttrValue(
    aiAttr: { id: string; value_id?: string; value_name?: string },
    allowedObjs: AllowedAttrOption[],
): { id: string; value_id: string; value_name: string } | null {
    if (!Array.isArray(allowedObjs) || allowedObjs.length === 0) return null;

    if (aiAttr.value_id != null && String(aiAttr.value_id).trim() !== '') {
        const idStr = String(aiAttr.value_id).trim();
        const byId = allowedObjs.find((o) => o.id === idStr);
        if (byId) {
            return { id: aiAttr.id, value_id: byId.id, value_name: byId.name };
        }
    }

    const targetNorm = normAttrText(aiAttr.value_name);
    if (!targetNorm) return null;

    const exact = allowedObjs.find((o) => o.norm === targetNorm);
    if (exact) {
        return { id: aiAttr.id, value_id: exact.id, value_name: exact.name };
    }

    if (targetNorm.length >= 4) {
        const subMatches = allowedObjs.filter(
            (o) => o.norm.length >= 4 && (o.norm.includes(targetNorm) || targetNorm.includes(o.norm)),
        );
        if (subMatches.length === 1) {
            return { id: aiAttr.id, value_id: subMatches[0].id, value_name: subMatches[0].name };
        }
    }

    return null;
}
