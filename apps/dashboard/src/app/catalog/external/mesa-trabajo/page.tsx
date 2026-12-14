"use client";

import React, { useState, useEffect, useCallback, useRef } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import {
    CheckCircle2, AlertCircle, Search, RefreshCw, ArrowRight, ArrowLeft,
    ExternalLink, Link2, Layers, DollarSign, ShieldCheck, Copy, Sparkles,
    ChevronLeft, ChevronRight, X, Loader2, Send, Package, Image as ImageIcon,
    Workflow, Check, SlidersHorizontal,
} from 'lucide-react';
import { Page } from '@/components/ui/Page';
import { PageHeader } from '@/components/ui/PageHeader';
import { Card } from '@/components/ui/Card';
import { Btn } from '@/components/ui/Btn';
import { cn } from '@/lib/utils';
import MappingModal from '@/components/mapping-modal';
import PricingAuditCard from '../[id]/pricing-audit-card';
import { FiscalVitrinaCard } from '../[id]/fiscal-vitrina-card';
import { LinkedConditionsCard } from '../[id]/linked-conditions-card';
import { CatalogReviewModal } from '../../replicar/catalog-review-modal';
import { DEFAULT_REPLICATION_POLICIES } from '@/lib/replication-batch';

type StageFilter =
    | 'all'
    | 'ready_to_replicate'
    | 'missing_mapping'
    | 'missing_price'
    | 'missing_sat'
    | 'missing_catalog'
    | 'missing_conditions'
    | 'under_review';

type DrawerTab = 'mapeo' | 'calidad' | 'precio' | 'catalogo' | 'replica';

interface AccountOption {
    id: string;
    account_name: string;
}

interface MesaSummary {
    total: number;
    ready_to_replicate: number;
    missing_mapping: number;
    missing_price: number;
    missing_sat: number;
    missing_catalog: number;
    missing_conditions: number;
    under_review: number;
}

interface AssocCondition {
    id?: string;
    external_item_id: string;
    listing_type_id: string;
    free_shipping: boolean;
    precio_venta: number;
    status_externo?: string;
}

interface LinkedConditionSelection {
    listing_type_id: 'gold_special' | 'gold_pro';
    free_shipping: boolean;
    price_override: number | null;
    source_ref_item_id?: string | null;
}

interface MesaTrabajoItem {
    publicacion_id: string;
    external_item_id: string;
    titulo: string;
    url_imagen: string | null;
    permalink: string | null;
    precio_venta: number | null;
    stock_publicado: number;
    status_externo: string;
    listing_type_id: string | null;
    category_id: string | null;
    logistic_type: string | null;
    free_shipping: boolean;
    seller_sku: string | null;
    brand: string | null;
    model: string | null;
    gtin: string | null;
    es_bundle: boolean;
    esta_mapeado: boolean;
    pictures_count: number;
    health: number | null;
    user_product_id: string | null;
    sold_quantity: number;
    articulo_id: string | null;
    cantidad_requerida: number | null;
    articulo_nombre: string | null;
    articulo_codigo_sat: string | null;
    local_stock: number | null;
    pricing_categoria: string | null;
    draft_price: number | null;
    precio_equilibrio: number | null;
    gap_dinero: number | null;
    ultima_auditoria_precio_el: string | null;
    ultima_auditoria_pub_el: string | null;
    source_catalog_product_id: string | null;
    catalog_decision: string | null;
    approved_catalog_product_id: string | null;
    replicated_in_target: boolean;
    target_publicacion_id: string | null;
    target_item_id: string | null;
    source_conditions_count: number;
    target_conditions_count: number;
    associated_conditions_json: AssocCondition[] | null;
    linked_conditions_selected_json: LinkedConditionSelection[] | null;
    stage_mapeo: boolean;
    stage_calidad: boolean;
    stage_precio: boolean;
    stage_catalogo: boolean;
    stage_replica: boolean;
    stage_condiciones: boolean;
    completed_stages: number;
    next_action: string;
    total_count: number;
}

const CONDITION_COMBOS: Array<{
    key: string;
    listing_type_id: 'gold_special' | 'gold_pro';
    free_shipping: boolean;
    label: string;
    badge: string;
}> = [
    { key: 'gold_special_false', listing_type_id: 'gold_special', free_shipping: false, label: 'Clásica · Comprador paga envío', badge: 'Clásica s/envío' },
    { key: 'gold_special_true', listing_type_id: 'gold_special', free_shipping: true, label: 'Clásica · Envío gratis', badge: 'Clásica c/envío' },
    { key: 'gold_pro_false', listing_type_id: 'gold_pro', free_shipping: false, label: 'Premium (MSI) · Comprador paga envío', badge: 'Premium s/envío' },
    { key: 'gold_pro_true', listing_type_id: 'gold_pro', free_shipping: true, label: 'Premium (MSI) · Envío gratis', badge: 'Premium c/envío' },
];

