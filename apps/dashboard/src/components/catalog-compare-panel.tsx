"use client";

import React, { useMemo, useState } from 'react';
import {
    CheckCircle2, AlertCircle, AlertTriangle, ExternalLink, Layers, Package, X, Scale,
} from 'lucide-react';
import { cn } from '@/lib/utils';

export interface CatalogCompareAttribute {
    id: string;
    name?: string;
    value_name?: string | null;
}

export interface CatalogCompareSource {
    titulo: string;
    pictures?: string[];
    url_imagen?: string | null;
    permalink?: string | null;
    precio_venta?: number | null;
    seller_sku?: string | null;
    gtin?: string | null;
    brand?: string | null;
    model?: string | null;
    cantidad_requerida?: number | null;
    components_count?: number | null;
    es_bundle?: boolean;
    source_catalog_product_id?: string | null;
    weight_g?: number | null;
    height_cm?: number | null;
    width_cm?: number | null;
    length_cm?: number | null;
    volume?: string | null;
    sales_format?: string | null;
    external_item_id?: string | null;
}

export interface CatalogCompareCandidate {
    id: string;
    name: string;
    domain_id?: string | null;
    permalink?: string | null;
    picture?: string | null;
    pictures?: string[];
    short_description?: string | null;
    reference_price?: number | null;
    presentation?: {
        brand?: string | null;
        model?: string | null;
        gtin?: string | null;
        units_per_pack?: string | null;
        unit_weight?: string | null;
        net_weight?: string | null;
        volume?: string | null;
        sales_format?: string | null;
    };
    attributes?: CatalogCompareAttribute[];
}

export interface CatalogCompareCongruence {
    level: 'congruent_inherited' | 'needs_review' | 'mismatch' | 'none';
    reasons: string[];
}

interface CatalogComparePanelProps {
    source: CatalogCompareSource;
    candidate: CatalogCompareCandidate | null;
    congruence?: CatalogCompareCongruence | null;
    compact?: boolean;
    emptyMessage?: string;
    actions?: React.ReactNode;
}

function normStr(v: unknown): string {
    return v == null ? '' : String(v).trim().toLowerCase();
}

function parseGrams(raw: unknown): number | null {
    if (raw == null) return null;
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    const s = String(raw).trim().toLowerCase();
    const m = s.match(/(-?\d+(?:\.\d+)?)\s*(kg|mg|g|lb|oz)?/i);
    if (!m) return null;
    const n = Number(m[1]);
    if (!Number.isFinite(n)) return null;
    const unit = (m[2] || 'g').toLowerCase();
    if (unit === 'kg') return Math.round(n * 1000);
    if (unit === 'mg') return Math.round(n / 1000);
    if (unit === 'lb') return Math.round(n * 453.592);
    if (unit === 'oz') return Math.round(n * 28.3495);
    return Math.round(n);
}

