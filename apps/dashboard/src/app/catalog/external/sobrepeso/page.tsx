"use client";

import React, { useState, useEffect, useCallback, useMemo } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import {
    ArrowLeft, Scale, Package, AlertTriangle, AlertCircle, CheckCircle2,
    RefreshCw, Download, ExternalLink, Search, Truck, Info
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { PageHeader } from '@/components/ui/PageHeader';
import { Btn } from '@/components/ui/Btn';
import { Card } from '@/components/ui/Card';
import { Page } from '@/components/ui/Page';

type Severity = 'critico' | 'alerta' | 'ok' | 'sin_ref';
type QuickFilter = 'all' | 'critico' | 'alerta' | 'free_shipping_afectado' | 'ok' | 'sin_ref';

interface AccountOption {
    id: string;
    account_name: string;
    marketplace: string;
}

interface SobrepesoKpis {
    total: number;
    critico: number;
    alerta: number;
    ok: number;
    sin_ref: number;
    envio_gratis_afectado: number;
    sin_catalogo_afectado: number;
}

interface SobrepesoItem {
    id: string;
    external_item_id: string;
    titulo: string;
    url_imagen: string | null;
    permalink: string | null;
    status_externo: string;
    precio_venta: number | null;
    stock_publicado: number | null;
    sold_quantity: number;
    sku: string | null;
    brand: string | null;
    category_id: string | null;
    listing_type_id: string | null;
    logistic_type: string | null;
    free_shipping: boolean;
    catalog_listing: boolean;
    catalog_product_id: string | null;
    source_item_id: string | null;
    meli_weight_g: number | null;
    meli_dims: { h: number | null; w: number | null; l: number | null };
    meli_dims_label: string | null;
    meli_volumetric_g: number | null;
    meli_billable_g: number | null;
    meli_package_type: string | null;
    has_physical_measurement: boolean;
    meli_measured_weight_g: number | null;
    ref_weight_g: number | null;
    ref_dims_label: string | null;
    ref_source: 'origen_medido' | 'origen_vitrina' | 'catalogo_pack' | 'catalogo' | 'sin_ref';
    diff_g: number | null;
    ratio: number | null;
    severity: Severity;
    affects_shipping_cost: boolean;
    recommended_action: string;
}

const REF_SOURCE_LABEL: Record<SobrepesoItem['ref_source'], string> = {
    origen_medido: 'Origen medido MeLi',
    origen_vitrina: 'Origen vitrina',
    catalogo_pack: 'Catálogo (pack)',
    catalogo: 'Catálogo maestro',
    sin_ref: 'Sin referencia',
};

const SEVERITY_BADGE: Record<Severity, { label: string; cls: string }> = {
    critico: { label: 'Crítico', cls: 'bg-[var(--err)]/10 text-[var(--err)] border-[var(--err)]/30' },
    alerta: { label: 'Alerta', cls: 'bg-amber-500/10 text-amber-500 border-amber-500/30' },
    ok: { label: 'Alineado', cls: 'bg-[var(--ok)]/10 text-[var(--ok)] border-[var(--ok)]/30' },
    sin_ref: { label: 'Sin ref.', cls: 'bg-[var(--surface-2)] text-[var(--text-muted)] border-[var(--border)]' },
};

function fmtGrams(g: number | null): string {
    if (g == null) return '—';
    return `${g.toLocaleString('es-MX')} g`;
}

function csvCell(val: unknown): string {
    const s = val == null ? '' : String(val);
    return `"${s.replace(/"/g, '""')}"`;
}

export default function SobrepesoMeliPage() {
    const [marketplaceId, setMarketplaceId] = useState<string>('');
    const [statusFilter, setStatusFilter] = useState<'active' | 'all'>('active');
    const [accounts, setAccounts] = useState<AccountOption[]>([]);
    const [kpis, setKpis] = useState<SobrepesoKpis>({
        total: 0,
        critico: 0,
        alerta: 0,
        ok: 0,
        sin_ref: 0,
        envio_gratis_afectado: 0,
        sin_catalogo_afectado: 0,
    });
    const [items, setItems] = useState<SobrepesoItem[]>([]);
    const [loading, setLoading] = useState<boolean>(true);
    const [error, setError] = useState<string>('');
    const [auditedAt, setAuditedAt] = useState<string | null>(null);
    const [truncated, setTruncated] = useState<boolean>(false);

    const [quickFilter, setQuickFilter] = useState<QuickFilter>('all');
    const [onlyNonCatalog, setOnlyNonCatalog] = useState<boolean>(false);
    const [search, setSearch] = useState<string>('');

    const runAudit = useCallback(async (mktOverride?: string, stOverride?: 'active' | 'all') => {
        setLoading(true);
        setError('');
        try {
            const params = new URLSearchParams();
            const mkt = mktOverride !== undefined ? mktOverride : marketplaceId;
            const st = stOverride !== undefined ? stOverride : statusFilter;
            if (mkt) params.set('marketplace_id', mkt);
            params.set('status', st);
            params.set('limit', '300');

            const res = await fetch(`/api/catalog/external/sobrepeso?${params.toString()}`, { cache: 'no-store' });
            const json = await res.json();
            if (!res.ok || !json.ok) {
                throw new Error(json.error || 'Error al auditar medidas en Mercado Libre');
            }
            setAccounts(json.accounts || []);
            if (!mkt && json.marketplace_id) {
                setMarketplaceId(json.marketplace_id);
            }
            setKpis(json.kpis);
            setItems(json.items || []);
            setAuditedAt(json.audited_at || null);
            setTruncated(Boolean(json.truncated));
        } catch (e: any) {
            const msg = e?.message || 'No se pudo completar la auditoría';
            setError(msg);
            toast.error(msg);
        } finally {
            setLoading(false);
        }
    }, [marketplaceId, statusFilter]);

    useEffect(() => {
        runAudit();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const filteredItems = useMemo(() => {
        const q = search.trim().toLowerCase();
        return items.filter((it) => {
            if (quickFilter === 'critico' && it.severity !== 'critico') return false;
            if (quickFilter === 'alerta' && it.severity !== 'alerta') return false;
            if (quickFilter === 'free_shipping_afectado' && !it.affects_shipping_cost) return false;
            if (quickFilter === 'ok' && it.severity !== 'ok') return false;
            if (quickFilter === 'sin_ref' && it.severity !== 'sin_ref') return false;
            if (onlyNonCatalog && it.catalog_listing) return false;
            if (q) {
                const hay = [it.external_item_id, it.sku || '', it.titulo, it.brand || '', it.source_item_id || '']
                    .join(' ')
                    .toLowerCase();
                if (!hay.includes(q)) return false;
            }
            return true;
        });
    }, [items, quickFilter, onlyNonCatalog, search]);

    const exportCsv = () => {
        if (filteredItems.length === 0) {
            toast.error('No hay filas filtradas para exportar');
            return;
        }
        const headers = [
            'MLM',
            'SKU',
            'Titulo',
            'Estado',
            'Envio Gratis',
            'Catalogo',
            'Catalog Product ID',
            'Logistica',
            'Peso MeLi (g)',
            'Medidas MeLi',
            'Peso Volumetrico (g)',
            'Peso Real Ref (g)',
            'Medidas Ref',
            'Fuente Ref',
            'Diferencia (g)',
            'Factor (x)',
            'Severidad',
            'Afecta Envio',
            'Accion Recomendada',
        ];
        const rows = filteredItems.map((it) => [
            it.external_item_id,
            it.sku || '',
            it.titulo,
            it.status_externo,
            it.free_shipping ? 'Sí' : 'No',
            it.catalog_listing ? 'Sí' : 'No',
            it.catalog_product_id || '',
            it.logistic_type || '',
            it.meli_weight_g ?? '',
            it.meli_dims_label || '',
            it.meli_volumetric_g ?? '',
            it.ref_weight_g ?? '',
            it.ref_dims_label || '',
            REF_SOURCE_LABEL[it.ref_source],
            it.diff_g ?? '',
            it.ratio ?? '',
            SEVERITY_BADGE[it.severity].label,
            it.affects_shipping_cost ? 'Sí' : 'No',
            it.recommended_action,
        ]);
        const csvContent = '\uFEFF' + [headers, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n');
        const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `sobrepeso_meli_${new Date().toISOString().slice(0, 10)}.csv`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
    };

    const toggleQuickFilter = (target: QuickFilter) => {
        setQuickFilter((prev) => (prev === target ? 'all' : target));
    };

    return (
        <Page className="space-y-5">
            <div className="flex items-center gap-2 text-xs text-[var(--text-muted)]">
                <Link href="/catalog/external" className="inline-flex items-center gap-1 hover:text-[var(--text)] transition-colors">
                    <ArrowLeft className="w-3.5 h-3.5" /> Volver a Vitrinas
                </Link>
            </div>

            <PageHeader
                title={
                    <span className="inline-flex items-center gap-2">
                        <Scale className="w-6 h-6 text-[var(--accent)]" />
                        Detector de Sobrepeso MeLi
                    </span>
                }
                description="Compara en vivo las medidas y peso asignados por Mercado Libre contra tu origen medido o catálogo maestro."
                actions={
                    <div className="flex flex-wrap items-center gap-2">
                        <select
                            value={marketplaceId}
                            onChange={(e) => {
                                const next = e.target.value;
                                setMarketplaceId(next);
                                runAudit(next, statusFilter);
                            }}
                            className="h-9 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 text-sm text-[var(--text)]"
                            aria-label="Cuenta de Mercado Libre"
                        >
                            {accounts.map((acc) => (
                                <option key={acc.id} value={acc.id}>
                                    {acc.account_name}
                                </option>
                            ))}
                        </select>

                        <select
                            value={statusFilter}
                            onChange={(e) => {
                                const next = e.target.value === 'all' ? 'all' : 'active';
                                setStatusFilter(next);
                                runAudit(marketplaceId, next);
                            }}
                            className="h-9 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 text-sm text-[var(--text)]"
                            aria-label="Estado de publicaciones"
                        >
                            <option value="active">Solo activas</option>
                            <option value="all">Activas + Pausadas</option>
                        </select>

                        <Btn
                            variant="primary"
                            onClick={() => runAudit()}
                            disabled={loading}
                            loading={loading}
                            icon={<RefreshCw className="w-4 h-4" />}
                        >
                            {loading ? 'Auditando...' : 'Auditar en vivo'}
                        </Btn>

                        <Btn
                            variant="ghost"
                            onClick={exportCsv}
                            disabled={filteredItems.length === 0}
                            icon={<Download className="w-4 h-4" />}
                        >
                            Exportar CSV
                        </Btn>
                    </div>
                }
            />

            {/* Nota informativa verificada */}
            <div className="rounded-[var(--radius)] border border-[var(--info)]/30 bg-[var(--info)]/5 px-4 py-3 text-xs text-[var(--text-muted)] flex items-start gap-2.5">
                <Info className="w-4 h-4 text-[var(--info)] shrink-0 mt-0.5" />
                <div className="space-y-1">
                    <p className="text-[var(--text)] font-medium">
                        ¿Por qué MeLi muestra más peso del real en publicaciones nuevas sin catálogo?
                    </p>
                    <p>
                        Al activarse una publicación nueva sin medición física previa, Mercado Libre sobrescribe automáticamente las medidas con el promedio estimado de la categoría ~15–20 min después y la API no permite bajar ese piso. Para corregirlo de forma permanente: vincular a <strong>Catálogo</strong> válido, enviar a <strong>Full / Colecta</strong> (medición física en báscula) o abrir reclamo en <strong>Seller Center</strong> en las publicaciones con envío gratis afectado.
                    </p>
                </div>
            </div>

            {/* KPIs */}
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
                <button
                    type="button"
                    onClick={() => toggleQuickFilter('critico')}
                    className={cn(
                        'text-left rounded-[var(--radius)] border p-3.5 transition-all bg-[var(--surface)]',
                        quickFilter === 'critico' ? 'border-[var(--err)] ring-1 ring-[var(--err)]' : 'border-[var(--border)] hover:border-[var(--err)]/50',
                    )}
                >
                    <div className="flex items-center justify-between text-xs text-[var(--text-muted)]">
                        <span>Críticos</span>
                        <AlertCircle className="w-4 h-4 text-[var(--err)]" />
                    </div>
                    <div className="text-2xl font-bold text-[var(--err)] mt-1 tabular-nums">{kpis.critico}</div>
                    <p className="text-[11px] text-[var(--text-faint)] mt-0.5">≥1.8× o +500 g sin medición</p>
                </button>

                <button
                    type="button"
                    onClick={() => toggleQuickFilter('alerta')}
                    className={cn(
                        'text-left rounded-[var(--radius)] border p-3.5 transition-all bg-[var(--surface)]',
                        quickFilter === 'alerta' ? 'border-amber-500 ring-1 ring-amber-500' : 'border-[var(--border)] hover:border-amber-500/50',
                    )}
                >
                    <div className="flex items-center justify-between text-xs text-[var(--text-muted)]">
                        <span>Alertas</span>
                        <AlertTriangle className="w-4 h-4 text-amber-500" />
                    </div>
                    <div className="text-2xl font-bold text-amber-500 mt-1 tabular-nums">{kpis.alerta}</div>
                    <p className="text-[11px] text-[var(--text-faint)] mt-0.5">≥1.25× o +200 g</p>
                </button>

                <button
                    type="button"
                    onClick={() => toggleQuickFilter('free_shipping_afectado')}
                    className={cn(
                        'text-left rounded-[var(--radius)] border p-3.5 transition-all bg-[var(--surface)]',
                        quickFilter === 'free_shipping_afectado' ? 'border-[var(--accent)] ring-1 ring-[var(--accent)]' : 'border-[var(--border)] hover:border-[var(--accent)]/50',
                    )}
                >
                    <div className="flex items-center justify-between text-xs text-[var(--text-muted)]">
                        <span>Envío gratis afectado</span>
                        <Truck className="w-4 h-4 text-[var(--accent)]" />
                    </div>
                    <div className="text-2xl font-bold text-[var(--text)] mt-1 tabular-nums">{kpis.envio_gratis_afectado}</div>
                    <p className="text-[11px] text-[var(--text-faint)] mt-0.5">Impacta costo de guía</p>
                </button>

                <button
                    type="button"
                    onClick={() => toggleQuickFilter('ok')}
                    className={cn(
                        'text-left rounded-[var(--radius)] border p-3.5 transition-all bg-[var(--surface)]',
                        quickFilter === 'ok' ? 'border-[var(--ok)] ring-1 ring-[var(--ok)]' : 'border-[var(--border)] hover:border-[var(--ok)]/50',
                    )}
                >
                    <div className="flex items-center justify-between text-xs text-[var(--text-muted)]">
                        <span>Alineados</span>
                        <CheckCircle2 className="w-4 h-4 text-[var(--ok)]" />
                    </div>
                    <div className="text-2xl font-bold text-[var(--ok)] mt-1 tabular-nums">{kpis.ok}</div>
                    <p className="text-[11px] text-[var(--text-faint)] mt-0.5">Dentro de tolerancia</p>
                </button>

                <button
                    type="button"
                    onClick={() => toggleQuickFilter('sin_ref')}
                    className={cn(
                        'text-left rounded-[var(--radius)] border p-3.5 transition-all bg-[var(--surface)]',
                        quickFilter === 'sin_ref' ? 'border-[var(--text-muted)] ring-1 ring-[var(--text-muted)]' : 'border-[var(--border)] hover:border-[var(--text-faint)]',
                    )}
                >
                    <div className="flex items-center justify-between text-xs text-[var(--text-muted)]">
                        <span>Sin referencia</span>
                        <Package className="w-4 h-4 text-[var(--text-faint)]" />
                    </div>
                    <div className="text-2xl font-bold text-[var(--text-muted)] mt-1 tabular-nums">{kpis.sin_ref}</div>
                    <p className="text-[11px] text-[var(--text-faint)] mt-0.5">Sin peso en origen/catálogo</p>
                </button>
            </div>

            {/* Barra de búsqueda y filtros */}
            <Card className="p-3.5 flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3">
                <div className="relative flex-1">
                    <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-[var(--text-faint)]" />
                    <input
                        type="text"
                        value={search}
                        onChange={(e) => setSearch(e.target.value)}
                        placeholder="Buscar por SKU, MLM, marca o título..."
                        className="w-full h-9 pl-9 pr-3 rounded-lg border border-[var(--border)] bg-[var(--surface-2)] text-sm text-[var(--text)] placeholder:text-[var(--text-faint)] focus:outline-none focus:border-[var(--accent)]"
                    />
                </div>

                <div className="flex flex-wrap items-center gap-3 text-xs">
                    <label className="inline-flex items-center gap-2 cursor-pointer select-none text-[var(--text)]">
                        <input
                            type="checkbox"
                            checked={onlyNonCatalog}
                            onChange={(e) => setOnlyNonCatalog(e.target.checked)}
                            className="rounded border-[var(--border)]"
                        />
                        <span>Solo sin catálogo ({kpis.sin_catalogo_afectado} afectados)</span>
                    </label>

                    {quickFilter !== 'all' && (
                        <button
                            type="button"
                            onClick={() => setQuickFilter('all')}
                            className="px-2.5 py-1 rounded-md border border-[var(--border)] text-[var(--text-muted)] hover:text-[var(--text)]"
                        >
                            Ver todos ({kpis.total})
                        </button>
                    )}

                    <span className="text-[var(--text-faint)] tabular-nums">
                        Mostrando {filteredItems.length} de {kpis.total}
                        {truncated ? ' (top 300 priorizadas por envío gratis/ventas)' : ''}
                        {auditedAt ? ` · ${new Date(auditedAt).toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit' })}` : ''}
                    </span>
                </div>
            </Card>

            {error && (
                <div className="rounded-[var(--radius)] border border-[var(--err)]/40 bg-[var(--err)]/10 px-4 py-3 text-sm text-[var(--err)]">
                    {error}
                </div>
            )}

            {/* Tabla */}
            <Card className="overflow-hidden">
                <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse">
                        <thead>
                            <tr className="border-b border-[var(--border)] bg-[var(--surface-2)] text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                                <th className="py-2.5 px-3">Publicación / SKU</th>
                                <th className="py-2.5 px-3">Envío / Tipo</th>
                                <th className="py-2.5 px-3 text-right">Peso MeLi</th>
                                <th className="py-2.5 px-3 text-right">Peso Ref.</th>
                                <th className="py-2.5 px-3 text-right">Diferencia</th>
                                <th className="py-2.5 px-3">Estado</th>
                                <th className="py-2.5 px-3">Acción recomendada</th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-[var(--border)] text-sm">
                            {loading && items.length === 0 ? (
                                <tr>
                                    <td colSpan={7} className="py-12 text-center text-[var(--text-muted)]">
                                        Consultando medidas en vivo en Mercado Libre...
                                    </td>
                                </tr>
                            ) : filteredItems.length === 0 ? (
                                <tr>
                                    <td colSpan={7} className="py-10 text-center text-[var(--text-muted)]">
                                        No hay publicaciones que coincidan con el filtro actual.
                                    </td>
                                </tr>
                            ) : (
                                filteredItems.map((it) => {
                                    const sev = SEVERITY_BADGE[it.severity];
                                    return (
                                        <tr key={it.id} className="hover:bg-[var(--surface-2)]/50 transition-colors">
                                            <td className="py-2.5 px-3 max-w-[320px]">
                                                <div className="flex items-start gap-2.5">
                                                    {it.url_imagen ? (
                                                        <img
                                                            src={it.url_imagen}
                                                            alt=""
                                                            className="w-10 h-10 rounded object-cover border border-[var(--border)] shrink-0 bg-white"
                                                        />
                                                    ) : (
                                                        <div className="w-10 h-10 rounded border border-[var(--border)] bg-[var(--surface-2)] shrink-0 flex items-center justify-center text-[var(--text-faint)]">
                                                            <Package className="w-4 h-4" />
                                                        </div>
                                                    )}
                                                    <div className="min-w-0">
                                                        <div className="flex items-center gap-1.5 flex-wrap">
                                                            <Link
                                                                href={`/catalog/external/${it.id}`}
                                                                className="font-mono text-xs font-bold text-[var(--accent)] hover:underline"
                                                            >
                                                                {it.external_item_id}
                                                            </Link>
                                                            {it.sku && (
                                                                <span className="font-mono text-[11px] px-1.5 py-0.5 rounded bg-[var(--surface-2)] text-[var(--text)] border border-[var(--border)]">
                                                                    {it.sku}
                                                                </span>
                                                            )}
                                                            {it.permalink && (
                                                                <a
                                                                    href={it.permalink}
                                                                    target="_blank"
                                                                    rel="noreferrer"
                                                                    className="text-[var(--text-faint)] hover:text-[var(--text)]"
                                                                    title="Abrir en Mercado Libre"
                                                                >
                                                                    <ExternalLink className="w-3 h-3" />
                                                                </a>
                                                            )}
                                                        </div>
                                                        <p className="text-xs text-[var(--text)] truncate mt-0.5" title={it.titulo}>
                                                            {it.titulo}
                                                        </p>
                                                    </div>
                                                </div>
                                            </td>

                                            <td className="py-2.5 px-3 whitespace-nowrap text-xs">
                                                <div className="flex flex-col gap-1">
                                                    <span className={cn(
                                                        'inline-flex w-fit items-center gap-1 px-1.5 py-0.5 rounded font-medium',
                                                        it.free_shipping
                                                            ? 'bg-[var(--ok)]/10 text-[var(--ok)]'
                                                            : 'bg-[var(--surface-2)] text-[var(--text-muted)]',
                                                    )}>
                                                        {it.free_shipping ? 'Envío gratis' : 'Envío comprador'}
                                                    </span>
                                                    <div className="flex items-center gap-1 text-[11px] text-[var(--text-muted)]">
                                                        <span>{it.catalog_listing ? 'Catálogo' : 'Tradicional'}</span>
                                                        {it.logistic_type && <span>· {it.logistic_type}</span>}
                                                    </div>
                                                </div>
                                            </td>

                                            <td className="py-2.5 px-3 text-right whitespace-nowrap">
                                                <div className="font-semibold text-[var(--text)] tabular-nums">
                                                    {fmtGrams(it.meli_weight_g)}
                                                </div>
                                                <div className="text-[11px] text-[var(--text-muted)] tabular-nums">
                                                    {it.meli_dims_label || 'Sin medidas'}
                                                </div>
                                                {it.meli_volumetric_g != null && (
                                                    <div className="text-[10px] text-[var(--text-faint)] tabular-nums">
                                                        Vol: {fmtGrams(it.meli_volumetric_g)}
                                                    </div>
                                                )}
                                            </td>

                                            <td className="py-2.5 px-3 text-right whitespace-nowrap">
                                                <div className="font-semibold text-[var(--text)] tabular-nums">
                                                    {fmtGrams(it.ref_weight_g)}
                                                </div>
                                                <div className="text-[11px] text-[var(--text-muted)] tabular-nums">
                                                    {it.ref_dims_label || '—'}
                                                </div>
                                                <div className="text-[10px] text-[var(--text-faint)]">
                                                    {REF_SOURCE_LABEL[it.ref_source]}
                                                </div>
                                            </td>

                                            <td className="py-2.5 px-3 text-right whitespace-nowrap tabular-nums">
                                                {it.diff_g != null ? (
                                                    <>
                                                        <div className={cn(
                                                            'font-bold',
                                                            it.diff_g > 0 && (it.severity === 'critico' || it.severity === 'alerta')
                                                                ? 'text-[var(--err)]'
                                                                : 'text-[var(--text)]',
                                                        )}>
                                                            {it.diff_g > 0 ? `+${it.diff_g.toLocaleString('es-MX')} g` : `${it.diff_g.toLocaleString('es-MX')} g`}
                                                        </div>
                                                        {it.ratio != null && (
                                                            <div className="text-[11px] text-[var(--text-muted)]">
                                                                {it.ratio}×
                                                            </div>
                                                        )}
                                                    </>
                                                ) : (
                                                    <span className="text-[var(--text-faint)]">—</span>
                                                )}
                                            </td>

                                            <td className="py-2.5 px-3 whitespace-nowrap">
                                                <div className="flex flex-col gap-1">
                                                    <span className={cn('inline-flex w-fit items-center px-2 py-0.5 rounded-full text-[11px] font-semibold border', sev.cls)}>
                                                        {sev.label}
                                                    </span>
                                                    {it.has_physical_measurement && (
                                                        <span className="text-[10px] text-[var(--info)]">Medido MeLi</span>
                                                    )}
                                                </div>
                                            </td>

                                            <td className="py-2.5 px-3 text-xs text-[var(--text-muted)] max-w-[260px]">
                                                {it.recommended_action}
                                            </td>
                                        </tr>
                                    );
                                })
                            )}
                        </tbody>
                    </table>
                </div>
            </Card>
        </Page>
    );
}
