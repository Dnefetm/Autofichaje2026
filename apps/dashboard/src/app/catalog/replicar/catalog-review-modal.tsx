'use client';

import React, { useEffect, useMemo, useState } from 'react';
import {
    X, RefreshCw, CheckCircle2, AlertTriangle, XCircle, ExternalLink, Search, Layers, RotateCcw,
} from 'lucide-react';
import { Btn } from '@/components/ui/Btn';
import { cn } from '@/lib/utils';
import { toast } from 'sonner';
import { CatalogComparePanel } from '@/components/catalog-compare-panel';

interface CatalogCandidatePresentation {
    brand: string | null;
    model: string | null;
    gtin: string | null;
    units_per_pack: string | null;
    unit_weight: string | null;
    net_weight: string | null;
    volume: string | null;
    sales_format: string | null;
}

interface FormattedCatalogProduct {
    id: string;
    name: string;
    domain_id: string | null;
    permalink: string;
    picture: string | null;
    pictures: string[];
    short_description?: string | null;
    reference_price?: number | null;
    presentation: CatalogCandidatePresentation;
    attributes?: Array<{ id: string; name?: string; value_name?: string | null }>;
}

interface CatalogCandidateRow {
    publicacion_id: string;
    external_item_id: string;
    source: {
        titulo: string;
        url_imagen: string | null;
        pictures?: string[];
        permalink: string | null;
        precio_venta: number | null;
        seller_sku: string | null;
        gtin: string | null;
        brand: string | null;
        model: string | null;
        cantidad_requerida: number;
        components_count: number;
        es_bundle: boolean;
        source_catalog_product_id: string | null;
        weight_g?: number | null;
        height_cm?: number | null;
        width_cm?: number | null;
        length_cm?: number | null;
    };
    candidate: FormattedCatalogProduct | null;
    congruence: {
        level: 'congruent_inherited' | 'needs_review' | 'mismatch' | 'none';
        reasons: string[];
    };
    decision: 'approve' | 'discard' | null;
    approved_catalog_product_id: string | null;
}

interface CatalogReviewModalProps {
    open: boolean;
    onClose: () => void;
    sourceMarketplaceId: string;
    targetMarketplaceId: string;
    publicacionIds: string[];
    onUpdated: () => void;
}

type TabFilter = 'all' | 'mismatch' | 'needs_review' | 'congruent_inherited' | 'approved' | 'discarded';