function parseCm(raw: unknown): number | null {
    if (raw == null) return null;
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    const s = String(raw).trim().toLowerCase();
    const m = s.match(/(-?\d+(?:\.\d+)?)\s*(mm|cm|m|ft|in|")?/i);
    if (!m) return null;
    const n = Number(m[1]);
    if (!Number.isFinite(n)) return null;
    const unit = (m[2] || 'cm').toLowerCase();
    if (unit === 'mm') return Math.round((n / 10) * 10) / 10;
    if (unit === 'm') return Math.round(n * 100 * 10) / 10;
    return Math.round(n * 10) / 10;
}

function parseNum(raw: unknown): number | null {
    if (raw == null) return null;
    const m = String(raw).match(/-?\d+(?:\.\d+)?/);
    return m ? Number(m[0]) : null;
}

export function CatalogComparePanel({
    source,
    candidate,
    congruence,
    compact = false,
    emptyMessage = 'No se encontró ficha automática. Usa "Corregir / Buscar otro" si quieres buscar por texto o pegar un MLM.',
    actions,
}: CatalogComparePanelProps) {
    const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);

    const srcPics = useMemo(() => {
        const list = (source.pictures || []).filter(Boolean);
        if (list.length > 0) return list.slice(0, compact ? 3 : 4);
        return source.url_imagen ? [source.url_imagen] : [];
    }, [source.pictures, source.url_imagen, compact]);

    const catPics = useMemo(() => {
        if (!candidate) return [];
        const list = (candidate.pictures || []).filter(Boolean);
        if (list.length > 0) return list.slice(0, compact ? 3 : 4);
        return candidate.picture ? [candidate.picture] : [];
    }, [candidate, compact]);

    const attrMap = useMemo(() => {
        const map = new Map<string, string>();
        for (const a of candidate?.attributes || []) {
            if (a?.id && a?.value_name != null && String(a.value_name).trim() !== '') {
                map.set(a.id.toUpperCase(), String(a.value_name).trim());
            }
        }
        return map;
    }, [candidate?.attributes]);

    const catAttr = (id: string) => attrMap.get(id.toUpperCase()) || null;

    const catHasPackageWeight = Boolean(
        catAttr('PACKAGE_WEIGHT') || catAttr('NET_WEIGHT') || catAttr('WEIGHT') || candidate?.presentation?.net_weight || candidate?.presentation?.unit_weight,
    );

    const rows = useMemo(() => {
        if (!candidate) return [];
        const pres = candidate.presentation || {};
        const catWeightStr =
            catAttr('PACKAGE_WEIGHT')
            || pres.net_weight
            || pres.unit_weight
            || catAttr('NET_WEIGHT')
            || catAttr('WEIGHT')
            || catAttr('UNIT_WEIGHT')
            || null;
        const catVolStr = pres.volume || catAttr('VOLUME_CAPACITY') || catAttr('NET_VOLUME') || catAttr('UNIT_VOLUME') || null;
        const catPackStr = pres.units_per_pack || catAttr('UNITS_PER_PACK') || catAttr('UNITS_PER_PACKAGE') || null;
        const catFormatStr = pres.sales_format || catAttr('SALES_FORMAT') || catAttr('SALE_FORMAT') || null;
        const catBrand = pres.brand || catAttr('BRAND') || null;
        const catModel = pres.model || catAttr('MODEL') || null;
        const catGtin = pres.gtin || catAttr('GTIN') || catAttr('EAN') || catAttr('UPC') || null;

        const srcPackLabel = source.cantidad_requerida && source.cantidad_requerida > 1
            ? `${source.cantidad_requerida} u.`
            : (source.cantidad_requerida === 1 ? '1 u.' : null);

        const defs: Array<{
            label: string;
            propio: string | null;
            catalogo: string | null;
            kind: 'text' | 'grams' | 'cm' | 'number';
        }> = [
            { label: 'Nombre', propio: source.titulo || null, catalogo: candidate.name || null, kind: 'text' },
            { label: 'Marca', propio: source.brand || null, catalogo: catBrand, kind: 'text' },
            { label: 'Modelo', propio: source.model || null, catalogo: catModel, kind: 'text' },
            { label: 'GTIN / EAN', propio: source.gtin || null, catalogo: catGtin, kind: 'text' },
            { label: 'Unid. / Pack', propio: srcPackLabel, catalogo: catPackStr, kind: 'number' },
            {
                label: 'Peso',
                propio: source.weight_g != null && source.weight_g > 0 ? `${Math.round(source.weight_g)} g` : null,
                catalogo: catWeightStr,
                kind: 'grams',
            },
            { label: 'Volumen', propio: source.volume || null, catalogo: catVolStr, kind: 'text' },
            {
                label: 'Largo',
                propio: source.length_cm != null && source.length_cm > 0 ? `${Math.round(source.length_cm * 10) / 10} cm` : null,
                catalogo: catAttr('PACKAGE_LENGTH') || catAttr('LENGTH'),
                kind: 'cm',
            },
            {
                label: 'Ancho',
                propio: source.width_cm != null && source.width_cm > 0 ? `${Math.round(source.width_cm * 10) / 10} cm` : null,
                catalogo: catAttr('PACKAGE_WIDTH') || catAttr('WIDTH'),
                kind: 'cm',
            },
            {
                label: 'Alto',
                propio: source.height_cm != null && source.height_cm > 0 ? `${Math.round(source.height_cm * 10) / 10} cm` : null,
                catalogo: catAttr('PACKAGE_HEIGHT') || catAttr('HEIGHT'),
                kind: 'cm',
            },
            { label: 'Formato', propio: source.sales_format || null, catalogo: catFormatStr, kind: 'text' },
        ];

        return defs.filter((r) => r.propio != null || r.catalogo != null);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [candidate, source, attrMap]);

    const extraAttrs = useMemo(() => {
        const core = new Set([
            'BRAND', 'MODEL', 'GTIN', 'EAN', 'UPC',
            'UNITS_PER_PACK', 'UNITS_PER_PACKAGE', 'SALES_FORMAT', 'SALE_FORMAT',
            'PACKAGE_WEIGHT', 'NET_WEIGHT', 'WEIGHT', 'UNIT_WEIGHT',
            'PACKAGE_LENGTH', 'LENGTH', 'PACKAGE_WIDTH', 'WIDTH', 'PACKAGE_HEIGHT', 'HEIGHT',
            'VOLUME_CAPACITY', 'NET_VOLUME', 'UNIT_VOLUME',
        ]);
        return (candidate?.attributes || []).filter(
            (a) => a?.id && !core.has(a.id.toUpperCase()) && a.value_name != null && String(a.value_name).trim() !== '',
        );
    }, [candidate?.attributes]);

    const imgSizeCls = compact ? 'w-12 h-12' : 'w-16 h-16';
    const textXs = compact ? 'text-[10px]' : 'text-xs';
    const microText = compact ? 'text-[9px]' : 'text-[11px]';

    const lvl = congruence?.level;

    return (
        <div className="space-y-3">
            {/* Cabecera origen vs catálogo + galería de imágenes */}
            <div className={cn('grid grid-cols-1 gap-3', !compact && 'lg:grid-cols-2')}>
                {/* Tu producto */}
                <div className="p-3 rounded-lg border border-[var(--border)] bg-[var(--surface-2)]/50 space-y-2">
                    <div className="flex items-center justify-between gap-2 text-[10px] font-bold uppercase text-[var(--text-faint)]">
                        <span>Tu producto origen</span>
                        <div className="flex items-center gap-2 font-mono">
                            {source.external_item_id && <span>{source.external_item_id}</span>}
                            {source.permalink && (
                                <a href={source.permalink} target="_blank" rel="noreferrer" className="text-[var(--accent)] hover:underline inline-flex items-center gap-0.5">
                                    Ver <ExternalLink className="w-2.5 h-2.5" />
                                </a>
                            )}
                        </div>
                    </div>

                    <div className="flex flex-wrap gap-1.5">
                        {srcPics.length > 0 ? srcPics.map((url, idx) => (
                            <button
                                key={idx}
                                type="button"
                                onClick={() => setLightboxUrl(url)}
                                className="rounded-lg overflow-hidden border border-[var(--border)] hover:border-[var(--accent)] transition-colors bg-white shrink-0"
                                title="Clic para ampliar"
                            >
                                <img src={url} alt="" className={cn(imgSizeCls, 'object-cover')} />
                            </button>
                        )) : (
                            <div className={cn(imgSizeCls, 'rounded-lg bg-[var(--surface-2)] border border-[var(--border)] flex items-center justify-center shrink-0')}>
                                <Package className="w-5 h-5 text-[var(--text-faint)]" />
                            </div>
                        )}
                    </div>

                    <p className={cn('font-bold text-[var(--text)]', compact ? 'text-[11px] line-clamp-2' : 'text-xs')}>
                        {source.titulo}
                    </p>

                    <div className={cn('flex flex-wrap gap-1.5', microText, 'text-[var(--text-muted)]')}>
                        {source.seller_sku && (
                            <span className="font-mono px-1.5 py-0.5 rounded bg-[var(--surface)] border border-[var(--border)]">
                                SKU: {source.seller_sku}
                            </span>
                        )}
                        {source.precio_venta != null && (
                            <span className="font-mono px-1.5 py-0.5 rounded bg-[var(--surface)] border border-[var(--border)]">
                                ${Number(source.precio_venta).toLocaleString('es-MX')}
                            </span>
                        )}
                        {source.cantidad_requerida != null && (
                            <span className="px-1.5 py-0.5 rounded bg-[var(--surface)] border border-[var(--border)] font-semibold">
                                Pack: ×{source.cantidad_requerida}
                            </span>
                        )}
                        {source.es_bundle && (
                            <span className="px-1.5 py-0.5 rounded bg-[var(--err)]/15 text-[var(--err)] font-bold">
                                Kit ({source.components_count || 2}+ comp.)
                            </span>
                        )}
                        {source.source_catalog_product_id ? (
                            <span className="px-1.5 py-0.5 rounded bg-[var(--info)]/15 text-[var(--info)] font-mono font-bold">
                                En origen: {source.source_catalog_product_id}
                            </span>
                        ) : source.external_item_id ? (
                            <span className="px-1.5 py-0.5 rounded bg-[var(--warn)]/15 text-[var(--warn)] font-semibold">
                                Sin catálogo en origen
                            </span>
                        ) : null}
                    </div>
                </div>

                {/* Catálogo MeLi */}
                <div className="p-3 rounded-lg border border-[var(--border)] bg-[var(--surface-2)]/50 space-y-2">
                    <div className="flex items-center justify-between gap-2 text-[10px] font-bold uppercase">
                        <span className="text-[var(--text-faint)]">Ficha Catálogo MeLi</span>
                        <div className="flex items-center gap-1.5 flex-wrap">
                            {candidate && catHasPackageWeight && (
                                <span
                                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[var(--ok)]/10 text-[var(--ok)] font-semibold normal-case"
                                    title="La ficha de catálogo define peso, lo que ayuda a evitar sobrepeso automático de MeLi"
                                >
                                    <Scale className="w-2.5 h-2.5" /> Con peso en ficha
                                </span>
                            )}
                            {lvl && (
                                <span
                                    className={cn(
                                        'px-2 py-0.5 rounded-full font-bold',
                                        lvl === 'congruent_inherited'
                                            ? 'bg-[var(--ok)]/15 text-[var(--ok)]'
                                            : lvl === 'mismatch'
                                                ? 'bg-[var(--err)]/15 text-[var(--err)]'
                                                : lvl === 'needs_review'
                                                    ? 'bg-[var(--warn)]/15 text-[var(--warn)]'
                                                    : 'bg-[var(--surface)] text-[var(--text-faint)]',
                                    )}
                                >
                                    {lvl === 'congruent_inherited'
                                        ? '🟢 Heredado congruente'
                                        : lvl === 'mismatch'
                                            ? '🔴 Discrepancia detectada'
                                            : lvl === 'needs_review'
                                                ? '🟡 Por validar'
                                                : '⚪ Sin ficha en MeLi'}
                                </span>
                            )}
                        </div>
                    </div>

                    {candidate ? (
                        <>
                            <div className="flex flex-wrap gap-1.5">
                                {catPics.length > 0 ? catPics.map((pic, pi) => (
                                    <button
                                        key={pi}
                                        type="button"
                                        onClick={() => setLightboxUrl(pic)}
                                        className="rounded-lg overflow-hidden border border-[var(--border)] hover:border-[var(--accent)] transition-colors bg-white shrink-0"
                                        title="Clic para ampliar"
                                    >
                                        <img src={pic} alt="" className={cn(imgSizeCls, 'object-cover')} />
                                    </button>
                                )) : (
                                    <div className={cn(imgSizeCls, 'rounded-lg bg-[var(--surface-2)] border border-[var(--border)] flex items-center justify-center shrink-0')}>
                                        <Layers className="w-5 h-5 text-[var(--text-faint)]" />
                                    </div>
                                )}
                            </div>

                            <div className="flex items-start justify-between gap-2">
                                <p className={cn('font-bold text-[var(--text)]', compact ? 'text-[11px] line-clamp-2' : 'text-xs')}>
                                    {candidate.name}
                                </p>
                                <a
                                    href={candidate.permalink || `https://www.mercadolibre.com.mx/p/${encodeURIComponent(candidate.id)}`}
                                    target="_blank"
                                    rel="noreferrer"
                                    className="inline-flex items-center gap-1 text-[10px] font-mono text-[var(--accent)] hover:underline shrink-0"
                                >
                                    {candidate.id} <ExternalLink className="w-3 h-3" />
                                </a>
                            </div>

                            <div className={cn('flex flex-wrap gap-1.5', microText, 'text-[var(--text-muted)]')}>
                                {candidate.reference_price != null && (
                                    <span className="font-mono px-1.5 py-0.5 rounded bg-[var(--surface)] border border-[var(--border)] font-semibold text-[var(--text)]">
                                        Ref. MeLi: ${Number(candidate.reference_price).toLocaleString('es-MX')}
                                    </span>
                                )}
                                {candidate.domain_id && (
                                    <span className="font-mono px-1.5 py-0.5 rounded bg-[var(--surface)] border border-[var(--border)]">
                                        {candidate.domain_id.replace(/^MLM-/, '')}
                                    </span>
                                )}
                            </div>

                            {candidate.short_description && (
                                <p className={cn('text-[var(--text-muted)] leading-snug line-clamp-3', microText)}>
                                    {candidate.short_description}
                                </p>
                            )}
                        </>
                    ) : (
                        <p className={cn('text-[var(--text-faint)] py-3', textXs)}>{emptyMessage}</p>
                    )}

                    {congruence && congruence.reasons.length > 0 && (
                        <div className="space-y-0.5 pt-1">
                            {congruence.reasons.map((r, ri) => (
                                <p
                                    key={ri}
                                    className={cn(
                                        'text-[11px] flex items-start gap-1',
                                        lvl === 'mismatch' ? 'text-[var(--err)] font-semibold' : 'text-[var(--warn)]',
                                    )}
                                >
                                    <AlertTriangle className="w-3 h-3 shrink-0 mt-0.5" /> {r}
                                </p>
                            ))}
                        </div>
                    )}
                </div>
            </div>

            {/* Tabla comparativa campo por campo con semáforo */}
            {candidate && rows.length > 0 && (
                <div className="rounded-lg border border-[var(--border)] bg-[var(--surface)] p-2.5 space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-[10px] font-bold uppercase tracking-wider text-[var(--text-faint)]">
                            Comparación campo por campo
                        </span>
                        <div className="flex items-center gap-3 text-[10px]">
                            <span className="inline-flex items-center gap-1 text-[var(--ok)]">
                                <CheckCircle2 className="w-3 h-3" /> coincide
                            </span>
                            <span className="inline-flex items-center gap-1 text-[var(--warn)]">
                                <AlertCircle className="w-3 h-3" /> difiere
                            </span>
                        </div>
                    </div>

                    <div className={cn('grid grid-cols-[88px_1fr_1fr] gap-2 font-bold uppercase text-[var(--text-faint)] border-b border-[var(--border)] pb-1', compact ? 'text-[9px]' : 'text-[10px]')}>
                        <span>Campo</span>
                        <span>Tu producto</span>
                        <span>Catálogo MeLi</span>
                    </div>

                    <div className="divide-y divide-[var(--border)]/50">
                        {rows.map((row) => {
                            const both = row.propio != null && row.propio !== '' && row.catalogo != null && row.catalogo !== '';
                            let match = false;
                            if (both) {
                                if (row.kind === 'grams') {
                                    const g1 = parseGrams(row.propio);
                                    const g2 = parseGrams(row.catalogo);
                                    match = g1 != null && g2 != null && Math.abs(g1 - g2) <= Math.max(5, Math.round(g1 * 0.05));
                                } else if (row.kind === 'cm') {
                                    const c1 = parseCm(row.propio);
                                    const c2 = parseCm(row.catalogo);
                                    match = c1 != null && c2 != null && Math.abs(c1 - c2) <= 0.5;
                                } else if (row.kind === 'number') {
                                    const n1 = parseNum(row.propio);
                                    const n2 = parseNum(row.catalogo);
                                    match = n1 != null && n2 != null && n1 === n2;
                                } else {
                                    match = normStr(row.propio) === normStr(row.catalogo);
                                }
                            }
                            const tone = match ? 'text-[var(--ok)]' : both ? 'text-[var(--warn)]' : 'text-[var(--text-muted)]';
                            return (
                                <div
                                    key={row.label}
                                    className={cn('grid grid-cols-[88px_1fr_1fr] gap-2 py-1 items-start', microText)}
                                >
                                    <span className="text-[var(--text-faint)] font-medium">{row.label}</span>
                                    <span className={cn(tone, both && 'font-semibold', 'break-words')}>{row.propio || '—'}</span>
                                    <span className={cn(tone, both && 'font-semibold', 'break-words')}>{row.catalogo || '—'}</span>
                                </div>
                            );
                        })}
                    </div>

                    {extraAttrs.length > 0 && (
                        <details className="border-t border-[var(--border)] pt-1.5">
                            <summary className={cn('font-bold text-[var(--text-faint)] cursor-pointer select-none hover:text-[var(--text)]', microText)}>
                                Todos los atributos del catálogo ({extraAttrs.length})
                            </summary>
                            <div className="mt-1.5 grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1 max-h-40 overflow-y-auto pr-1">
                                {extraAttrs.map((a) => (
                                    <div key={a.id} className={cn('flex justify-between gap-2 border-b border-[var(--border)]/40 py-0.5', microText)}>
                                        <span className="text-[var(--text-faint)] shrink-0">{a.name || a.id}</span>
                                        <span className="text-[var(--text)] text-right break-words">{a.value_name || '—'}</span>
                                    </div>
                                ))}
                            </div>
                        </details>
                    )}
                </div>
            )}

            {actions && <div>{actions}</div>}

            {/* Lightbox simple */}
            {lightboxUrl && (
                <div
                    className="fixed inset-0 z-[70] bg-black/80 flex items-center justify-center p-4"
                    onClick={() => setLightboxUrl(null)}
                >
                    <div className="relative max-w-2xl max-h-[85vh]" onClick={(e) => e.stopPropagation()}>
                        <button
                            type="button"
                            onClick={() => setLightboxUrl(null)}
                            className="absolute -top-3 -right-3 w-8 h-8 rounded-full bg-[var(--surface)] border border-[var(--border)] text-[var(--text)] flex items-center justify-center shadow-lg"
                            aria-label="Cerrar imagen"
                        >
                            <X className="w-4 h-4" />
                        </button>
                        <img src={lightboxUrl} alt="" className="max-w-full max-h-[82vh] rounded-xl bg-white object-contain" />
                    </div>
                </div>
            )}
        </div>
    );
}