const NEXT_ACTION_META: Record<string, { label: string; cls: string }> = {
    completa: { label: 'Completa (6/6)', cls: 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30' },
    mapear: { label: '1. Mapear artículo', cls: 'bg-rose-500/15 text-rose-400 border-rose-500/30' },
    revisar_bloqueo: { label: '2. Revisar bloqueo MeLi', cls: 'bg-cyan-500/15 text-cyan-400 border-cyan-500/30' },
    completar_sat: { label: '2. Completar clave SAT', cls: 'bg-amber-500/15 text-amber-400 border-amber-500/30' },
    auditar_precio: { label: '3. Auditar precio', cls: 'bg-orange-500/15 text-orange-400 border-orange-500/30' },
    validar_catalogo: { label: '4. Validar catálogo', cls: 'bg-sky-500/15 text-sky-400 border-sky-500/30' },
    replicar: { label: '5. Lista p/ replicar', cls: 'bg-indigo-500/15 text-indigo-400 border-indigo-500/30' },
    agregar_condiciones: { label: '6. Agregar condiciones', cls: 'bg-violet-500/15 text-violet-400 border-violet-500/30' },
};

function fmtMoney(v: number | null | undefined): string {
    if (v === null || v === undefined || !Number.isFinite(Number(v))) return '—';
    return new Intl.NumberFormat('es-MX', { style: 'currency', currency: 'MXN', maximumFractionDigits: 2 }).format(Number(v));
}

function smartInitialTab(row: MesaTrabajoItem): DrawerTab {
    if (!row.stage_mapeo) return 'mapeo';
    if (!row.stage_calidad) return 'calidad';
    if (!row.stage_precio) return 'precio';
    if (!row.stage_catalogo) return 'catalogo';
    return 'replica';
}

function StationPill({
    num,
    label,
    done,
    onClick,
}: {
    num: number;
    label: string;
    done: boolean;
    onClick?: () => void;
}) {
    return (
        <button
            type="button"
            onClick={onClick}
            title={`Ir a estación ${num}: ${label}`}
            className={cn(
                'inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] font-medium border transition-colors cursor-pointer',
                done
                    ? 'bg-emerald-500/12 text-emerald-400 border-emerald-500/30 hover:bg-emerald-500/20'
                    : 'bg-[var(--surface-2)] text-[var(--text-muted)] border-[var(--border)] hover:border-[var(--accent)]/60'
            )}
        >
            <span>{num}</span>
            <span className="hidden xl:inline">{label}</span>
            {done ? <Check className="w-3 h-3" /> : <span className="w-1.5 h-1.5 rounded-full bg-amber-400/80" />}
        </button>
    );
}

export default function MesaTrabajoPage() {
    const [accounts, setAccounts] = useState<AccountOption[]>([]);
    const [sourceId, setSourceId] = useState<string>('');
    const [targetId, setTargetId] = useState<string>('');
    const [stage, setStage] = useState<StageFilter>('all');
    const [onlyWithStock, setOnlyWithStock] = useState<boolean>(false);
    const [searchInput, setSearchInput] = useState<string>('');
    const [searchDebounced, setSearchDebounced] = useState<string>('');
    const [offset, setOffset] = useState<number>(0);
    const limit = 50;

    const [loading, setLoading] = useState<boolean>(true);
    const [items, setItems] = useState<MesaTrabajoItem[]>([]);
    const [totalCount, setTotalCount] = useState<number>(0);
    const [summary, setSummary] = useState<MesaSummary>({
        total: 0,
        ready_to_replicate: 0,
        missing_mapping: 0,
        missing_price: 0,
        missing_sat: 0,
        missing_catalog: 0,
        missing_conditions: 0,
        under_review: 0,
    });

    // Drawer de atención por publicación
    const [activePubId, setActivePubId] = useState<string | null>(null);
    const [activeTab, setActiveTab] = useState<DrawerTab>('mapeo');
    const [drawerLoading, setDrawerLoading] = useState<boolean>(false);
    const [vitrinaData, setVitrinaData] = useState<any>(null);
    const [vitrinaError, setVitrinaError] = useState<string | null>(null);
    const [detailData, setDetailData] = useState<any>(null);

    // Modales embebidos
    const [mappingModalOpen, setMappingModalOpen] = useState<boolean>(false);
    const [catalogModalOpen, setCatalogModalOpen] = useState<boolean>(false);

    // Previsualización de mejoras (dry_run) en Estación 2
    const [improvingPreview, setImprovingPreview] = useState<boolean>(false);
    const [improveResult, setImproveResult] = useState<any>(null);
    const [applyingPictures, setApplyingPictures] = useState<boolean>(false);

    // Editor de condiciones secundarias pre-réplica (Estación 5)
    const [condDraft, setCondDraft] = useState<Record<string, { selected: boolean; price: string }>>({});
    const [savingConds, setSavingConds] = useState<boolean>(false);
    const [launchingReplication, setLaunchingReplication] = useState<boolean>(false);
    const [lastBatchId, setLastBatchId] = useState<string | null>(null);

    const searchTimerRef = useRef<NodeJS.Timeout | null>(null);

    useEffect(() => {
        if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
        searchTimerRef.current = setTimeout(() => {
            setSearchDebounced(searchInput.trim());
            setOffset(0);
        }, 300);
        return () => {
            if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
        };
    }, [searchInput]);

    const loadQueue = useCallback(async () => {
        setLoading(true);
        try {
            const params = new URLSearchParams();
            if (sourceId) params.set('source_marketplace_id', sourceId);
            if (targetId) params.set('target_marketplace_id', targetId);
            params.set('stage', stage);
            params.set('only_with_stock', String(onlyWithStock));
            if (searchDebounced) params.set('search', searchDebounced);
            params.set('limit', String(limit));
            params.set('offset', String(offset));

            const res = await fetch(`/api/catalog/external/mesa-trabajo?${params.toString()}`, { cache: 'no-store' });
            const json = await res.json();
            if (!res.ok || !json.ok) {
                toast.error(json?.error || 'Error cargando Mesa de Trabajo');
                return;
            }
            if (Array.isArray(json.accounts)) setAccounts(json.accounts);
            if (!sourceId && json.source_marketplace_id) setSourceId(json.source_marketplace_id);
            if (!targetId && json.target_marketplace_id) setTargetId(json.target_marketplace_id);
            setItems(json.items || []);
            setTotalCount(Number(json.total_count ?? 0));
            if (json.summary) setSummary(json.summary);
        } catch (err: any) {
            toast.error(err?.message || 'Error de red cargando Mesa de Trabajo');
        } finally {
            setLoading(false);
        }
    }, [sourceId, targetId, stage, onlyWithStock, searchDebounced, offset]);

    useEffect(() => {
        loadQueue();
    }, [loadQueue]);

    const activeIndex = activePubId ? items.findIndex(i => i.publicacion_id === activePubId) : -1;
    const activeRow: MesaTrabajoItem | null = activeIndex >= 0 ? items[activeIndex] : null;

    const initCondDraftFromRow = useCallback((row: MesaTrabajoItem) => {
        const next: Record<string, { selected: boolean; price: string }> = {};
        const savedMap = new Map<string, LinkedConditionSelection>();
        for (const s of row.linked_conditions_selected_json || []) {
            savedMap.set(`${s.listing_type_id}_${Boolean(s.free_shipping)}`, s);
        }
        const assocMap = new Map<string, AssocCondition>();
        for (const a of row.associated_conditions_json || []) {
            assocMap.set(`${a.listing_type_id}_${Boolean(a.free_shipping)}`, a);
        }
        for (const combo of CONDITION_COMBOS) {
            const saved = savedMap.get(combo.key);
            const assoc = assocMap.get(combo.key);
            const isBase =
                combo.listing_type_id === (row.listing_type_id || 'gold_special') &&
                combo.free_shipping === Boolean(row.free_shipping);
            const defaultPrice = saved?.price_override ?? assoc?.precio_venta ?? row.precio_venta ?? '';
            next[combo.key] = {
                selected: Boolean(saved) || (!isBase && Boolean(assoc) && (row.linked_conditions_selected_json?.length || 0) === 0),
                price: defaultPrice !== '' && defaultPrice !== null ? String(defaultPrice) : '',
            };
        }
        setCondDraft(next);
    }, []);

    const loadDrawerContext = useCallback(async (pubId: string) => {
        setDrawerLoading(true);
        setVitrinaError(null);
        setImproveResult(null);
        try {
            const [vRes, dRes] = await Promise.all([
                fetch(`/api/vitrinas/${pubId}`, { cache: 'no-store' }),
                fetch(`/api/catalog/external/mesa-trabajo?detail_pub_id=${pubId}`, { cache: 'no-store' }),
            ]);
            const vJson = await vRes.json().catch(() => null);
            const dJson = await dRes.json().catch(() => null);
            if (vRes.ok && vJson?.ok) {
                setVitrinaData(vJson);
            } else {
                setVitrinaData(null);
                setVitrinaError(vJson?.error || 'No se pudo cargar contexto de MeLi');
            }
            if (dRes.ok && dJson?.ok) {
                setDetailData(dJson);
            } else {
                setDetailData(null);
            }
        } catch (err: any) {
            setVitrinaError(err?.message || 'Error cargando ficha');
        } finally {
            setDrawerLoading(false);
        }
    }, []);

    const openDrawerForRow = (row: MesaTrabajoItem, forceTab?: DrawerTab) => {
        setActivePubId(row.publicacion_id);
        setActiveTab(forceTab || smartInitialTab(row));
        setLastBatchId(null);
        initCondDraftFromRow(row);
        loadDrawerContext(row.publicacion_id);
    };

    const refreshDrawerAndList = async () => {
        await loadQueue();
        if (activePubId) {
            await loadDrawerContext(activePubId);
        }
    };

    const goToRelativeRow = (delta: number) => {
        if (activeIndex < 0) return;
        const nextIdx = activeIndex + delta;
        if (nextIdx >= 0 && nextIdx < items.length) {
            openDrawerForRow(items[nextIdx]);
        }
    };

    const runImproveDryRun = async () => {
        if (!activeRow) return;
        setImprovingPreview(true);
        try {
            const res = await fetch(`/api/catalog/external/${activeRow.publicacion_id}/improve`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ dry_run: true }),
            });
            const json = await res.json();
            if (!res.ok || !json.ok) {
                toast.error(json?.error || 'Error analizando mejoras');
                return;
            }
            setImproveResult(json);
        } catch (err: any) {
            toast.error(err?.message || 'Error consultando mejoras');
        } finally {
            setImprovingPreview(false);
        }
    };

    const applySuggestedPictures = async () => {
        if (!activeRow || !improveResult) return;
        const current: string[] = improveResult.imagenes_actuales || [];
        const suggested: string[] = (improveResult.imagenes_sugeridas || []).map((s: any) => s.url).filter(Boolean);
        const merged = Array.from(new Set([...current, ...suggested])).slice(0, 12);
        if (merged.length <= current.length) {
            toast.info('No hay nuevas imágenes sugeridas por agregar');
            return;
        }
        setApplyingPictures(true);
        try {
            const res = await fetch(`/api/catalog/external/${activeRow.publicacion_id}/improve`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ dry_run: false, campos_aceptados: {}, imagenes: merged }),
            });
            const json = await res.json();
            if (!res.ok || !json.ok) {
                toast.error(json?.error || 'MeLi rechazó las imágenes');
                return;
            }
            toast.success(`Imágenes actualizadas en MeLi (${merged.length} fotos)`);
            await refreshDrawerAndList();
        } catch (err: any) {
            toast.error(err?.message || 'Error guardando imágenes');
        } finally {
            setApplyingPictures(false);
        }
    };

    const buildSelectedLinkedConditions = (): LinkedConditionSelection[] => {
        const list: LinkedConditionSelection[] = [];
        for (const combo of CONDITION_COMBOS) {
            const d = condDraft[combo.key];
            if (!d?.selected) continue;
            const parsed = Number(d.price);
            const assoc = (activeRow?.associated_conditions_json || []).find(
                a => a.listing_type_id === combo.listing_type_id && Boolean(a.free_shipping) === combo.free_shipping
            );
            list.push({
                listing_type_id: combo.listing_type_id,
                free_shipping: combo.free_shipping,
                price_override: Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed * 100) / 100 : null,
                source_ref_item_id: assoc?.external_item_id || null,
            });
        }
        return list;
    };

    const savePreReplicationConditions = async () => {
        if (!activeRow || !targetId) return;
        setSavingConds(true);
        try {
            const selected = buildSelectedLinkedConditions();
            const res = await fetch('/api/catalog/replicar/item-state', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    target_marketplace_id: targetId,
                    source_publicacion_id: activeRow.publicacion_id,
                    action: 'save_linked_conditions',
                    linked_conditions: selected,
                }),
            });
            const json = await res.json();
            if (!res.ok || !json.ok) {
                toast.error(json?.error || 'Error guardando condiciones');
                return;
            }
            toast.success(`Condiciones guardadas (${selected.length})`);
            await loadQueue();
        } catch (err: any) {
            toast.error(err?.message || 'Error guardando condiciones');
        } finally {
            setSavingConds(false);
        }
    };

    const launchSingleReplication = async () => {
        if (!activeRow || !sourceId || !targetId) return;
        setLaunchingReplication(true);
        try {
            const selected = buildSelectedLinkedConditions();
            const res = await fetch('/api/catalog/replicar/batch', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    source_marketplace_id: sourceId,
                    target_marketplace_id: targetId,
                    publicacion_ids: [activeRow.publicacion_id],
                    policies: DEFAULT_REPLICATION_POLICIES,
                    item_linked_conditions: selected.length > 0 ? { [activeRow.publicacion_id]: selected } : undefined,
                }),
            });
            const json = await res.json();
            if (!res.ok || !json.ok) {
                toast.error(json?.error || 'No se pudo lanzar la réplica');
                return;
            }
            setLastBatchId(json.batch?.id || null);
            toast.success(`Lote de réplica encolado (${selected.length > 0 ? `+${selected.length} condiciones` : 'publicación base'})`);
            await loadQueue();
        } catch (err: any) {
            toast.error(err?.message || 'Error lanzando réplica');
        } finally {
            setLaunchingReplication(false);
        }
    };

    const kpiCards: Array<{ key: StageFilter; title: string; count: number; hint: string; accent: string }> = [
        { key: 'all', title: 'Base total', count: summary.total, hint: 'Publicaciones base activas y en revisión', accent: 'border-[var(--border)]' },
        { key: 'ready_to_replicate', title: 'Listas p/ replicar', count: summary.ready_to_replicate, hint: 'Mapeo+Calidad+Precio+Catálogo OK', accent: 'border-indigo-500/40 text-indigo-400' },
        { key: 'missing_mapping', title: '1. Sin mapear', count: summary.missing_mapping, hint: 'Requiere vínculo a catálogo interno', accent: 'border-rose-500/40 text-rose-400' },
        { key: 'missing_sat', title: '2. Sin SAT / Calidad', count: summary.missing_sat, hint: 'Falta clave SAT 8 dígitos en artículo', accent: 'border-amber-500/40 text-amber-400' },
        { key: 'missing_price', title: '3. Precio / Pérdida', count: summary.missing_price, hint: 'Sin auditoría o bajo equilibrio', accent: 'border-orange-500/40 text-orange-400' },
        { key: 'missing_catalog', title: '4. Validar catálogo', count: summary.missing_catalog, hint: 'Requiere aprobar/descartar match MeLi', accent: 'border-sky-500/40 text-sky-400' },
        { key: 'missing_conditions', title: '6. Sin condiciones', count: summary.missing_conditions, hint: 'Ya en destino con menos condiciones UP que en origen', accent: 'border-violet-500/40 text-violet-400' },
        { key: 'under_review', title: 'En revisión MeLi', count: summary.under_review, hint: 'Publicaciones under_review', accent: 'border-cyan-500/40 text-cyan-400' },
    ];

    const pageStart = totalCount === 0 ? 0 : offset + 1;
    const pageEnd = Math.min(offset + items.length, totalCount);

    return (
        <Page>
            <PageHeader
                title="Mesa de Trabajo Unificada"
                description="Flujo guiado en 6 estaciones: 1. Mapeo → 2. Calidad/SAT → 3. Precio → 4. Catálogo MeLi → 5. Réplica → 6. Condiciones de venta."
                actions={
                    <div className="flex flex-wrap items-center gap-2">
                        <Link href="/catalog/external">
                            <Btn variant="outline" size="sm">
                                <ArrowLeft className="w-3.5 h-3.5" /> Vitrinas MeLi
                            </Btn>
                        </Link>
                        <Link href="/catalog/replicar">
                            <Btn variant="outline" size="sm">
                                <Copy className="w-3.5 h-3.5" /> Replicar cuentas
                            </Btn>
                        </Link>
                        <Btn variant="ghost" size="sm" onClick={loadQueue} loading={loading}>
                            <RefreshCw className="w-3.5 h-3.5" /> Actualizar
                        </Btn>
                    </div>
                }
            />

            {/* Controles superiores */}
            <Card className="p-4 mb-4">
                <div className="grid grid-cols-1 md:grid-cols-12 gap-3 items-end">
                    <div className="md:col-span-3">
                        <label className="block text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)] mb-1">
                            Cuenta origen (base)
                        </label>
                        <select
                            value={sourceId}
                            onChange={e => { setSourceId(e.target.value); setOffset(0); }}
                            className="w-full h-9 px-2.5 rounded-lg bg-[var(--surface-2)] border border-[var(--border)] text-xs text-[var(--text)]"
                        >
                            {accounts.map(a => (
                                <option key={a.id} value={a.id}>{a.account_name}</option>
                            ))}
                        </select>
                    </div>

                    <div className="md:col-span-3">
                        <label className="block text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)] mb-1">
                            Cuenta destino (réplica)
                        </label>
                        <select
                            value={targetId}
                            onChange={e => { setTargetId(e.target.value); setOffset(0); }}
                            className="w-full h-9 px-2.5 rounded-lg bg-[var(--surface-2)] border border-[var(--border)] text-xs text-[var(--text)]"
                        >
                            {accounts.filter(a => a.id !== sourceId).map(a => (
                                <option key={a.id} value={a.id}>{a.account_name}</option>
                            ))}
                        </select>
                    </div>

                    <div className="md:col-span-4">
                        <label className="block text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)] mb-1">
                            Buscar MLM, título, SKU o GTIN
                        </label>
                        <div className="relative">
                            <Search className="w-3.5 h-3.5 text-[var(--text-faint)] absolute left-2.5 top-1/2 -translate-y-1/2" />
                            <input
                                type="text"
                                value={searchInput}
                                onChange={e => setSearchInput(e.target.value)}
                                placeholder="Ej. MLM1958417171, 0891 406 400, USS1..."
                                className="w-full h-9 pl-8 pr-8 rounded-lg bg-[var(--surface-2)] border border-[var(--border)] text-xs text-[var(--text)]"
                            />
                            {searchInput && (
                                <button
                                    type="button"
                                    onClick={() => setSearchInput('')}
                                    className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--text-faint)] hover:text-[var(--text)]"
                                >
                                    <X className="w-3.5 h-3.5" />
                                </button>
                            )}
                        </div>
                    </div>

                    <div className="md:col-span-2 flex items-center gap-2 h-9">
                        <label className="inline-flex items-center gap-2 text-xs text-[var(--text)] cursor-pointer select-none">
                            <input
                                type="checkbox"
                                checked={onlyWithStock}
                                onChange={e => { setOnlyWithStock(e.target.checked); setOffset(0); }}
                                className="rounded border-[var(--border)]"
                            />
                            <span>Solo con stock &gt; 0</span>
                        </label>
                    </div>
                </div>
            </Card>

            {/* KPIs clicables */}
            <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-2.5 mb-4">
                {kpiCards.map(k => {
                    const active = stage === k.key;
                    return (
                        <button
                            key={k.key}
                            type="button"
                            onClick={() => { setStage(k.key); setOffset(0); }}
                            title={k.hint}
                            className={cn(
                                'text-left p-3 rounded-xl border bg-[var(--surface-1)] transition-all cursor-pointer',
                                k.accent,
                                active ? 'ring-2 ring-[var(--accent)] bg-[var(--surface-2)]' : 'hover:bg-[var(--surface-2)]/60'
                            )}
                        >
                            <div className="text-[11px] font-medium text-[var(--text-muted)] truncate">{k.title}</div>
                            <div className="text-xl font-bold tabular-nums mt-0.5">{k.count.toLocaleString('es-MX')}</div>
                        </button>
                    );
                })}
            </div>

            {/* Tabla principal */}
            <Card className="overflow-hidden">
                <div className="flex items-center justify-between px-4 py-2.5 border-b border-[var(--border)] bg-[var(--surface-2)]/40 text-xs text-[var(--text-muted)]">
                    <div>
                        Mostrando <span className="font-semibold text-[var(--text)]">{pageStart}–{pageEnd}</span> de{' '}
                        <span className="font-semibold text-[var(--text)]">{totalCount.toLocaleString('es-MX')}</span> publicaciones base
                    </div>
                    <div className="flex items-center gap-2">
                        <Btn
                            variant="outline"
                            size="sm"
                            disabled={offset === 0 || loading}
                            onClick={() => setOffset(Math.max(0, offset - limit))}
                        >
                            <ChevronLeft className="w-3.5 h-3.5" /> Anterior
                        </Btn>
                        <Btn
                            variant="outline"
                            size="sm"
                            disabled={offset + limit >= totalCount || loading}
                            onClick={() => setOffset(offset + limit)}
                        >
                            Siguiente <ChevronRight className="w-3.5 h-3.5" />
                        </Btn>
                    </div>
                </div>

                <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse">
                        <thead>
                            <tr className="border-b border-[var(--border)] text-[11px] uppercase tracking-wider text-[var(--text-muted)] bg-[var(--surface-2)]/30">
                                <th className="py-2.5 px-3">Publicación base</th>
                                <th className="py-2.5 px-3">Stock / Ventas</th>
                                <th className="py-2.5 px-3">Precio / Equilibrio</th>
                                <th className="py-2.5 px-3">Estaciones (1 → 6)</th>
                                <th className="py-2.5 px-3">Siguiente paso</th>
                                <th className="py-2.5 px-3 text-right">Acción</th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-[var(--border)] text-xs">
                            {loading && items.length === 0 ? (
                                <tr>
                                    <td colSpan={6} className="py-12 text-center text-[var(--text-muted)]">
                                        <Loader2 className="w-5 h-5 animate-spin inline mr-2" /> Cargando cola priorizada...
                                    </td>
                                </tr>
                            ) : items.length === 0 ? (
                                <tr>
                                    <td colSpan={6} className="py-12 text-center text-[var(--text-muted)]">
                                        No hay publicaciones que coincidan con este filtro.
                                    </td>
                                </tr>
                            ) : (
                                items.map(row => {
                                    const nextMeta = NEXT_ACTION_META[row.next_action] || {
                                        label: row.next_action,
                                        cls: 'bg-[var(--surface-2)] text-[var(--text-muted)] border-[var(--border)]',
                                    };
                                    return (
                                        <tr
                                            key={row.publicacion_id}
                                            className={cn(
                                                'hover:bg-[var(--surface-2)]/50 transition-colors',
                                                activePubId === row.publicacion_id && 'bg-[var(--accent)]/8'
                                            )}
                                        >
                                            <td className="py-2.5 px-3 max-w-[340px]">
                                                <div className="flex items-start gap-2.5">
                                                    {row.url_imagen ? (
                                                        <img
                                                            src={row.url_imagen}
                                                            alt=""
                                                            className="w-11 h-11 rounded-lg object-cover border border-[var(--border)] shrink-0 bg-white"
                                                        />
                                                    ) : (
                                                        <div className="w-11 h-11 rounded-lg border border-[var(--border)] bg-[var(--surface-2)] flex items-center justify-center shrink-0">
                                                            <Package className="w-4 h-4 text-[var(--text-faint)]" />
                                                        </div>
                                                    )}
                                                    <div className="min-w-0">
                                                        <div className="flex items-center gap-1.5 flex-wrap">
                                                            <span className="font-mono text-[11px] font-semibold text-[var(--accent)]">
                                                                {row.external_item_id}
                                                            </span>
                                                            {row.permalink && (
                                                                <a
                                                                    href={row.permalink}
                                                                    target="_blank"
                                                                    rel="noreferrer"
                                                                    className="text-[var(--text-faint)] hover:text-[var(--text)]"
                                                                >
                                                                    <ExternalLink className="w-3 h-3" />
                                                                </a>
                                                            )}
                                                            {row.seller_sku && (
                                                                <span className="px-1.5 py-0.2 bg-[var(--surface-2)] rounded text-[10px] font-mono text-[var(--text-muted)]">
                                                                    SKU: {row.seller_sku}
                                                                </span>
                                                            )}
                                                            {row.status_externo === 'under_review' && (
                                                                <span className="px-1.5 py-0.2 rounded text-[10px] font-semibold bg-cyan-500/15 text-cyan-400">
                                                                    En revisión
                                                                </span>
                                                            )}
                                                        </div>
                                                        <div className="font-medium text-[var(--text)] truncate mt-0.5" title={row.titulo}>
                                                            {row.titulo}
                                                        </div>
                                                        <div className="text-[11px] text-[var(--text-muted)] truncate">
                                                            {row.articulo_nombre ? (
                                                                <>Catálogo: {row.articulo_nombre}</>
                                                            ) : (
                                                                <span className="text-rose-400">Sin artículo mapeado</span>
                                                            )}
                                                        </div>
                                                    </div>
                                                </div>
                                            </td>

                                            <td className="py-2.5 px-3 whitespace-nowrap">
                                                <div className="font-semibold text-[var(--text)]">
                                                    Bodega: <span className="tabular-nums">{row.local_stock != null ? row.local_stock : '—'}</span>
                                                </div>
                                                <div className="text-[11px] text-[var(--text-muted)] tabular-nums">
                                                    MeLi: {row.stock_publicado} · Ventas: {row.sold_quantity}
                                                </div>
                                            </td>

                                            <td className="py-2.5 px-3 whitespace-nowrap">
                                                <div className="font-semibold text-[var(--text)] tabular-nums">
                                                    {fmtMoney(row.precio_venta)}
                                                </div>
                                                <div className="text-[11px] tabular-nums">
                                                    {row.precio_equilibrio != null ? (
                                                        <span className={row.gap_dinero != null && row.gap_dinero < -1 ? 'text-rose-400 font-semibold' : 'text-[var(--text-muted)]'}>
                                                            Eq: {fmtMoney(row.precio_equilibrio)}
                                                            {row.gap_dinero != null && row.gap_dinero < -1 ? ` (${fmtMoney(row.gap_dinero)})` : ''}
                                                        </span>
                                                    ) : (
                                                        <span className="text-[var(--text-faint)]">Sin cálculo</span>
                                                    )}
                                                </div>
                                            </td>

                                            <td className="py-2.5 px-3">
                                                <div className="flex flex-wrap items-center gap-1">
                                                    <StationPill num={1} label="Mapeo" done={row.stage_mapeo} onClick={() => openDrawerForRow(row, 'mapeo')} />
                                                    <StationPill num={2} label="SAT" done={row.stage_calidad} onClick={() => openDrawerForRow(row, 'calidad')} />
                                                    <StationPill num={3} label="Precio" done={row.stage_precio} onClick={() => openDrawerForRow(row, 'precio')} />
                                                    <StationPill num={4} label="Catálogo" done={row.stage_catalogo} onClick={() => openDrawerForRow(row, 'catalogo')} />
                                                    <StationPill num={5} label="Réplica" done={row.stage_replica} onClick={() => openDrawerForRow(row, 'replica')} />
                                                    <StationPill num={6} label="Conds" done={row.stage_condiciones} onClick={() => openDrawerForRow(row, 'replica')} />
                                                </div>
                                            </td>

                                            <td className="py-2.5 px-3 whitespace-nowrap">
                                                <span className={cn('inline-flex items-center px-2 py-0.5 rounded-md border text-[11px] font-semibold', nextMeta.cls)}>
                                                    {nextMeta.label}
                                                </span>
                                            </td>

                                            <td className="py-2.5 px-3 text-right whitespace-nowrap">
                                                <Btn size="sm" variant="primary" onClick={() => openDrawerForRow(row)}>
                                                    Atender <ArrowRight className="w-3.5 h-3.5" />
                                                </Btn>
                                            </td>
                                        </tr>
                                    );
                                })
                            )}
                        </tbody>
                    </table>
                </div>
            </Card>

            {/* Drawer lateral de atención guiada (Estación Única) */}
            {activeRow && (
                <div className="fixed inset-0 z-50 flex justify-end bg-black/60 backdrop-blur-[1px]">
                    <div className="w-full max-w-3xl h-full bg-[var(--surface-1)] border-l border-[var(--border)] shadow-2xl flex flex-col">
                        {/* Header del Drawer */}
                        <div className="px-5 py-3.5 border-b border-[var(--border)] flex items-start justify-between gap-3 bg-[var(--surface-2)]/50">
                            <div className="flex items-start gap-3 min-w-0">
                                {activeRow.url_imagen && (
                                    <img
                                        src={activeRow.url_imagen}
                                        alt=""
                                        className="w-12 h-12 rounded-lg object-cover border border-[var(--border)] bg-white shrink-0"
                                    />
                                )}
                                <div className="min-w-0">
                                    <div className="flex items-center gap-2 flex-wrap">
                                        <span className="font-mono text-xs font-bold text-[var(--accent)]">
                                            {activeRow.external_item_id}
                                        </span>
                                        {activeRow.seller_sku && (
                                            <span className="px-1.5 py-0.5 rounded bg-[var(--surface-2)] text-[11px] font-mono text-[var(--text-muted)]">
                                                SKU {activeRow.seller_sku}
                                            </span>
                                        )}
                                        <span className="text-[11px] text-[var(--text-muted)]">
                                            {activeRow.completed_stages}/6 estaciones listas
                                        </span>
                                    </div>
                                    <h2 className="text-sm font-bold text-[var(--text)] truncate mt-0.5" title={activeRow.titulo}>
                                        {activeRow.titulo}
                                    </h2>
                                </div>
                            </div>

                            <div className="flex items-center gap-1.5 shrink-0">
                                <Btn
                                    size="sm"
                                    variant="outline"
                                    disabled={activeIndex <= 0}
                                    onClick={() => goToRelativeRow(-1)}
                                    title="Publicación anterior en la lista"
                                >
                                    <ChevronLeft className="w-3.5 h-3.5" />
                                </Btn>
                                <Btn
                                    size="sm"
                                    variant="ghost"
                                    disabled={activeIndex < 0 || activeIndex >= items.length - 1}
                                    onClick={() => goToRelativeRow(1)}
                                    title="Avanzar a la siguiente publicación"
                                >
                                    Siguiente <ChevronRight className="w-3.5 h-3.5" />
                                </Btn>
                                <button
                                    type="button"
                                    onClick={() => setActivePubId(null)}
                                    className="p-1.5 rounded-lg text-[var(--text-muted)] hover:text-[var(--text)] hover:bg-[var(--surface-2)]"
                                >
                                    <X className="w-4 h-4" />
                                </button>
                            </div>
                        </div>

                        {/* Tabs de Estaciones */}
                        <div className="px-5 pt-2.5 border-b border-[var(--border)] flex flex-wrap gap-1.5 bg-[var(--surface-1)]">
                            {[
                                { id: 'mapeo' as DrawerTab, label: '1. Mapeo', done: activeRow.stage_mapeo },
                                { id: 'calidad' as DrawerTab, label: '2. Calidad / SAT', done: activeRow.stage_calidad },
                                { id: 'precio' as DrawerTab, label: '3. Precio', done: activeRow.stage_precio },
                                { id: 'catalogo' as DrawerTab, label: '4. Catálogo MeLi', done: activeRow.stage_catalogo },
                                {
                                    id: 'replica' as DrawerTab,
                                    label: activeRow.replicated_in_target ? '5-6. Réplica + Conds' : '5-6. Replicar',
                                    done: activeRow.stage_replica && activeRow.stage_condiciones,
                                },
                            ].map(t => (
                                <button
                                    key={t.id}
                                    type="button"
                                    onClick={() => setActiveTab(t.id)}
                                    className={cn(
                                        'px-3 py-2 text-xs font-semibold rounded-t-lg border-b-2 transition-colors flex items-center gap-1.5 cursor-pointer',
                                        activeTab === t.id
                                            ? 'border-[var(--accent)] text-[var(--text)] bg-[var(--surface-2)]/60'
                                            : 'border-transparent text-[var(--text-muted)] hover:text-[var(--text)]'
                                    )}
                                >
                                    <span>{t.label}</span>
                                    {t.done ? (
                                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                                    ) : (
                                        <AlertCircle className="w-3.5 h-3.5 text-amber-400" />
                                    )}
                                </button>
                            ))}
                        </div>

                        {/* Contenido del Drawer */}
                        <div className="flex-1 overflow-y-auto p-5 space-y-4">
                            {activeTab === 'mapeo' && (
                                <Card className="p-4 space-y-3">
                                    <div className="flex items-center justify-between">
                                        <div>
                                            <h3 className="text-sm font-bold text-[var(--text)]">Estación 1 · Mapeo a Catálogo Interno</h3>
                                            <p className="text-xs text-[var(--text-muted)]">
                                                Sin mapeo no hay control de stock ni cálculo de costo/equilibrio ni herencia SAT segura.
                                            </p>
                                        </div>
                                        <Btn variant="primary" size="sm" onClick={() => setMappingModalOpen(true)}>
                                            <Link2 className="w-3.5 h-3.5" /> {activeRow.esta_mapeado ? 'Cambiar mapeo' : 'Mapear ahora'}
                                        </Btn>
                                    </div>

                                    {activeRow.esta_mapeado ? (
                                        <div className="grid grid-cols-2 gap-3 p-3 rounded-lg bg-emerald-500/8 border border-emerald-500/25 text-xs">
                                            <div>
                                                <span className="text-[var(--text-muted)]">Artículo vinculado:</span>
                                                <div className="font-semibold text-[var(--text)] mt-0.5">{activeRow.articulo_nombre || activeRow.articulo_id}</div>
                                            </div>
                                            <div>
                                                <span className="text-[var(--text-muted)]">Cantidad / Stock bodega:</span>
                                                <div className="font-semibold text-[var(--text)] mt-0.5">
                                                    Pack x{activeRow.cantidad_requerida ?? 1} · Stock físico: {activeRow.local_stock ?? '—'}
                                                </div>
                                            </div>
                                        </div>
                                    ) : (
                                        <div className="p-3 rounded-lg bg-rose-500/10 border border-rose-500/25 text-xs text-rose-300">
                                            Esta publicación no está mapeada a un artículo de tu inventario. Haz clic en <strong>Mapear ahora</strong>.
                                        </div>
                                    )}
                                </Card>
                            )}

                            {activeTab === 'calidad' && (
                                <div className="space-y-4">
                                    <Card className="p-4 space-y-3">
                                        <div className="flex items-center justify-between flex-wrap gap-2">
                                            <div>
                                                <h3 className="text-sm font-bold text-[var(--text)]">Estación 2 · Salud MeLi, Fotos y Mejoras</h3>
                                                <p className="text-xs text-[var(--text-muted)]">
                                                    Estado: <strong>{activeRow.status_externo}</strong> · Fotos actuales:{' '}
                                                    <strong>{vitrinaData?.item?.pictures?.length ?? activeRow.pictures_count}</strong>
                                                    {activeRow.health != null ? ` · Salud MeLi: ${Math.round(activeRow.health * 100)}%` : ''}
                                                </p>
                                            </div>
                                            <div className="flex items-center gap-2">
                                                <Btn size="sm" variant="ghost" onClick={runImproveDryRun} loading={improvingPreview}>
                                                    <Sparkles className="w-3.5 h-3.5" /> Revisar fotos sugeridas
                                                </Btn>
                                                <Link href={`/catalog/external/${activeRow.publicacion_id}`} target="_blank">
                                                    <Btn size="sm" variant="outline">
                                                        <ExternalLink className="w-3.5 h-3.5" /> Abrir ficha completa
                                                    </Btn>
                                                </Link>
                                            </div>
                                        </div>

                                        {improveResult && (
                                            <div className="p-3 rounded-lg bg-[var(--surface-2)] border border-[var(--border)] space-y-2 text-xs">
                                                <div className="flex items-center justify-between">
                                                    <span className="font-semibold text-[var(--text)]">
                                                        Fotos actuales: {improveResult.imagenes_actuales?.length || 0} · Sugeridas nuevas:{' '}
                                                        {improveResult.imagenes_sugeridas?.length || 0}
                                                    </span>
                                                    {(improveResult.imagenes_sugeridas?.length || 0) > 0 && (
                                                        <Btn size="sm" variant="primary" onClick={applySuggestedPictures} loading={applyingPictures}>
                                                            Agregar fotos sugeridas a MeLi
                                                        </Btn>
                                                    )}
                                                </div>
                                                {(improveResult.imagenes_sugeridas?.length || 0) > 0 && (
                                                    <div className="flex flex-wrap gap-2 pt-1">
                                                        {improveResult.imagenes_sugeridas.slice(0, 6).map((img: any, idx: number) => (
                                                            <div key={idx} className="w-16 space-y-1 text-center">
                                                                <img src={img.url} alt="" className="w-16 h-16 rounded object-cover border border-[var(--border)] bg-white" />
                                                                <div className="text-[10px] text-[var(--text-muted)] truncate">{img.fuente}</div>
                                                            </div>
                                                        ))}
                                                    </div>
                                                )}
                                            </div>
                                        )}
                                    </Card>

                                    <FiscalVitrinaCard
                                        pubId={activeRow.publicacion_id}
                                        fiscal={vitrinaData?.fiscal || null}
                                        loading={drawerLoading}
                                        loadError={vitrinaError}
                                        articulo={
                                            activeRow.articulo_id
                                                ? {
                                                      articulo_id: activeRow.articulo_id,
                                                      nombre: activeRow.articulo_nombre,
                                                      codigo_sat: activeRow.articulo_codigo_sat,
                                                  }
                                                : null
                                        }
                                        onSaved={refreshDrawerAndList}
                                    />
                                </div>
                            )}

                            {activeTab === 'precio' && (
                                <div>
                                    {!activeRow.esta_mapeado ? (
                                        <Card className="p-4 text-xs text-amber-300">
                                            Mapea esta publicación en la <strong>Estación 1</strong> antes de auditar costo y punto de equilibrio.
                                        </Card>
                                    ) : (
                                        <PricingAuditCard
                                            publicacionId={activeRow.publicacion_id}
                                            salePriceCalculated={detailData?.pub?.sale_price_calculated ?? activeRow.precio_equilibrio}
                                            currentPrice={detailData?.pub?.precio_venta ?? activeRow.precio_venta}
                                            draftPrice={detailData?.pricingDraft?.draft_price ?? activeRow.draft_price}
                                            draftStatus={detailData?.pricingDraft?.pricing_review_status ?? null}
                                            draftDetails={detailData?.pricingDraft?.details ?? null}
                                            pricingStatus={detailData?.pub?.pricing_status ?? activeRow.pricing_categoria}
                                            lastCalcAt={detailData?.pub?.last_calc_at ?? detailData?.pub?.ultima_auditoria_precio_el ?? activeRow.ultima_auditoria_precio_el}
                                            logisticType={detailData?.pub?.logistic_type ?? activeRow.logistic_type}
                                            onOverrideUpdated={refreshDrawerAndList}
                                        />
                                    )}
                                </div>
                            )}

                            {activeTab === 'catalogo' && (
                                <Card className="p-4 space-y-3">
                                    <div className="flex items-center justify-between flex-wrap gap-2">
                                        <div>
                                            <h3 className="text-sm font-bold text-[var(--text)]">Estación 4 · Congruencia de Catálogo MeLi</h3>
                                            <p className="text-xs text-[var(--text-muted)]">
                                                Verifica galería y tabla de atributos contra el catálogo de MeLi para evitar asociar packs incompatibles (ej. 1 kg vs 20 kg).
                                            </p>
                                        </div>
                                        <Btn variant="primary" size="sm" onClick={() => setCatalogModalOpen(true)}>
                                            <SlidersHorizontal className="w-3.5 h-3.5" /> Abrir Comparador Rico
                                        </Btn>
                                    </div>

                                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 p-3 rounded-lg bg-[var(--surface-2)] border border-[var(--border)] text-xs">
                                        <div>
                                            <div className="text-[var(--text-muted)]">Catálogo origen MeLi</div>
                                            <div className="font-mono font-semibold text-[var(--text)] mt-0.5">
                                                {activeRow.source_catalog_product_id || 'Ninguno'}
                                            </div>
                                        </div>
                                        <div>
                                            <div className="text-[var(--text-muted)]">Decisión operario</div>
                                            <div className="font-semibold text-[var(--text)] mt-0.5">
                                                {activeRow.catalog_decision === 'approve'
                                                    ? 'Aprobado'
                                                    : activeRow.catalog_decision === 'discard'
                                                      ? 'Descartado (solo tradicional)'
                                                      : 'Pendiente de revisión'}
                                            </div>
                                        </div>
                                        <div>
                                            <div className="text-[var(--text-muted)]">Catálogo aprobado</div>
                                            <div className="font-mono font-semibold text-[var(--text)] mt-0.5">
                                                {activeRow.approved_catalog_product_id || '—'}
                                            </div>
                                        </div>
                                    </div>
                                </Card>
                            )}

                            {activeTab === 'replica' && (
                                <div className="space-y-4">
                                    {activeRow.replicated_in_target && activeRow.target_publicacion_id ? (
                                        <>
                                            <Card className="p-4 bg-emerald-500/8 border-emerald-500/30 flex items-center justify-between flex-wrap gap-2 text-xs">
                                                <div>
                                                    <div className="font-bold text-emerald-400">
                                                        Publicación ya replicada en destino ({activeRow.target_item_id || 'pendiente ID'})
                                                    </div>
                                                    <div className="text-[var(--text-muted)] mt-0.5">
                                                        Condiciones en origen: {activeRow.source_conditions_count} · Condiciones en destino:{' '}
                                                        {activeRow.target_conditions_count}
                                                    </div>
                                                </div>
                                                <Link href={`/catalog/external/${activeRow.target_publicacion_id}`} target="_blank">
                                                    <Btn size="sm" variant="outline">
                                                        <ExternalLink className="w-3.5 h-3.5" /> Abrir en destino
                                                    </Btn>
                                                </Link>
                                            </Card>

                                            <LinkedConditionsCard publicacionId={activeRow.target_publicacion_id} />
                                        </>
                                    ) : (
                                        <Card className="p-4 space-y-4">
                                            <div className="flex items-center justify-between flex-wrap gap-2">
                                                <div>
                                                    <h3 className="text-sm font-bold text-[var(--text)]">
                                                        Estaciones 5 y 6 · Replicar base + Condiciones enlazadas (UP)
                                                    </h3>
                                                    <p className="text-xs text-[var(--text-muted)]">
                                                        Selecciona las condiciones secundarias que se crearán automáticamente después de copiar la base.
                                                    </p>
                                                </div>
                                                <div className="flex items-center gap-2">
                                                    <Btn size="sm" variant="outline" onClick={savePreReplicationConditions} loading={savingConds}>
                                                        Guardar selección
                                                    </Btn>
                                                    <Btn
                                                        size="sm"
                                                        variant="primary"
                                                        disabled={!activeRow.esta_mapeado}
                                                        onClick={launchSingleReplication}
                                                        loading={launchingReplication}
                                                    >
                                                        <Send className="w-3.5 h-3.5" /> Replicar ahora
                                                    </Btn>
                                                </div>
                                            </div>

                                            {!activeRow.esta_mapeado && (
                                                <div className="p-2.5 rounded-lg bg-rose-500/10 border border-rose-500/30 text-xs text-rose-300">
                                                    Debes mapear el artículo (Estación 1) antes de replicar para conservar control de stock multi-cuenta.
                                                </div>
                                            )}

                                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                                                {CONDITION_COMBOS.map(combo => {
                                                    const state = condDraft[combo.key] || { selected: false, price: '' };
                                                    const isBase =
                                                        combo.listing_type_id === (activeRow.listing_type_id || 'gold_special') &&
                                                        combo.free_shipping === Boolean(activeRow.free_shipping);
                                                    return (
                                                        <div
                                                            key={combo.key}
                                                            className={cn(
                                                                'p-3 rounded-lg border text-xs space-y-2',
                                                                state.selected
                                                                    ? 'bg-[var(--accent)]/10 border-[var(--accent)]/40'
                                                                    : 'bg-[var(--surface-2)]/50 border-[var(--border)]'
                                                            )}
                                                        >
                                                            <label className="flex items-center gap-2 cursor-pointer font-semibold text-[var(--text)]">
                                                                <input
                                                                    type="checkbox"
                                                                    disabled={isBase}
                                                                    checked={isBase ? true : state.selected}
                                                                    onChange={e =>
                                                                        setCondDraft(prev => ({
                                                                            ...prev,
                                                                            [combo.key]: { ...state, selected: e.target.checked },
                                                                        }))
                                                                    }
                                                                />
                                                                <span>{combo.label}</span>
                                                                {isBase && (
                                                                    <span className="ml-auto px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-400 text-[10px]">
                                                                        Base
                                                                    </span>
                                                                )}
                                                            </label>
                                                            {!isBase && state.selected && (
                                                                <div className="flex items-center gap-2">
                                                                    <span className="text-[var(--text-muted)]">Precio MXN:</span>
                                                                    <input
                                                                        type="number"
                                                                        step="0.01"
                                                                        value={state.price}
                                                                        onChange={e =>
                                                                            setCondDraft(prev => ({
                                                                                ...prev,
                                                                                [combo.key]: { ...state, price: e.target.value },
                                                                            }))
                                                                        }
                                                                        className="w-28 px-2 py-1 rounded bg-[var(--surface-1)] border border-[var(--border)] text-xs font-mono"
                                                                    />
                                                                </div>
                                                            )}
                                                        </div>
                                                    );
                                                })}
                                            </div>

                                            {lastBatchId && (
                                                <div className="p-3 rounded-lg bg-indigo-500/10 border border-indigo-500/30 text-xs flex items-center justify-between">
                                                    <span>
                                                        Lote encolado: <span className="font-mono font-semibold">{lastBatchId}</span>
                                                    </span>
                                                    <Link href="/catalog/replicar" className="text-[var(--accent)] underline font-semibold">
                                                        Monitorear en Replicar →
                                                    </Link>
                                                </div>
                                            )}
                                        </Card>
                                    )}
                                </div>
                            )}
                        </div>
                    </div>
                </div>
            )}

            {/* Modal Mapeo */}
            {mappingModalOpen && activeRow && (
                <MappingModal
                    listing={{
                        id: activeRow.publicacion_id,
                        external_item_id: activeRow.external_item_id,
                        titulo: activeRow.titulo,
                        seller_custom_field: detailData?.pub?.seller_custom_field ?? activeRow.seller_sku,
                        seller_sku: activeRow.seller_sku,
                        ean: detailData?.pub?.ean ?? activeRow.gtin,
                        gtin: activeRow.gtin,
                        marketplace_id: detailData?.pub?.marketplace_id ?? sourceId,
                        url_imagen: activeRow.url_imagen,
                        precio_venta: activeRow.precio_venta,
                    }}
                    onClose={() => setMappingModalOpen(false)}
                    onSuccess={() => {
                        setMappingModalOpen(false);
                        refreshDrawerAndList();
                    }}
                />
            )}

            {/* Modal Comparador Catálogo */}
            {catalogModalOpen && activeRow && sourceId && targetId && (
                <CatalogReviewModal
                    open={catalogModalOpen}
                    onClose={() => setCatalogModalOpen(false)}
                    sourceMarketplaceId={sourceId}
                    targetMarketplaceId={targetId}
                    publicacionIds={[activeRow.publicacion_id]}
                    onUpdated={refreshDrawerAndList}
                />
            )}
        </Page>
    );
}