export function CatalogReviewModal({
    open,
    onClose,
    sourceMarketplaceId,
    targetMarketplaceId,
    publicacionIds,
    onUpdated,
}: CatalogReviewModalProps) {
    const [loading, setLoading] = useState(false);
    const [savingId, setSavingId] = useState<string | null>(null);
    const [bulkApproving, setBulkApproving] = useState(false);
    const [items, setItems] = useState<CatalogCandidateRow[]>([]);
    const [meliWarning, setMeliWarning] = useState<string | null>(null);
    const [tab, setTab] = useState<TabFilter>('all');

    // Estado de búsqueda inline para "Corregir catálogo"
    const [searchOpenFor, setSearchOpenFor] = useState<string | null>(null);
    const [searchQuery, setSearchQuery] = useState('');
    const [searching, setSearching] = useState(false);
    const [searchResults, setSearchResults] = useState<FormattedCatalogProduct[]>([]);

    async function loadCandidates() {
        if (!open || !sourceMarketplaceId || !targetMarketplaceId || publicacionIds.length === 0) return;
        setLoading(true);
        setMeliWarning(null);
        try {
            const res = await fetch('/api/catalog/replicar/catalog-candidates', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    source_marketplace_id: sourceMarketplaceId,
                    target_marketplace_id: targetMarketplaceId,
                    publicacion_ids: publicacionIds,
                }),
            });
            const data = await res.json();
            if (!res.ok || !data?.ok) throw new Error(data?.error || 'Error analizando catálogos');
            setItems(data.items || []);
            if (data.meli_warning) setMeliWarning(data.meli_warning);
        } catch (err: any) {
            toast.error(err?.message || 'Error cargando candidatos de catálogo');
        } finally {
            setLoading(false);
        }
    }

    useEffect(() => {
        if (open) {
            setSearchOpenFor(null);
            setSearchResults([]);
            loadCandidates();
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open, sourceMarketplaceId, targetMarketplaceId, publicacionIds.join(',')]);

    const counts = useMemo(() => ({
        all: items.length,
        mismatch: items.filter((i) => i.congruence.level === 'mismatch').length,
        needs_review: items.filter((i) => i.congruence.level === 'needs_review').length,
        congruent_inherited: items.filter((i) => i.congruence.level === 'congruent_inherited').length,
        approved: items.filter((i) => i.decision === 'approve').length,
        discarded: items.filter((i) => i.decision === 'discard').length,
        congruentPending: items.filter(
            (i) => i.congruence.level === 'congruent_inherited' && i.decision !== 'approve' && Boolean(i.candidate?.id),
        ).length,
    }), [items]);

    const filteredItems = useMemo(() => {
        if (tab === 'all') return items;
        if (tab === 'approved') return items.filter((i) => i.decision === 'approve');
        if (tab === 'discarded') return items.filter((i) => i.decision === 'discard');
        return items.filter((i) => i.congruence.level === tab);
    }, [items, tab]);

    async function saveDecision(
        row: CatalogCandidateRow,
        decision: 'approve' | 'discard' | null,
        chosenCatalog?: FormattedCatalogProduct | null,
    ) {
        const cat = chosenCatalog ?? row.candidate;
        if (decision === 'approve' && !cat?.id) {
            toast.warning('No hay ficha de catálogo seleccionada para aprobar');
            return;
        }
        setSavingId(row.publicacion_id);
        try {
            const res = await fetch('/api/catalog/replicar/item-state', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    action: 'save_catalog_decision',
                    target_marketplace_id: targetMarketplaceId,
                    source_publicacion_id: row.publicacion_id,
                    catalog_decision: decision,
                    ...(decision === 'approve' && cat
                        ? { approved_catalog_product_id: cat.id, approved_catalog_name: cat.name }
                        : {}),
                }),
            });
            const data = await res.json();
            if (!res.ok || !data?.ok) throw new Error(data?.error || 'Error guardando decisión');

            setItems((prev) =>
                prev.map((it) =>
                    it.publicacion_id !== row.publicacion_id
                        ? it
                        : {
                            ...it,
                            decision,
                            approved_catalog_product_id: decision === 'approve' && cat ? cat.id : null,
                            candidate: chosenCatalog ?? it.candidate,
                        },
                ),
            );
            if (chosenCatalog) {
                setSearchOpenFor(null);
                setSearchResults([]);
            }
            onUpdated();
        } catch (err: any) {
            toast.error(err?.message || 'Error guardando decisión');
        } finally {
            setSavingId(null);
        }
    }

    async function bulkApproveCongruent() {
        const targets = items.filter(
            (i) => i.congruence.level === 'congruent_inherited' && i.decision !== 'approve' && Boolean(i.candidate?.id),
        );
        if (targets.length === 0) return;
        setBulkApproving(true);
        try {
            const res = await fetch('/api/catalog/replicar/item-state', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    action: 'bulk_approve_catalog',
                    target_marketplace_id: targetMarketplaceId,
                    items: targets.map((t) => ({
                        source_publicacion_id: t.publicacion_id,
                        catalog_product_id: t.candidate!.id,
                        catalog_name: t.candidate!.name,
                    })),
                }),
            });
            const data = await res.json();
            if (!res.ok || !data?.ok) throw new Error(data?.error || 'Error aprobando congruentes');
            const approvedMap = new Map(targets.map((t) => [t.publicacion_id, t.candidate!]));
            setItems((prev) =>
                prev.map((it) => {
                    const hit = approvedMap.get(it.publicacion_id);
                    return hit
                        ? { ...it, decision: 'approve', approved_catalog_product_id: hit.id }
                        : it;
                }),
            );
            toast.success(`${targets.length} catálogo(s) congruentes aprobados`);
            onUpdated();
        } catch (err: any) {
            toast.error(err?.message || 'Error aprobando en bloque');
        } finally {
            setBulkApproving(false);
        }
    }

    async function runCatalogSearch(row: CatalogCandidateRow, customQ?: string) {
        const q = (customQ ?? searchQuery).trim();
        if (!q) return;
        setSearching(true);
        try {
            const res = await fetch(
                `/api/catalog/replicar/catalog-candidates?marketplace_id=${encodeURIComponent(sourceMarketplaceId)}&q=${encodeURIComponent(q)}`,
            );
            const data = await res.json();
            if (!res.ok || !data?.ok) throw new Error(data?.error || 'Error buscando catálogo');
            setSearchResults(data.results || []);
            if ((data.results || []).length === 0) {
                toast.info('Sin fichas de catálogo encontradas para esa búsqueda');
            }
        } catch (err: any) {
            toast.error(err?.message || 'Error buscando catálogo en MeLi');
        } finally {
            setSearching(false);
        }
    }

    if (!open) return null;

    return (
        <div className="fixed inset-0 z-50 bg-black/65 flex items-center justify-center p-4" onClick={onClose}>
            <div
                className="w-full max-w-6xl max-h-[92vh] bg-[var(--surface)] rounded-2xl border border-[var(--border)] flex flex-col shadow-2xl"
                onClick={(e) => e.stopPropagation()}
            >
                <div className="px-5 py-3.5 border-b border-[var(--border)] bg-[var(--surface-2)] flex flex-wrap items-center justify-between gap-2">
                    <div>
                        <h3 className="text-sm font-bold uppercase tracking-wider text-[var(--text)] flex items-center gap-2">
                            <Layers className="w-4 h-4 text-[var(--accent)]" />
                            Validador de Catálogo por Operario ({items.length})
                        </h3>
                        <p className="text-[11px] text-[var(--text-faint)]">
                            Solo se vincularán en destino los catálogos aprobados aquí. Los no aprobados o descartados nacerán solo como tradicional.
                        </p>
                    </div>
                    <div className="flex items-center gap-2">
                        {counts.congruentPending > 0 && (
                            <Btn
                                variant="ghost"
                                onClick={bulkApproveCongruent}
                                loading={bulkApproving}
                                icon={<CheckCircle2 className="w-3.5 h-3.5 text-[var(--ok)]" />}
                            >
                                Aprobar 🟢 congruentes ({counts.congruentPending})
                            </Btn>
                        )}
                        <button type="button" onClick={onClose} className="p-1.5 text-[var(--text-muted)] hover:text-[var(--text)]">
                            <X className="w-4 h-4" />
                        </button>
                    </div>
                </div>

                {/* Tabs de estado */}
                <div className="px-5 py-2.5 border-b border-[var(--border)] flex flex-wrap items-center gap-1.5 text-xs bg-[var(--surface)]">
                    {([
                        { id: 'all', label: `Todos (${counts.all})` },
                        { id: 'mismatch', label: `🔴 Discrepancias (${counts.mismatch})` },
                        { id: 'needs_review', label: `🟡 Por validar (${counts.needs_review})` },
                        { id: 'congruent_inherited', label: `🟢 Congruentes (${counts.congruent_inherited})` },
                        { id: 'approved', label: `✅ Aprobados (${counts.approved})` },
                        { id: 'discarded', label: `🚫 Descartados (${counts.discarded})` },
                    ] as const).map((t) => (
                        <button
                            key={t.id}
                            type="button"
                            onClick={() => setTab(t.id)}
                            className={cn(
                                'px-2.5 py-1 rounded-lg border text-[11px] font-semibold transition-all',
                                tab === t.id
                                    ? 'bg-[var(--accent)]/15 text-[var(--accent)] border-[var(--accent)]/40'
                                    : 'bg-[var(--surface-2)] text-[var(--text-muted)] border-[var(--border)]',
                            )}
                        >
                            {t.label}
                        </button>
                    ))}
                </div>

                {meliWarning && (
                    <div className="mx-5 mt-3 p-2.5 rounded-lg bg-[var(--warn)]/10 border border-[var(--warn)]/30 text-xs text-[var(--warn)]">
                        Aviso MeLi: {meliWarning}
                    </div>
                )}

                <div className="flex-1 overflow-y-auto p-5 space-y-4">
                    {loading ? (
                        <div className="py-16 text-center text-sm text-[var(--text-faint)]">
                            <RefreshCw className="w-6 h-6 animate-spin mx-auto mb-2 text-[var(--accent)]" />
                            Consultando fichas de catálogo en MeLi y comparando peso/piezas…
                        </div>
                    ) : filteredItems.length === 0 ? (
                        <div className="py-12 text-center text-sm text-[var(--text-faint)]">
                            No hay publicaciones en esta categoría.
                        </div>
                    ) : (
                        filteredItems.map((row) => {
                            const isBusy = savingId === row.publicacion_id;
                            const isSearchOpen = searchOpenFor === row.publicacion_id;
                            const lvl = row.congruence.level;
                            const cat = row.candidate;

                            return (
                                <div
                                    key={row.publicacion_id}
                                    className={cn(
                                        'rounded-xl border p-4 space-y-3',
                                        row.decision === 'approve'
                                            ? 'border-[var(--ok)]/40 bg-[var(--ok)]/5'
                                            : row.decision === 'discard'
                                                ? 'border-[var(--border)] bg-[var(--surface-2)]/60'
                                                : lvl === 'mismatch'
                                                    ? 'border-[var(--err)]/40 bg-[var(--err)]/5'
                                                    : 'border-[var(--border)] bg-[var(--surface)]',
                                    )}
                                >
                                    <CatalogComparePanel
                                        source={{
                                            ...row.source,
                                            external_item_id: row.external_item_id,
                                        }}
                                        candidate={cat}
                                        congruence={row.congruence}
                                    />

                                    {/* Acciones del operario */}
                                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                                        <div className="text-xs">
                                            {row.decision === 'approve' ? (
                                                <span className="inline-flex items-center gap-1 font-bold text-[var(--ok)]">
                                                    <CheckCircle2 className="w-3.5 h-3.5" />
                                                    Aprobado: publicará tradicional + opt-in a {row.approved_catalog_product_id}
                                                </span>
                                            ) : row.decision === 'discard' ? (
                                                <span className="inline-flex items-center gap-1 font-bold text-[var(--text-muted)]">
                                                    <XCircle className="w-3.5 h-3.5" />
                                                    Descartado: nacerá solo como publicación tradicional
                                                </span>
                                            ) : (
                                                <span className="text-[var(--text-faint)]">
                                                    Sin decisión: si lanzas así, nacerá solo tradicional (nunca vinculará sin tu aprobación).
                                                </span>
                                            )}
                                        </div>

                                        <div className="flex flex-wrap items-center gap-2">
                                            <button
                                                type="button"
                                                disabled={isBusy || !cat?.id}
                                                onClick={() => saveDecision(row, 'approve')}
                                                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-bold bg-[var(--ok)]/15 text-[var(--ok)] border border-[var(--ok)]/35 hover:brightness-110 disabled:opacity-40"
                                            >
                                                <CheckCircle2 className="w-3.5 h-3.5" /> Aprobar catálogo
                                            </button>
                                            <button
                                                type="button"
                                                disabled={isBusy}
                                                onClick={() => {
                                                    if (isSearchOpen) {
                                                        setSearchOpenFor(null);
                                                        setSearchResults([]);
                                                    } else {
                                                        const initQ = [row.source.brand, row.source.model].filter(Boolean).join(' ') || row.source.titulo;
                                                        setSearchOpenFor(row.publicacion_id);
                                                        setSearchQuery(initQ);
                                                        setSearchResults([]);
                                                        runCatalogSearch(row, initQ);
                                                    }
                                                }}
                                                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-bold bg-[var(--surface-2)] text-[var(--text)] border border-[var(--border)] hover:border-[var(--accent)]"
                                            >
                                                <Search className="w-3.5 h-3.5 text-[var(--accent)]" /> Corregir / Buscar otro
                                            </button>
                                            <button
                                                type="button"
                                                disabled={isBusy}
                                                onClick={() => saveDecision(row, 'discard')}
                                                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-bold bg-[var(--err)]/10 text-[var(--err)] border border-[var(--err)]/30 hover:brightness-110 disabled:opacity-40"
                                            >
                                                <XCircle className="w-3.5 h-3.5" /> Descartar (solo tradicional)
                                            </button>
                                            {row.decision && (
                                                <button
                                                    type="button"
                                                    disabled={isBusy}
                                                    onClick={() => saveDecision(row, null)}
                                                    className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg text-[11px] text-[var(--text-faint)] hover:text-[var(--text)]"
                                                    title="Limpiar decisión"
                                                >
                                                    <RotateCcw className="w-3 h-3" />
                                                </button>
                                            )}
                                        </div>
                                    </div>

                                    {/* Buscador inline para elegir otra ficha de catálogo */}
                                    {isSearchOpen && (
                                        <div className="p-3 rounded-lg border border-[var(--accent)]/35 bg-[var(--surface-2)] space-y-3">
                                            <div className="flex flex-wrap gap-2">
                                                <input
                                                    type="text"
                                                    value={searchQuery}
                                                    onChange={(e) => setSearchQuery(e.target.value)}
                                                    onKeyDown={(e) => { if (e.key === 'Enter') runCatalogSearch(row); }}
                                                    placeholder="Buscar por nombre/marca/modelo o pegar MLM... / URL de catálogo"
                                                    className="flex-1 min-w-[240px] px-3 py-1.5 text-xs rounded-lg border border-[var(--border)] bg-[var(--surface)]"
                                                />
                                                <Btn
                                                    onClick={() => runCatalogSearch(row)}
                                                    loading={searching}
                                                    icon={<Search className="w-3.5 h-3.5" />}
                                                >
                                                    Buscar en MeLi
                                                </Btn>
                                            </div>

                                            {searchResults.length > 0 && (
                                                <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                                                    {searchResults.map((alt) => (
                                                        <div key={alt.id} className="p-2.5 rounded-lg border border-[var(--border)] bg-[var(--surface)] space-y-2">
                                                            <div className="flex items-start gap-2.5">
                                                                <div className="flex flex-wrap gap-1 shrink-0 max-w-[140px]">
                                                                    {(alt.pictures?.length ? alt.pictures : (alt.picture ? [alt.picture] : [])).slice(0, 3).map((pic, pi) => (
                                                                        <img key={pi} src={pic} alt="" className="w-11 h-11 rounded object-cover border border-[var(--border)] bg-white" />
                                                                    ))}
                                                                </div>
                                                                <div className="min-w-0 flex-1 space-y-1 text-[11px]">
                                                                    <p className="font-bold text-[var(--text)] line-clamp-2">{alt.name}</p>
                                                                    <div className="flex flex-wrap gap-1.5 text-[10px] text-[var(--text-muted)]">
                                                                        <a href={alt.permalink} target="_blank" rel="noreferrer" className="font-mono text-[var(--accent)] hover:underline inline-flex items-center gap-0.5">
                                                                            {alt.id} <ExternalLink className="w-2.5 h-2.5" />
                                                                        </a>
                                                                        {alt.reference_price != null && (
                                                                            <span className="font-mono font-semibold text-[var(--text)]">
                                                                                · ${Number(alt.reference_price).toLocaleString('es-MX')}
                                                                            </span>
                                                                        )}
                                                                        {alt.presentation.units_per_pack && <span>· Pack: {alt.presentation.units_per_pack}</span>}
                                                                        {(alt.presentation.net_weight || alt.presentation.unit_weight) && (
                                                                            <span>· Peso: {alt.presentation.net_weight || alt.presentation.unit_weight}</span>
                                                                        )}
                                                                        {alt.presentation.volume && <span>· Vol: {alt.presentation.volume}</span>}
                                                                    </div>
                                                                    {alt.short_description && (
                                                                        <p className="text-[10px] text-[var(--text-faint)] line-clamp-2">{alt.short_description}</p>
                                                                    )}
                                                                </div>
                                                            </div>

                                                            {Array.isArray(alt.attributes) && alt.attributes.length > 0 && (
                                                                <details className="border-t border-[var(--border)]/60 pt-1">
                                                                    <summary className="text-[10px] font-semibold text-[var(--text-faint)] cursor-pointer select-none">
                                                                        Ver ficha completa ({alt.attributes.length} atributos)
                                                                    </summary>
                                                                    <div className="mt-1 space-y-0.5 max-h-28 overflow-y-auto text-[10px]">
                                                                        {alt.attributes.map((a) => (
                                                                            <div key={a.id} className="flex justify-between gap-2">
                                                                                <span className="text-[var(--text-faint)] shrink-0">{a.name || a.id}</span>
                                                                                <span className="text-[var(--text)] text-right">{a.value_name || '—'}</span>
                                                                            </div>
                                                                        ))}
                                                                    </div>
                                                                </details>
                                                            )}

                                                            <div className="flex justify-end">
                                                                <button
                                                                    type="button"
                                                                    disabled={isBusy}
                                                                    onClick={() => saveDecision(row, 'approve', alt)}
                                                                    className="px-2.5 py-1 rounded bg-[var(--ok)]/15 text-[var(--ok)] font-bold text-[10px] border border-[var(--ok)]/30 hover:brightness-110"
                                                                >
                                                                    Elegir y aprobar este catálogo
                                                                </button>
                                                            </div>
                                                        </div>
                                                    ))}
                                                </div>
                                            )}
                                        </div>
                                    )}
                                </div>
                            );
                        })
                    )}
                </div>

                <div className="px-5 py-3 border-t border-[var(--border)] bg-[var(--surface-2)] flex items-center justify-between text-xs">
                    <span className="text-[var(--text-muted)]">
                        Aprobados: <strong className="text-[var(--ok)]">{counts.approved}</strong> · Descartados: <strong>{counts.discarded}</strong>
                    </span>
                    <Btn onClick={onClose}>Listo</Btn>
                </div>
            </div>
        </div>
    );
}
