export type CongruenceLevel = 'congruent_inherited' | 'needs_review' | 'mismatch' | 'none';

export interface CatalogPresentationMetrics {
    weights_g: number[];
    volumes_ml: number[];
    piece_counts: number[];
    units_per_pack_attr: number | null;
    unit_weight_attr: string | null;
    net_weight_attr: string | null;
    volume_attr: string | null;
    sales_format_attr: string | null;
    brand_attr: string | null;
    model_attr: string | null;
    gtin_attr: string | null;
}

export interface CongruenceEvaluation {
    level: CongruenceLevel;
    reasons: string[];
    source_metrics: {
        weights_g: number[];
        volumes_ml: number[];
        piece_counts: number[];
        pack_qty: number;
    };
    catalog_metrics: CatalogPresentationMetrics;
}

function getCatalogAttr(attrs: any[] | null | undefined, ids: string[]): string | null {
    if (!Array.isArray(attrs)) return null;
    for (const id of ids) {
        const hit = attrs.find((a: any) => String(a?.id || '').toUpperCase() === id);
        const val = hit?.value_name != null ? String(hit.value_name).trim() : '';
        if (val) return val;
    }
    return null;
}

function parseWeightToGrams(text: string): number[] {
    const out: number[] = [];
    if (!text) return out;
    const re = /(?:carga|soporta|resistencia|capacidad)?\s*(\d+(?:[.,]\d+)?)\s*(kg|kilos?|kilogramos?|g|gr|grs|gramos?)\b/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
        const prefix = m[0].toLowerCase();
        if (/^(carga|soporta|resistencia|capacidad)/.test(prefix)) continue;
        const num = parseFloat(m[1].replace(',', '.'));
        if (!Number.isFinite(num) || num <= 0) continue;
        const unit = m[2].toLowerCase();
        const grams = unit.startsWith('k') ? num * 1000 : num;
        out.push(Math.round(grams * 100) / 100);
    }
    return Array.from(new Set(out));
}

function parseVolumeToMl(text: string): number[] {
    const out: number[] = [];
    if (!text) return out;
    const re = /(\d+(?:[.,]\d+)?)\s*(ml|mililitros?|l|lt|lts|litros?)\b/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
        const num = parseFloat(m[1].replace(',', '.'));
        if (!Number.isFinite(num) || num <= 0) continue;
        const unit = m[2].toLowerCase();
        const ml = unit.startsWith('l') ? num * 1000 : num;
        out.push(Math.round(ml * 100) / 100);
    }
    return Array.from(new Set(out));
}

function parsePieceCounts(text: string, sku?: string | null): number[] {
    const out: number[] = [];
    const combined = `${text || ''}`.trim();

    if (combined) {
        // Detectar multiplicación explícita tipo "6 bolsas de 150" / "pack 6bolsas de 150"
        const multRe = /(\d+)\s*(?:bolsas?|cajas?|paquetes?|paq|packs?|blisters?|juegos?|estuches?)\s*(?:de|c\/|con)\s*(\d+)/gi;
        let mm: RegExpExecArray | null;
        while ((mm = multRe.exec(combined)) !== null) {
            const a = parseInt(mm[1], 10);
            const b = parseInt(mm[2], 10);
            if (a > 0 && b > 0) out.push(a * b);
        }

        // Conteo explícito antes de sustantivo de unidad/pack
        const pieceRe = /(?:^|[\s(/\-])(\d+)\s*(?:pzas?|piezas?|pz|uds?|unidades?|bolsas?|cajas?|paquetes?|paq|packs?|juegos?|pares?|cintas?|mini\s+garruchas?)\b/gi;
        let pm: RegExpExecArray | null;
        while ((pm = pieceRe.exec(combined)) !== null) {
            const n = parseInt(pm[1], 10);
            if (Number.isFinite(n) && n > 0) out.push(n);
        }

        // Prefijo "2x " o "x2 " en título
        const xRe = /(?:^|\s)(\d+)\s*x(?:\s|$)|\bx\s*(\d+)(?:\s|$)/gi;
        let xm: RegExpExecArray | null;
        while ((xm = xRe.exec(combined)) !== null) {
            const n = parseInt(xm[1] || xm[2], 10);
            if (Number.isFinite(n) && n > 0 && n <= 1000) out.push(n);
        }
    }

    if (sku) {
        const skuMatch = String(sku).trim().match(/^(\d+)\s*x\b/i);
        if (skuMatch) {
            const n = parseInt(skuMatch[1], 10);
            if (Number.isFinite(n) && n > 0) out.push(n);
        }
    }

    return Array.from(new Set(out));
}

function approxEqual(a: number, b: number, toleranceRatio = 0.08): boolean {
    if (a === b) return true;
    const maxV = Math.max(a, b);
    if (maxV === 0) return true;
    return Math.abs(a - b) / maxV <= toleranceRatio;
}

export function formatWeightFromGrams(g: number): string {
    return g >= 1000 ? `${+(g / 1000).toFixed(2)} kg` : `${g} g`;
}

export function formatVolumeFromMl(ml: number): string {
    return ml >= 1000 ? `${+(ml / 1000).toFixed(2)} L` : `${ml} ml`;
}

export function evaluateCatalogCongruence(
    source: {
        titulo: string;
        seller_sku?: string | null;
        cantidad_requerida?: number | null;
        es_bundle?: boolean | null;
        components_count?: number | null;
    },
    catalogProduct: {
        id: string;
        name?: string | null;
        title?: string | null;
        attributes?: any[] | null;
    } | null,
    opts?: {
        from_source_catalog?: boolean;
    },
): CongruenceEvaluation {
    const srcTitle = String(source.titulo || '');
    const packQty = Math.max(1, Number(source.cantidad_requerida || 1));
    const srcWeights = parseWeightToGrams(srcTitle);
    const srcVolumes = parseVolumeToMl(srcTitle);
    const srcPieces = parsePieceCounts(srcTitle, source.seller_sku);

    if (!catalogProduct || !catalogProduct.id) {
        return {
            level: 'none',
            reasons: ['Sin ficha de catálogo candidata en MeLi'],
            source_metrics: {
                weights_g: srcWeights,
                volumes_ml: srcVolumes,
                piece_counts: srcPieces,
                pack_qty: packQty,
            },
            catalog_metrics: {
                weights_g: [],
                volumes_ml: [],
                piece_counts: [],
                units_per_pack_attr: null,
                unit_weight_attr: null,
                net_weight_attr: null,
                volume_attr: null,
                sales_format_attr: null,
                brand_attr: null,
                model_attr: null,
                gtin_attr: null,
            },
        };
    }

    const attrs = Array.isArray(catalogProduct.attributes) ? catalogProduct.attributes : [];
    const catName = String(catalogProduct.name || catalogProduct.title || '');

    const unitsPerPackRaw = getCatalogAttr(attrs, ['UNITS_PER_PACK', 'UNITS_PER_PACKAGE']);
    const unitWeightAttr = getCatalogAttr(attrs, ['UNIT_WEIGHT']);
    const netWeightAttr = getCatalogAttr(attrs, ['NET_WEIGHT', 'WEIGHT', 'PACKAGE_WEIGHT']);
    const volumeAttr = getCatalogAttr(attrs, ['VOLUME_CAPACITY', 'NET_VOLUME', 'UNIT_VOLUME']);
    const salesFormatAttr = getCatalogAttr(attrs, ['SALES_FORMAT']);
    const brandAttr = getCatalogAttr(attrs, ['BRAND']);
    const modelAttr = getCatalogAttr(attrs, ['MODEL']);
    const gtinAttr = getCatalogAttr(attrs, ['GTIN', 'EAN', 'UPC']);

    const unitsPerPackNum = unitsPerPackRaw ? parseInt(unitsPerPackRaw.replace(/\D/g, ''), 10) : NaN;
    const unitsPerPackAttr = Number.isFinite(unitsPerPackNum) && unitsPerPackNum > 0 ? unitsPerPackNum : null;

    const catTextForUnits = [catName, unitWeightAttr, netWeightAttr, volumeAttr, salesFormatAttr].filter(Boolean).join(' ');
    const catWeights = parseWeightToGrams([catName, netWeightAttr, unitWeightAttr].filter(Boolean).join(' '));
    const catVolumes = parseVolumeToMl([catName, volumeAttr].filter(Boolean).join(' '));
    const catPieces = parsePieceCounts(catTextForUnits, null);
    if (unitsPerPackAttr != null && !catPieces.includes(unitsPerPackAttr)) {
        catPieces.push(unitsPerPackAttr);
    }

    const mismatchReasons: string[] = [];
    const reviewReasons: string[] = [];

    const isMultiComponentKit = Boolean(source.es_bundle) || Number(source.components_count || 1) > 1;
    if (isMultiComponentKit) {
        mismatchReasons.push('La publicación origen es un kit multi-artículo; MeLi catálogo suele ser por producto individual.');
    }

    // 1. Comparar peso
    if (srcWeights.length > 0 && catWeights.length > 0) {
        const matches = srcWeights.some((sw) => catWeights.some((cw) => approxEqual(sw, cw)));
        if (!matches) {
            mismatchReasons.push(
                `Discrepancia de peso: origen indica ${srcWeights.map(formatWeightFromGrams).join('/')} vs catálogo ${catWeights.map(formatWeightFromGrams).join('/')}.`,
            );
        }
    } else if (srcWeights.length > 0 && catVolumes.length > 0 && catWeights.length === 0) {
        mismatchReasons.push(
            `Unidad distinta: origen en peso (${srcWeights.map(formatWeightFromGrams).join('/')}) vs catálogo en volumen (${catVolumes.map(formatVolumeFromMl).join('/')}).`,
        );
    } else if (srcVolumes.length > 0 && catWeights.length > 0 && catVolumes.length === 0) {
        mismatchReasons.push(
            `Unidad distinta: origen en volumen (${srcVolumes.map(formatVolumeFromMl).join('/')}) vs catálogo en peso (${catWeights.map(formatWeightFromGrams).join('/')}).`,
        );
    }

    // 2. Comparar volumen
    if (srcVolumes.length > 0 && catVolumes.length > 0) {
        const matches = srcVolumes.some((sv) => catVolumes.some((cv) => approxEqual(sv, cv)));
        if (!matches) {
            mismatchReasons.push(
                `Discrepancia de volumen: origen indica ${srcVolumes.map(formatVolumeFromMl).join('/')} vs catálogo ${catVolumes.map(formatVolumeFromMl).join('/')}.`,
            );
        }
    }

    // 3. Comparar piezas / packs
    const srcMultiPackCount = packQty > 1 ? packQty : (srcPieces.find((n) => n > 1) ?? null);
    const catMultiPackCounts = catPieces.filter((n) => n > 1);

    if (srcPieces.length > 0 && catPieces.length > 0) {
        const matches = srcPieces.some((sp) => catPieces.includes(sp));
        if (!matches) {
            mismatchReasons.push(
                `Discrepancia de piezas/pack: origen indica ${srcPieces.join('/')} vs catálogo ${catPieces.join('/')}.`,
            );
        }
    } else if (srcMultiPackCount != null && catMultiPackCounts.length === 0) {
        mismatchReasons.push(
            `Origen es pack de ${srcMultiPackCount} unidades/piezas y el catálogo no especifica ese mismo pack.`,
        );
    } else if (srcMultiPackCount == null && srcPieces.length === 0 && catMultiPackCounts.length > 0) {
        mismatchReasons.push(
            `Catálogo corresponde a pack de ${catMultiPackCounts.join('/')} piezas y el origen parece unitario (1 pz).`,
        );
    }

    if (!opts?.from_source_catalog) {
        reviewReasons.push('Histofarma no tenía catálogo enlazado; ficha encontrada por búsqueda/GTIN requiere confirmación del operario.');
    }

    const srcHasMetrics = srcWeights.length > 0 || srcVolumes.length > 0 || srcPieces.length > 0 || packQty > 1;
    const catHasMetrics = catWeights.length > 0 || catVolumes.length > 0 || catPieces.length > 0;
    if (!opts?.from_source_catalog && !srcHasMetrics && !catHasMetrics) {
        reviewReasons.push('La ficha no expone peso, volumen ni unidades por pack explícitos; revisa título e imagen antes de aprobar.');
    } else if (srcHasMetrics && !catHasMetrics && mismatchReasons.length === 0) {
        reviewReasons.push('El origen indica peso/volumen/piezas pero el catálogo no lo expone explícitamente; confirma la presentación.');
    }

    let level: CongruenceLevel;
    if (mismatchReasons.length > 0) {
        level = 'mismatch';
    } else if (!opts?.from_source_catalog || reviewReasons.length > 0) {
        level = 'needs_review';
    } else {
        level = 'congruent_inherited';
    }

    return {
        level,
        reasons: [...mismatchReasons, ...reviewReasons],
        source_metrics: {
            weights_g: srcWeights,
            volumes_ml: srcVolumes,
            piece_counts: srcPieces,
            pack_qty: packQty,
        },
        catalog_metrics: {
            weights_g: catWeights,
            volumes_ml: catVolumes,
            piece_counts: catPieces,
            units_per_pack_attr: unitsPerPackAttr,
            unit_weight_attr: unitWeightAttr,
            net_weight_attr: netWeightAttr,
            volume_attr: volumeAttr,
            sales_format_attr: salesFormatAttr,
            brand_attr: brandAttr,
            model_attr: modelAttr,
            gtin_attr: gtinAttr,
        },
    };
}
