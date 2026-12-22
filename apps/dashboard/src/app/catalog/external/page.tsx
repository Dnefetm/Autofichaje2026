"use client";
import { toast } from 'sonner';

import React, { useState, useEffect, useMemo, useRef } from 'react';
import { supabase } from '@/lib/supabase';
import {
    Search, RefreshCw, AlertCircle, CheckCircle2, Link2,
    SlidersHorizontal, ExternalLink, MoreVertical, Truck,
    ChevronDown, ChevronRight, Package, Layers, Clock, Send, Copy, X, Scale, Workflow
} from 'lucide-react';
import Link from 'next/link';
import MappingModal from '@/components/mapping-modal';
import { LinkedConditionsCard } from './[id]/linked-conditions-card';
import { FiltersSidebar, FilterState, defaultFilters } from './filters-sidebar';
import { cn } from '@/lib/utils';
import { PageHeader } from '@/components/ui/PageHeader';
import { Btn } from '@/components/ui/Btn';
import { Card } from '@/components/ui/Card';
import { Page } from '@/components/ui/Page';

// --- Helpers de presentación -----------------------------------------------
// FIX: detectar SKU basura (prefijo UUID de 8 hex chars dejado por migración)
// No se muestra en la UI ni se considera como SKU válido.
function esSkuBasuraUI(sku: string | null | undefined): boolean {
    if (!sku) return true;
    return /^[0-9a-f]{8}$/i.test(sku);
}

const statusColors: Record<string, string> = {
    active: 'bg-[var(--ok)]/10 text-[var(--ok)] border-[var(--ok)]/30',
    paused: 'bg-[var(--warn)]/10 text-[var(--warn)] border-[var(--warn)]/30',
    closed: 'bg-[var(--err)]/10 text-[var(--err)] border-[var(--err)]/30',
    under_review: 'bg-[var(--info)]/10 text-[var(--info)] border-[var(--info)]/30',
};

const statusLabels: Record<string, string> = {
    active: 'Activa',
    paused: 'Pausada',
    closed: 'Cerrada',
    under_review: 'En revisión',
};

const logisticConfig: Record<string, { label: string; color: string }> = {
    fulfillment: { label: 'Full', color: 'bg-[var(--accent)]/10 text-[var(--accent)]' },
    xd_drop_off: { label: 'XD', color: 'bg-[var(--info)]/10 text-[var(--info)]' },
    drop_off: { label: 'Drop-off', color: 'bg-[var(--surface-2)] text-[var(--text-muted)]' },
    cross_docking: { label: 'Cross', color: 'bg-[var(--ok)]/10 text-[var(--ok)]' },
    self_service: { label: 'Self', color: 'bg-[var(--warn)]/10 text-[var(--warn)]' },
};

// Correcto según nomenclatura MeLi México
const listingTypeConfig: Record<string, { label: string; color: string }> = {
    gold_special: { label: 'Clásica',  color: 'bg-[var(--surface-2)] text-[var(--text-muted)]' },
    gold_pro:     { label: 'Premium',  color: 'bg-[var(--warn)]/10 text-[var(--warn)]' },
    free:         { label: 'Gratuita', color: 'bg-[var(--ok)]/10 text-[var(--ok)]' },
};

const tipoPubConfig: Record<string, { label: string; color: string }> = {
    tradicional:        { label: 'Tradicional',  color: 'bg-[var(--info)]/10 text-[var(--info)]' },
    catalogo:           { label: 'Catálogo',     color: 'bg-[var(--accent)]/10 text-[var(--accent)]' },
    catalogo_derivada:  { label: 'Cat. Derivada',color: 'bg-[var(--accent)]/10 text-[var(--accent)] border border-[var(--accent)]/30' },
    up:                 { label: 'User Product', color: 'bg-[var(--ok)]/10 text-[var(--ok)]' },
};

function HealthBar({ value }: { value: number | null }) {
    if (value === null || value === undefined) return <div className="w-16 h-1.5 bg-[var(--surface-2)] rounded-full" />;
    const pct = Math.round(value * 100);
    const color = pct > 70 ? 'bg-[var(--ok)]' : pct > 40 ? 'bg-[var(--warn)]' : 'bg-[var(--err)]';
    return (
        <div className="flex items-center gap-1.5">
            <div className="w-14 h-1.5 bg-[var(--surface-2)] rounded-full overflow-hidden">
                <div className={`h-full ${color} rounded-full transition-all`} style={{ width: `${pct}%` }} />
            </div>
            <span className="text-[10px] text-[var(--text-faint)] tabular-nums">{pct}%</span>
        </div>
    );
}

function StatusBadge({ status }: { status: string }) {
    return (
        <span className={cn("inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold border", statusColors[status] || 'bg-[var(--surface-2)] text-[var(--text-muted)] border-[var(--border)]')}>
            {statusLabels[status] || status}
        </span>
    );
}

function LogisticBadge({ type }: { type: string | null }) {
    if (!type) return null;
    const cfg = logisticConfig[type];
    return (
        <span className={cn("inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold", cfg?.color || 'bg-[var(--surface-2)] text-[var(--text-muted)]')}>
            {cfg?.label || type}
        </span>
    );
}

function ListingTypeBadge({ type }: { type: string | null }) {
    if (!type) return null;
    const cfg = listingTypeConfig[type];
    if (!cfg) return null;
    return (
        <span className={cn("inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold", cfg.color)}>
            {cfg.label}
        </span>
    );
}

function TipoBadge({ tipo }: { tipo: string | null }) {
    if (!tipo) return null;
    const cfg = tipoPubConfig[tipo];
    if (!cfg) return null;
    return (
        <span className={cn("inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium", cfg.color)}>
            {cfg.label}
        </span>
    );
}

function BundleBadge({ isBundle }: { isBundle: boolean }) {
    if (!isBundle) return null;
    return (
        <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-[var(--warn)]/10 text-[var(--warn)] border border-[var(--warn)]/30">
            <Package className="w-3 h-3" /> Kit
        </span>
    );
}

function PosibleEliminadaBadge() {
    return (
        <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold bg-[var(--warn)]/15 text-[var(--warn)] border border-[var(--warn)]/40">
            ⚠ Posible eliminada
        </span>
    );
}

// Badge de urgencia de auditoría (precio + publicación).
function AuditBadge({ precioEl, pubEl }: { precioEl: string | null; pubEl: string | null }) {
    const now = Date.now();
    const ageDays = (d: string | null) => (d == null ? Infinity : (now - new Date(d).getTime()) / 86400000);
    const precioAge = ageDays(precioEl);
    const pubAge = ageDays(pubEl);
    const neverAudited = precioAge === Infinity && pubAge === Infinity;
    if (neverAudited) {
        return (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-[var(--err)]/15 text-[var(--err)] border border-[var(--err)]/40">
                <AlertCircle className="w-3 h-3" /> Sin auditar
            </span>
        );
    }
    const minAge = Math.min(precioAge, pubAge);
    if (minAge > 7) {
        return (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-[var(--warn)]/15 text-[var(--warn)] border border-[var(--warn)]/40" title="La auditoría más reciente (precio o publicación) tiene más de 7 días">
                <Clock className="w-3 h-3" /> Auditoría +7 días
            </span>
        );
    }
    return null; // reciente: no destacar
}

// Badge específico de auditoría de precio (independiente de publicación)
function PrecioAuditBadge({ precioEl, compact = false }: { precioEl: string | null; compact?: boolean }) {
    if (!precioEl) {
        return (
            <span
                className={cn(
                    "inline-flex items-center gap-1 font-semibold rounded-full border shrink-0",
                    "bg-[var(--err)]/15 text-[var(--err)] border-[var(--err)]/30",
                    compact ? "px-1.5 py-0.5 text-[9px]" : "px-2 py-0.5 text-[10px]"
                )}
                title="Precio nunca auditado manualmente"
            >
                <AlertCircle className={compact ? "w-2.5 h-2.5" : "w-3 h-3"} />
                Sin auditar
            </span>
        );
    }
    const ageDays = (Date.now() - new Date(precioEl).getTime()) / 86400000;
    if (ageDays > 7) {
        const days = Math.floor(ageDays);
        return (
            <span
                className={cn(
                    "inline-flex items-center gap-1 font-semibold rounded-full border shrink-0",
                    "bg-[var(--warn)]/15 text-[var(--warn)] border-[var(--warn)]/30",
                    compact ? "px-1.5 py-0.5 text-[9px]" : "px-2 py-0.5 text-[10px]"
                )}
                title={`Precio auditado hace ${days} días (${new Date(precioEl).toLocaleDateString('es-MX')})`}
            >
                <Clock className={compact ? "w-2.5 h-2.5" : "w-3 h-3"} />
                +7d ({days}d)
            </span>
        );
    }
    return (
        <span
            className={cn(
                "inline-flex items-center gap-1 font-semibold rounded-full border shrink-0",
                "bg-[var(--ok)]/15 text-[var(--ok)] border-[var(--ok)]/30",
                compact ? "px-1.5 py-0.5 text-[9px]" : "px-2 py-0.5 text-[10px]"
            )}
            title={`Precio auditado recientemente: ${new Date(precioEl).toLocaleDateString('es-MX')}`}
        >
            <CheckCircle2 className={compact ? "w-2.5 h-2.5" : "w-3 h-3"} />
            Auditado
        </span>
    );
}

function getPricingDraft(listing: any): { draft_price: number; draft_cost: number; pricing_status: string } | null {
    const raw = listing?.publication_pricing_drafts;
    if (!raw) return null;
    const d = Array.isArray(raw) ? raw[0] : raw;
    if (!d || !d.draft_price || d.draft_price <= 0 || d.pricing_status === 'missing_cost') {
        return null;
    }
    return d;
}

function MotorSuggestedBadge({ listing }: { listing: any }) {
    const draft = getPricingDraft(listing);
    if (!draft) return null;

    const precioVenta = Number(listing.precio_venta || 0);
    const sugerido = Number(draft.draft_price);
    const dif = precioVenta - sugerido;
    const format = (n: number) => `$${Number(n).toLocaleString('es-MX', { minimumFractionDigits: 0 })}`;

    if (precioVenta <= 0) {
        return (
            <div className="mt-1 px-1.5 py-1 rounded bg-purple-500/10 border border-purple-500/30 text-[10px]" title="La publicación no tiene precio en MeLi ($0)">
                <div className="flex items-center justify-between gap-1 text-purple-700 font-bold">
                    <span>Sin precio MeLi</span>
                    <span>Sug: {format(sugerido)}</span>
                </div>
            </div>
        );
    }

    if (dif < 0) {
        const pct = Math.round((dif / sugerido) * 100);
        return (
            <div className="mt-1 px-1.5 py-1 rounded bg-[var(--err)]/10 border border-[var(--err)]/30 text-[10px]" title={`Venta a pérdida / subprecio: MeLi ${format(precioVenta)} vs Sugerido ${format(sugerido)} (Costo base: ${format(draft.draft_cost)})`}>
                <div className="flex items-center justify-between gap-1 text-[var(--err)] font-bold">
                    <span>Subprecio</span>
                    <span>{format(dif)} ({pct}%)</span>
                </div>
                <div className="text-[9px] text-[var(--text-muted)] flex items-center justify-between mt-0.5">
                    <span>Motor:</span>
                    <span className="font-semibold text-[var(--text)]">{format(sugerido)}</span>
                </div>
            </div>
        );
    }

    if (dif > 0) {
        const pct = Math.round((dif / sugerido) * 100);
        return (
            <div className="mt-1 px-1.5 py-1 rounded bg-[var(--warn)]/10 border border-[var(--warn)]/30 text-[10px]" title={`Sobreprecio respecto al motor: MeLi ${format(precioVenta)} vs Sugerido ${format(sugerido)} (Costo base: ${format(draft.draft_cost)})`}>
                <div className="flex items-center justify-between gap-1 text-[var(--warn)] font-bold">
                    <span>Sobreprecio</span>
                    <span>+{format(dif)} (+{pct}%)</span>
                </div>
                <div className="text-[9px] text-[var(--text-muted)] flex items-center justify-between mt-0.5">
                    <span>Motor:</span>
                    <span className="font-semibold text-[var(--text)]">{format(sugerido)}</span>
                </div>
            </div>
        );
    }

    return (
        <div className="mt-1 px-1.5 py-0.5 rounded bg-[var(--ok)]/10 border border-[var(--ok)]/30 text-[10px]" title="Precio en MeLi alineado exactamente con el motor de precios">
            <div className="flex items-center justify-between gap-1 text-[var(--ok)] font-medium">
                <span>Motor: {format(sugerido)}</span>
                <span className="font-bold">Alineado</span>
            </div>
        </div>
    );
}

// --- Agrupación: solo variaciones del mismo external_item_id ---------------------
// Los catálogos con par se excluyen de la query principal (server-side).
// Los hijos de catálogo se cargan lazy cuando el usuario expande la fila.
interface GroupedListing {
    parent: any;
    variations: any[];  // variaciones del mismo external_item_id
}

function groupByItemId(listings: any[]): GroupedListing[] {
    const map = new Map<string, GroupedListing>();
    for (const l of listings) {
        const key = l.external_item_id;
        if (!map.has(key)) {
            map.set(key, { parent: l, variations: [] });
        }
        const grp = map.get(key)!;
        if (l.external_variation_id && l.external_variation_id !== '0') {
            grp.variations.push(l);
        } else {
            grp.parent = l;
        }
    }
    return Array.from(map.values());
}

// --- Componente de fila ------------------------------------------------------
function ListingRow({
    listing,
    onMapear,
    indent = false,
    onPriceAudited,
}: {
    listing: any;
    onMapear: (l: any) => void;
    indent?: boolean;
    onPriceAudited?: (id: string) => void;
}) {
    const [menuOpen, setMenuOpen] = useState(false);
    const [auditingPrice, setAuditingPrice] = useState(false);

    const formatPrice = (p: number | null) =>
        p != null ? `$${Number(p).toLocaleString('es-MX', { minimumFractionDigits: 0 })}` : '—';

    const handleAuditPrice = async () => {
        setAuditingPrice(true);
        try {
            const res = await fetch(`/api/catalog/external/${listing.id}/audit-mark`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ambito: 'precio', accion: 'revisada_ok' })
            });
            if (!res.ok) throw new Error('Error al registrar auditoría');
            toast.success(`Precio de ${listing.external_item_id} auditado`);
            onPriceAudited?.(listing.id);
            setMenuOpen(false);
        } catch (e: any) {
            toast.error('Error al auditar precio');
        } finally {
            setAuditingPrice(false);
        }
    };

    return (
        <tr className={cn("hover:bg-[var(--bg)]/70 transition-colors group", indent && "bg-[var(--bg)]/50")}>
            {/* 1 — ESTADO */}
            <td className={cn("px-4 py-3 align-top", indent && "pl-10")}>
                <div className="flex flex-col gap-1">
                    <span className={cn("inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold border", statusColors[listing.status_externo] || 'bg-[var(--surface-2)] text-[var(--text-muted)] border-[var(--border)]')}>
                        {statusLabels[listing.status_externo] || listing.status_externo}
                    </span>
                    {listing.sub_status && Array.isArray(listing.sub_status) && listing.sub_status.includes('forbidden') && (
                        <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[9px] font-bold bg-rose-500/10 text-rose-600 border border-rose-500/30" title="Publicación bloqueada / sancionada por MeLi">
                            ⛔ Forbidden
                        </span>
                    )}
                    {listing.esta_mapeado ? (
                        <span className="inline-flex items-center gap-1 text-[10px] text-[var(--ok)] font-medium">
                            <CheckCircle2 className="w-3 h-3" /> Mapeado
                        </span>
                    ) : (
                        <span className="inline-flex items-center gap-1 text-[10px] text-[var(--err)] font-medium">
                            <AlertCircle className="w-3 h-3" /> Sin mapear
                        </span>
                    )}
                    {listing.sync_disabled && (
                        <span className="text-[9px] text-[var(--text-faint)] italic">sync off</span>
                    )}
                    <HealthBar value={listing.health} />
                </div>
            </td>

            {/* 2 — PRODUCTO */}
            <td className="px-4 py-3 align-top max-w-xs">
                <div className="flex items-start gap-3">
                    {listing.url_imagen ? (
                        <img src={listing.url_imagen} alt="" className="w-10 h-10 rounded-lg object-cover border border-[var(--border)] shrink-0" />
                    ) : (
                        <div className="w-10 h-10 rounded-lg bg-[var(--surface-2)] border border-[var(--border)] flex items-center justify-center shrink-0">
                            <Package className="w-4 h-4 text-[var(--text-faint)]" />
                        </div>
                    )}
                    <div className="min-w-0">
                        <Link
                            href={`/catalog/external/${listing.id}`}
                            className="text-sm font-medium text-[var(--text)] hover:text-[var(--accent)] line-clamp-2 leading-tight block"
                        >
                            {listing.titulo}
                        </Link>
                        <p className="text-[10px] font-mono text-[var(--text-faint)] mt-0.5">{listing.external_item_id}</p>
                        <div className="flex flex-wrap gap-1 mt-1">
                            {listing.listing_type_id && <ListingTypeBadge type={listing.listing_type_id} />}
                            {listing.tipo_publicacion && <TipoBadge tipo={listing.tipo_publicacion} />}
                            <BundleBadge isBundle={listing.es_bundle || listing.tags?.includes('bundle')} />
                            {listing.condition && (
                                <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--surface-2)] text-[var(--text-muted)] font-medium">
                                    {listing.condition === 'new' ? 'Nuevo' : 'Usado'}
                                </span>
                            )}
                            {listing.domain_id && (
                                <span className="text-[10px] text-[var(--text-faint)] truncate max-w-[100px]" title={listing.domain_id}>
                                    {listing.domain_id.split('-').pop()}
                                </span>
                            )}
                        </div>
                    </div>
                </div>
            </td>

            {/* 3 — MARCA / SKU */}
            <td className="px-4 py-3 align-top">
                {listing.brand && <p className="text-xs font-semibold text-[var(--text-muted)]">{listing.brand}</p>}
                {(() => {
                    const sku = !esSkuBasuraUI(listing.seller_custom_field) ? listing.seller_custom_field
                              : !esSkuBasuraUI(listing.seller_sku)          ? listing.seller_sku
                              : null;
                    return sku ? <p className="text-[10px] font-mono text-[var(--text-faint)] mt-0.5">{sku}</p> : null;
                })()}
                {listing.model && (
                    <p className="text-[10px] text-[var(--text-faint)] mt-0.5 italic truncate max-w-[120px]" title={listing.model}>{listing.model}</p>
                )}
                {!listing.brand && esSkuBasuraUI(listing.seller_custom_field) && esSkuBasuraUI(listing.seller_sku) && <span className="text-[10px] text-[var(--text-faint)]">—</span>}
            </td>

            {/* 4 — PRECIO / VENTAS */}
            <td className="px-4 py-3 align-top">
                <div className="flex items-center justify-between gap-1.5 flex-wrap">
                    <span className="text-sm font-bold text-[var(--text)]">{formatPrice(listing.precio_venta)}</span>
                    <PrecioAuditBadge precioEl={listing.ultima_auditoria_precio_el} compact />
                </div>
                {listing.original_price && listing.original_price > listing.precio_venta && (
                    <div className="text-[10px] text-[var(--text-faint)] line-through">{formatPrice(listing.original_price)}</div>
                )}
                <MotorSuggestedBadge listing={listing} />
                {listing.comision_porcentaje != null && (
                    <div className="text-[10px] text-[var(--text-faint)] mt-1">{listing.comision_porcentaje.toFixed(1)}% com.</div>
                )}
                {listing.sold_quantity > 0 && (
                    <div className="text-[10px] text-[var(--text-muted)] mt-0.5">{listing.sold_quantity} vendidos</div>
                )}
                {listing.visits_30d != null && listing.visits_30d > 0 && (
                    <div className="text-[10px] text-[var(--text-faint)]">&#128065; {listing.visits_30d.toLocaleString()} vis.</div>
                )}
            </td>

            {/* 5 — STOCK / LOGÍST. */}
            <td className="px-4 py-3 align-top">
                <div className="text-sm font-semibold text-[var(--text)]">{listing.stock_publicado ?? '—'}</div>
                <div className="flex items-center gap-1 mt-1 flex-wrap">
                    <LogisticBadge type={listing.logistic_type} />
                    {listing.free_shipping && (
                        <span title="Envío gratis">
                            <Truck className="w-3 h-3 text-[var(--ok)]" />
                        </span>
                    )}
                </div>
            </td>

            {/* 6 — ACCIÓN */}
            <td className="px-4 py-3 align-top text-right">
                <div className="flex items-center justify-end gap-1.5">
                    <Link
                        href={`/catalog/external/${listing.id}`}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 bg-[var(--accent)]/10 hover:bg-[var(--accent)]/20 text-[var(--accent)] text-xs font-semibold rounded-lg transition-colors border border-[var(--accent)]/30"
                    >
                        Abrir Ficha
                    </Link>
                    <div className="relative">
                        <button
                            onClick={() => setMenuOpen(o => !o)}
                            className="p-1.5 rounded-lg text-[var(--text-faint)] hover:text-[var(--text-muted)] hover:bg-[var(--surface-2)] transition-colors"
                        >
                            <MoreVertical className="w-4 h-4" />
                        </button>
                        {menuOpen && (
                            <div
                                className="absolute right-0 top-full mt-1 w-48 bg-[var(--surface)] rounded-xl border border-[var(--border)] shadow-lg z-20 py-1"
                                onMouseLeave={() => setMenuOpen(false)}
                            >
                                <button
                                    onClick={handleAuditPrice}
                                    disabled={auditingPrice}
                                    className="w-full text-left px-4 py-2 text-xs hover:bg-[var(--bg)] flex items-center gap-2 text-[var(--text-muted)] hover:text-[var(--ok)] transition-colors"
                                >
                                    <CheckCircle2 className="w-3.5 h-3.5 text-[var(--ok)]" />
                                    {auditingPrice ? 'Auditando…' : 'Marcar precio auditado'}
                                </button>
                                <button
                                    onClick={() => { onMapear(listing); setMenuOpen(false); }}
                                    className="w-full text-left px-4 py-2 text-xs hover:bg-[var(--bg)] flex items-center gap-2"
                                >
                                    <Link2 className="w-3.5 h-3.5 text-[var(--text-faint)]" />
                                    {listing.esta_mapeado ? 'Editar Mapeo' : 'Crear Enlace (Kit)'}
                                </button>
                                {listing.permalink && (
                                    <a
                                        href={listing.permalink}
                                        target="_blank"
                                        rel="noreferrer"
                                        className="w-full text-left px-4 py-2 text-xs hover:bg-[var(--bg)] flex items-center gap-2 text-[var(--text-muted)]"
                                        onClick={() => setMenuOpen(false)}
                                    >
                                        <ExternalLink className="w-3.5 h-3.5 text-[var(--text-faint)]" />
                                        Ver en MeLi
                                    </a>
                                )}
                            </div>
                        )}
                    </div>
                </div>
            </td>
        </tr>
    );
}

// --- Fila de grupo con variantes ------------------------------------------------
function GroupedListingRows({
    group,
    onMapear,
    onCondiciones,
    mappingIds,
    onPriceAudited,
    selected,
    onToggleSelect,
}: {
    group: GroupedListing;
    onMapear: (l: any) => void;
    onCondiciones?: (l: any) => void;
    mappingIds: Set<string>;
    onPriceAudited?: (id: string) => void;
    selected: boolean;
    onToggleSelect: (p: any) => void;
}) {
    const [expanded, setExpanded] = useState(false);
    const [auditingPrice, setAuditingPrice] = useState(false);
    // Lazy-load unificado de catálogos hijos + asociadas en una sola operación
    const [relatedExpanded, setRelatedExpanded] = useState(false);
    const [relatedChildren, setRelatedChildren] = useState<any[] | null>(null);
    const [relatedLoading, setRelatedLoading] = useState(false);
    const { parent, variations } = group;

    const handleAuditPrice = async (pubId: string) => {
        setAuditingPrice(true);
        try {
            const res = await fetch(`/api/catalog/external/${pubId}/audit-mark`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ambito: 'precio', accion: 'revisada_ok' })
            });
            if (!res.ok) throw new Error('Error al registrar auditoría');
            toast.success(`Precio de ${parent.external_item_id} auditado`);
            onPriceAudited?.(pubId);
        } catch (e: any) {
            toast.error('Error al auditar precio');
        } finally {
            setAuditingPrice(false);
        }
    };

    const hasCatalogChildren = (parent.catalog_count ?? 0) > 0;
    const catalogCount = parent.catalog_count ?? 0;
    const hasAssociated = (parent.associated_count ?? 0) > 0;
    const assocCount = parent.associated_count ?? 0;

    async function toggleRelated() {
        if (!relatedExpanded && relatedChildren === null) {
            setRelatedLoading(true);
            // Query 1: catálogos derivados directos (por par_item_id)
            const { data: catData } = await supabase
                .from('publicaciones_externas')
                .select('id, external_item_id, titulo, tipo_publicacion, status_externo, posible_eliminada, listing_type_id, precio_venta, sold_quantity, stock_publicado, health, esta_mapeado, seller_custom_field, seller_sku, brand')
                .eq('par_item_id', parent.external_item_id)
                .in('tipo_publicacion', ['catalogo', 'catalogo_derivada'])
                .eq('external_variation_id', '0')
                .neq('status_externo', 'closed')
                .not('channels', 'eq', '{"private"}')
                .order('status_externo', { ascending: true });
            // Query 2: asociadas por id_producto_catalogo (hermanas tradicionales)
            let assocData: any[] = [];
            if (parent.id_producto_catalogo) {
                const { data } = await supabase
                    .from('publicaciones_externas')
                    .select('id, external_item_id, titulo, tipo_publicacion, status_externo, posible_eliminada, listing_type_id, precio_venta, sold_quantity, stock_publicado, health, esta_mapeado, seller_custom_field, seller_sku, brand')
                    .eq('id_producto_catalogo', parent.id_producto_catalogo)
                    .neq('external_item_id', parent.external_item_id)
                    .eq('external_variation_id', '0')
                    .neq('status_externo', 'closed')
                    .not('channels', 'eq', '{"private"}')
                    .order('status_externo', { ascending: true });
                assocData = data || [];
            }
            // Combinar sin duplicados (catálogos primero)
            const catIds = new Set((catData || []).map((c: any) => c.external_item_id));
            const merged = [
                ...(catData || []),
                ...assocData.filter((a: any) => !catIds.has(a.external_item_id)),
            ];
            setRelatedChildren(merged);
            setRelatedLoading(false);
        }
        setRelatedExpanded(o => !o);
    }

    // Compute aggregate values for parent when there are real variations
    // V71: para publicaciones Full mostrar stock_full (depósito Full) cuando existe.
    const isFull = parent.logistic_type === 'fulfillment';
    const totalStock = (() => {
        if (isFull) {
            if (variations.length > 0 && variations.some(v => v.stock_full != null)) {
                return variations.reduce((s, v) => s + (v.stock_full != null ? v.stock_full : (v.stock_publicado || 0)), 0);
            }
            if (parent.stock_full != null) return parent.stock_full;
        }
        return variations.length > 0
            ? variations.reduce((s, v) => s + (v.stock_publicado || 0), 0)
            : parent.stock_publicado;
    })();
    const prices = variations.length > 0 ? variations.map(v => v.precio_venta).filter(Boolean) : [];
    const priceDisplay = prices.length > 1
        ? `$${Math.min(...prices).toLocaleString('es-MX')} – $${Math.max(...prices).toLocaleString('es-MX')}`
        : null;

    // Patch parent with aggregated stock
    const displayParent = variations.length > 0
        ? { ...parent, stock_publicado: totalStock, precio_venta: prices[0] ?? parent.precio_venta }
        : parent;

    return (
        <>
            <tr className={cn("hover:bg-[var(--bg)]/70 transition-colors group", selected && "bg-[var(--accent)]/5")}>
                {/* 0 — SELECCIÓN */}
                <td className="w-10 px-3 py-3 align-top">
                    <input
                        type="checkbox"
                        checked={selected}
                        onChange={() => onToggleSelect(parent)}
                        aria-label={`Seleccionar ${parent.external_item_id} para replicar`}
                        className="mt-1 h-4 w-4 rounded border-[var(--border)] text-[var(--accent)] focus:ring-[var(--accent)] cursor-pointer"
                    />
                </td>
                {/* 1 — ESTADO */}
                <td className="px-4 py-3 align-top">
                    <div className="flex flex-col gap-1">
                        <span className={cn("inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold border", statusColors[parent.status_externo] || 'bg-[var(--surface-2)] text-[var(--text-muted)] border-[var(--border)]')}>
                            {statusLabels[parent.status_externo] || parent.status_externo}
                        </span>
                        {parent.posible_eliminada && <PosibleEliminadaBadge />}
                        {mappingIds.has(parent.id) ? (
                            <span className="inline-flex items-center gap-1 text-[10px] text-[var(--info)] font-semibold">
                                <RefreshCw className="w-3 h-3 animate-spin" /> Mapeando…
                            </span>
                        ) : parent.esta_mapeado ? (
                            <span className="inline-flex items-center gap-1 text-[10px] text-[var(--ok)] font-medium">
                                <CheckCircle2 className="w-3 h-3" /> Mapeado
                            </span>
                        ) : (
                            <span className="inline-flex items-center gap-1 text-[10px] text-[var(--err)] font-medium">
                                <AlertCircle className="w-3 h-3" /> Sin mapear
                            </span>
                        )}
                    </div>
                </td>

                {/* 2 — PRODUCTO (GroupedListingRows) */}
                <td className="px-4 py-3 align-top max-w-xs">
                    <div className="flex items-start gap-3">
                        {parent.url_imagen ? (
                            <img src={parent.url_imagen} alt="" className="w-10 h-10 rounded-lg object-cover border border-[var(--border)] shrink-0" />
                        ) : (
                            <div className="w-10 h-10 rounded-lg bg-[var(--surface-2)] border border-[var(--border)] flex items-center justify-center shrink-0">
                                <Package className="w-4 h-4 text-[var(--text-faint)]" />
                            </div>
                        )}
                        <div className="min-w-0">
                            <Link href={`/catalog/external/${parent.id}?from=/catalog/external`} className="text-sm font-medium text-[var(--text)] hover:text-[var(--accent)] line-clamp-2 leading-tight block">
                                {parent.titulo}
                            </Link>
                            <p className="text-[10px] font-mono text-[var(--text-faint)] mt-0.5">{parent.external_item_id}</p>
                            <div className="flex flex-wrap gap-1 mt-1">
                                {parent.listing_type_id && <ListingTypeBadge type={parent.listing_type_id} />}
                                {parent.tipo_publicacion && <TipoBadge tipo={parent.tipo_publicacion} />}
                                {variations.length > 0 && (
                                    <button
                                        onClick={() => setExpanded(o => !o)}
                                        className="inline-flex items-center gap-0.5 text-[10px] text-[var(--accent)] hover:text-[var(--accent)] font-semibold transition-colors"
                                    >
                                        {expanded ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
                                        +{variations.length} variantes
                                        {!expanded && (() => {
                                            const allAttrs = variations.flatMap(v => v.variation_attributes || []);
                                            const byName: Record<string, Set<string>> = {};
                                            for (const a of allAttrs) {
                                                if (!byName[a.name]) byName[a.name] = new Set();
                                                byName[a.name].add(a.value_name);
                                            }
                                            const summary = Object.entries(byName)
                                                .filter(([, vals]) => vals.size > 1)
                                                .map(([name, vals]) => `${name}: ${[...vals].join(', ')}`)
                                                .join(' · ');
                                            return summary ? <span className="text-[var(--text-muted)] font-normal"> ({summary})</span> : null;
                                        })()}
                                    </button>
                                )}
                                {/* Badge unificado catálogos + asociadas */}
                                {(hasCatalogChildren || hasAssociated) && (() => {
                                    const cats   = catalogCount;
                                    const assocs = assocCount;
                                    const label  = cats > 0 && assocs > 0
                                        ? `${cats} catálogo${cats !== 1 ? 's' : ''} y ${assocs} asociada${assocs !== 1 ? 's' : ''}`
                                        : cats > 0
                                            ? `${cats} catálogo${cats !== 1 ? 's' : ''}`
                                            : `${assocs} asociada${assocs !== 1 ? 's' : ''}`;
                                    return (
                                        <button
                                            onClick={toggleRelated}
                                            disabled={relatedLoading}
                                            className="inline-flex items-center gap-0.5 text-[10px] text-[var(--accent)] hover:text-[var(--accent)] font-semibold transition-colors disabled:opacity-60"
                                        >
                                            <Layers className="w-3 h-3" />
                                            {relatedExpanded ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
                                            {relatedLoading ? 'Cargando…' : label}
                                        </button>
                                    );
                                })()}
                                <BundleBadge isBundle={parent.es_bundle || parent.tags?.includes('bundle')} />
                            </div>
                        </div>
                    </div>
                </td>

                {/* 3 — MARCA / SKU */}
                <td className="px-4 py-3 align-top">
                    {parent.brand && <p className="text-xs font-semibold text-[var(--text-muted)]">{parent.brand}</p>}
                    {(() => {
                        const sku = !esSkuBasuraUI(parent.seller_custom_field) ? parent.seller_custom_field
                                  : !esSkuBasuraUI(parent.seller_sku)          ? parent.seller_sku
                                  : null;
                        return sku ? <p className="text-[10px] font-mono text-[var(--text-faint)] mt-0.5">{sku}</p> : null;
                    })()}
                    {parent.model && (
                        <p className="text-[10px] text-[var(--text-faint)] mt-0.5 italic truncate max-w-[120px]" title={parent.model}>{parent.model}</p>
                    )}
                    {!parent.brand && esSkuBasuraUI(parent.seller_custom_field) && esSkuBasuraUI(parent.seller_sku) && <span className="text-[10px] text-[var(--text-faint)]">—</span>}
                </td>

                {/* 4 — PRECIO / VENTAS */}
                <td className="px-4 py-3 align-top">
                    <div className="flex items-center justify-between gap-1.5 flex-wrap">
                        <span className="text-sm font-bold text-[var(--text)]">
                            {priceDisplay || (parent.precio_venta ? `$${Number(parent.precio_venta).toLocaleString('es-MX')}` : '—')}
                        </span>
                        <PrecioAuditBadge precioEl={parent.ultima_auditoria_precio_el} compact />
                    </div>
                    <MotorSuggestedBadge listing={parent} />
                    {parent.comision_porcentaje != null && (
                        <div className="text-[10px] text-[var(--text-faint)] mt-1">{parent.comision_porcentaje.toFixed(1)}% com.</div>
                    )}
                    {parent.sold_quantity > 0 && (
                        <div className="text-[10px] text-[var(--text-muted)] mt-0.5">{parent.sold_quantity} vendidos</div>
                    )}
                    {parent.visits_30d != null && parent.visits_30d > 0 && (
                        <div className="text-[10px] text-[var(--text-faint)]">&#128065; {parent.visits_30d.toLocaleString()} vis.</div>
                    )}
                </td>

                {/* 5 — STOCK / LOGÍST. */}
                <td className="px-4 py-3 align-top">
                    <div className="text-sm font-semibold text-[var(--text)]">{totalStock ?? '—'}</div>
                    <div className="flex items-center gap-1 mt-1">
                        <LogisticBadge type={parent.logistic_type} />
                        {parent.free_shipping && <Truck className="w-3 h-3 text-[var(--ok)]" />}
                    </div>
                </td>

                {/* 6 — ACCIÓN */}
                <td className="px-4 py-3 align-top text-right">
                    <div className="flex items-center justify-end gap-1.5">
                        <button
                            onClick={() => handleAuditPrice(parent.id)}
                            disabled={auditingPrice}
                            className="p-1.5 rounded-lg text-[var(--text-faint)] hover:text-[var(--ok)] hover:bg-[var(--ok)]/10 transition-colors"
                            title="Marcar precio como auditado"
                        >
                            <CheckCircle2 className="w-4 h-4" />
                        </button>
                        <Link
                            href={`/catalog/external/${parent.id}?from=/catalog/external`}
                            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 bg-[var(--accent)]/10 hover:bg-[var(--accent)]/20 text-[var(--accent)] text-xs font-semibold rounded-lg transition-colors border border-[var(--accent)]/30"
                        >
                            Abrir Ficha
                        </Link>
                        {onCondiciones && parent.status_externo !== 'closed' && parent.tipo_publicacion !== 'catalogo' && parent.tipo_publicacion !== 'catalogo_derivada' && (
                            <button
                                onClick={() => onCondiciones(parent)}
                                className="p-1.5 rounded-lg text-[var(--text-faint)] hover:text-[var(--accent)] hover:bg-[var(--accent)]/10 transition-colors"
                                title="Condiciones de venta enlazadas (UP)"
                            >
                                <Layers className="w-4 h-4" />
                            </button>
                        )}
                        <button
                            onClick={() => onMapear(parent)}
                            className="p-1.5 rounded-lg text-[var(--text-faint)] hover:text-[var(--accent)] hover:bg-[var(--accent)]/10 transition-colors"
                            title={parent.esta_mapeado ? 'Editar Mapeo' : 'Crear Enlace'}
                        >
                            <Link2 className="w-4 h-4" />
                        </button>
                    </div>
                </td>
            </tr>

            {expanded && variations.map(v => {
                const attrs: { name: string; value_name: string }[] = v.variation_attributes || [];
                const pricesDiffer = prices.length > 1 && (Math.max(...prices) - Math.min(...prices)) > 0;
                const stocksDiffer = variations.some(x => x.stock_publicado !== v.stock_publicado);
                return (
                    <tr key={v.id} className="bg-[var(--accent)]/10 border-t border-[var(--border)]">
                        <td className="w-10 px-3 py-2" />
                        {/* Estado + ID */}
                        <td className="px-4 py-2 pl-12 align-top">
                            <span className={cn('inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold border', statusColors[v.status_externo] || 'bg-[var(--surface-2)] text-[var(--text-muted)] border-[var(--border)]')}>
                                {statusLabels[v.status_externo] || v.status_externo}
                            </span>
                        </td>
                        {/* Atributos */}
                        <td className="px-4 py-2 align-top" colSpan={2}>
                            {attrs.length > 0 ? (
                                <div className="flex flex-wrap gap-1">
                                    {attrs.map(a => (
                                        <span key={a.name} className="text-[10px] bg-[var(--surface-2)] text-[var(--text-muted)] px-1.5 py-0.5 rounded font-medium">
                                            {a.name}: <span className="font-bold">{a.value_name}</span>
                                        </span>
                                    ))}
                                </div>
                            ) : (
                                <span className="text-[10px] text-[var(--text-faint)] font-mono">#{v.external_variation_id}</span>
                            )}
                            {v.seller_custom_field && (
                                <p className="text-[10px] font-mono text-[var(--text-faint)] mt-0.5">{v.seller_custom_field}</p>
                            )}
                        </td>
                        {/* Precio (resaltado si difiere) */}
                        <td className={cn('px-4 py-2 align-top', pricesDiffer && 'bg-[var(--warn)]/10')}>
                            <span className="text-xs font-semibold text-[var(--text)]">
                                {v.precio_venta ? `$${Number(v.precio_venta).toLocaleString('es-MX')}` : '—'}
                            </span>
                        </td>
                        {/* Stock (resaltado si difiere) */}
                        <td className={cn('px-4 py-2 align-top', stocksDiffer && 'bg-[var(--warn)]/10')}>
                            <span className="text-xs text-[var(--text-muted)]">{v.stock_publicado ?? '—'}</span>
                        </td>
                        <td colSpan={1} />
                    </tr>
                );
            })}

            {/* Publicaciones relacionadas unificadas — catálogos (purple) y asociadas (teal) */}
            {relatedExpanded && (relatedChildren || []).map((rel: any) => {
                const isCatalog = rel.tipo_publicacion === 'catalogo' || rel.tipo_publicacion === 'catalogo_derivada';
                return (
                    <tr key={rel.id} className={cn('border-t', isCatalog ? 'bg-[var(--accent)]/10 border-[var(--accent)]/30' : 'bg-[var(--ok)]/10 border-[var(--ok)]/30')}>
                        <td className="w-10 px-3 py-2" />
                        <td className="px-4 py-2 pl-10 align-top">
                            <div className="flex flex-col gap-0.5">
                                <span className={cn('inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold border', statusColors[rel.status_externo] || 'bg-[var(--surface-2)] text-[var(--text-muted)] border-[var(--border)]')}>
                                    {statusLabels[rel.status_externo] || rel.status_externo}
                                </span>
                                {rel.posible_eliminada && <PosibleEliminadaBadge />}
                                <TipoBadge tipo={rel.tipo_publicacion} />
                                {rel.esta_mapeado
                                    ? <span className="text-xs text-[var(--ok)] font-semibold">Mapeado</span>
                                    : <span className="text-xs text-[var(--err)] font-semibold">Sin mapear</span>
                                }
                            </div>
                        </td>
                        <td className="px-4 py-2 align-top" colSpan={2}>
                            <div className="flex items-center gap-2">
                                {isCatalog
                                    ? <Layers className="w-3 h-3 text-[var(--accent)] shrink-0" />
                                    : <Link2 className="w-3 h-3 text-[var(--ok)] shrink-0" />
                                }
                                <div>
                                    <Link
                                        href={`/catalog/external/${rel.id}?from=/catalog/external`}
                                        className={cn('text-xs font-medium transition-colors line-clamp-1', isCatalog ? 'text-[var(--text-muted)] hover:text-[var(--accent)]' : 'text-[var(--text-muted)] hover:text-[var(--ok)]')}
                                    >
                                        {rel.titulo?.slice(0, 55)}{(rel.titulo?.length ?? 0) > 55 ? '…' : ''}
                                    </Link>
                                    <p className="text-[10px] font-mono text-[var(--text-faint)]">{rel.external_item_id}</p>
                                    <div className="flex flex-wrap gap-1 mt-0.5">
                                        {rel.listing_type_id && <ListingTypeBadge type={rel.listing_type_id} />}
                                        <TipoBadge tipo={rel.tipo_publicacion} />
                                    </div>
                                    {(() => {
                                        const relSku = !esSkuBasuraUI(rel.seller_custom_field) ? rel.seller_custom_field
                                                     : !esSkuBasuraUI(rel.seller_sku)           ? rel.seller_sku
                                                     : null;
                                        if (!rel.brand && !relSku) return null;
                                        return (
                                            <p className="text-[10px] text-[var(--text-faint)] mt-0.5">
                                                {rel.brand && <span className="font-semibold">{rel.brand} </span>}
                                                {relSku && <span className="font-mono">{relSku}</span>}
                                            </p>
                                        );
                                    })()}
                                </div>
                            </div>
                        </td>
                        <td className="px-4 py-2 align-top">
                            <span className="text-xs font-semibold text-[var(--text)]">
                                {rel.precio_venta ? `$${Number(rel.precio_venta).toLocaleString('es-MX')}` : '—'}
                            </span>
                            {rel.sold_quantity > 0 && <p className="text-[10px] text-[var(--text-faint)]">{rel.sold_quantity} vend.</p>}
                        </td>
                        <td className="px-4 py-2 align-top">
                            <span className="text-xs text-[var(--text-muted)]">{rel.stock_publicado ?? '—'}</span>
                        </td>
                        <td className="px-4 py-2 align-top text-right">
                            <div className="flex items-center justify-end gap-1.5">
                                <Link
                                    href={`/catalog/external/${rel.id}?from=/catalog/external`}
                                    className={cn('inline-flex items-center gap-1 px-2 py-1 text-[10px] font-semibold rounded-lg border transition-colors', isCatalog ? 'bg-[var(--accent)]/10 hover:bg-[var(--accent)]/20 text-[var(--accent)] border-[var(--accent)]/30' : 'bg-[var(--ok)]/10 hover:bg-[var(--ok)]/20 text-[var(--ok)] border-[var(--ok)]/30')}
                                >
                                    Ver ficha →
                                </Link>
                                <button
                                    onClick={() => onMapear(rel)}
                                    className={cn('p-1.5 rounded-lg text-[var(--text-faint)] transition-colors', isCatalog ? 'hover:text-[var(--accent)] hover:bg-[var(--accent)]/10' : 'hover:text-[var(--ok)] hover:bg-[var(--ok)]/10')}
                                    title="Mapear"
                                >
                                    <Link2 className="w-3.5 h-3.5" />
                                </button>
                            </div>
                        </td>
                    </tr>
                );
            })}

        </>
    );
}


// --- Página principal --------------------------------------------------------
export default function VirtualCatalogPage() {
    const [listings, setListings] = useState<any[]>([]);
    const [loading, setLoading] = useState(true);
    const [searchTerm, setSearchTerm] = useState(() => {
        if (typeof window !== 'undefined') {
            return sessionStorage.getItem('catalog_external_search') || '';
        }
        return '';
    });
    const [debouncedSearch, setDebouncedSearch] = useState(() => {
        if (typeof window !== 'undefined') {
            return sessionStorage.getItem('catalog_external_search') || '';
        }
        return '';
    });
    const [selectedListing, setSelectedListing] = useState<any | null>(null);
    const [conditionsPub, setConditionsPub] = useState<any | null>(null);
    const [filters, setFilters] = useState<FilterState>(() => {
        if (typeof window !== 'undefined') {
            const saved = sessionStorage.getItem('catalog_external_filters');
            if (saved) {
                try {
                    const parsed = JSON.parse(saved);
                    if (parsed && typeof parsed === 'object') {
                        return { ...defaultFilters, ...parsed };
                    }
                } catch {}
            }
        }
        return defaultFilters;
    });
    const [showFilters, setShowFilters] = useState(false);
    // Publicaciones cuyo mapeo se está guardando en background.
    const [mappingIds, setMappingIds] = useState<Set<string>>(new Set());
    // Selección múltiple para replicar entre cuentas (máx 50 por lote).
    const [selectedPubs, setSelectedPubs] = useState<Map<string, string>>(new Map());
    const MAX_REPLICAR_SELECT = 50;
    const toggleSelectPub = (pub: any) => {
        setSelectedPubs(prev => {
            const next = new Map(prev);
            if (next.has(pub.id)) {
                next.delete(pub.id);
                return next;
            }
            if (next.size >= MAX_REPLICAR_SELECT) {
                toast.warning(`Máximo ${MAX_REPLICAR_SELECT} publicaciones por bloque de replicación.`);
                return prev;
            }
            const existingSource = next.values().next().value as string | undefined;
            if (existingSource && pub.marketplace_id && pub.marketplace_id !== existingSource) {
                toast.warning('Todas las publicaciones seleccionadas deben pertenecer a la misma cuenta origen.');
                return prev;
            }
            next.set(pub.id, pub.marketplace_id || '');
            return next;
        });
    };
    const toggleMapping = (id: string, inProgress: boolean) => {
        setMappingIds(prev => {
            const next = new Set(prev);
            if (inProgress) next.add(id); else next.delete(id);
            return next;
        });
    };

    // Paginación
    const [page, setPage] = useState<number>(() => {
        if (typeof window !== 'undefined') {
            const saved = sessionStorage.getItem('catalog_external_page');
            if (saved) {
                const p = parseInt(saved, 10);
                if (!isNaN(p)) return p;
            }
        }
        return 0;
    });
    const [totalCount, setTotalCount] = useState(0);
    const PAGE_SIZE = 100;
    const isSearchInit = useRef(true);

    const handleFiltersChange = (next: FilterState) => {
        setPage(0);
        setFilters(next);
    };

    // Persistir filtros, paginación y búsqueda en sessionStorage
    useEffect(() => {
        if (typeof window !== 'undefined') {
            sessionStorage.setItem('catalog_external_filters', JSON.stringify(filters));
        }
    }, [filters]);

    useEffect(() => {
        if (typeof window !== 'undefined') {
            sessionStorage.setItem('catalog_external_page', String(page));
        }
    }, [page]);

    useEffect(() => {
        if (typeof window !== 'undefined') {
            sessionStorage.setItem('catalog_external_search', searchTerm);
        }
    }, [searchTerm]);

    // Guardia anti-race: solo la request más reciente puede escribir el estado.
    const requestSeq = useRef(0);

    // Sync log
    const [syncing, setSyncing] = useState(false);
    const [debugLogs, setDebugLogs] = useState<string[]>([]);

    // Facets
    const [facets, setFacets] = useState<{ brands: any[]; domains: any[] }>({ brands: [], domains: [] });
    const [marketplaces, setMarketplaces] = useState<{ id: string; account_name: string; count?: number }[]>([]);
    const [loadError, setLoadError] = useState<string | null>(null);

    const handlePriceAudited = (id: string) => {
        setListings(prev => prev.map(item => {
            if (item.id === id) {
                return {
                    ...item,
                    ultima_auditoria_precio_el: new Date().toISOString(),
                    ultima_auditoria_precio_accion: 'revisada_ok'
                };
            }
            return item;
        }));
    };

    const addLog = (msg: string) => {
        const time = new Date().toLocaleTimeString();
        setDebugLogs(prev => [...prev.slice(-50), `[${time}] ${msg}`]);
    };

    // Debounce
    useEffect(() => {
        if (isSearchInit.current) {
            isSearchInit.current = false;
            return;
        }
        const t = setTimeout(() => { setDebouncedSearch(searchTerm); setPage(0); }, 400);
        return () => clearTimeout(t);
    }, [searchTerm]);

    useEffect(() => { loadListings(); }, [page, debouncedSearch, filters]);
    useEffect(() => { loadFacets(); loadMarketplaces(); }, []);

    async function loadMarketplaces() {
        const { data } = await supabase
            .from('marketplace_configs')
            .select('id, account_name')
            .eq('is_active', true);
        if (!data || data.length === 0) return;
        // Obtener conteos por marketplace
        const counts = await Promise.all(
            data.map(m => supabase.from('publicaciones_externas')
                .select('id', { count: 'exact', head: true })
                .eq('marketplace_id', m.id))
        );
        setMarketplaces(data.map((m, i) => ({ ...m, count: counts[i].count || 0 })));
    }

    async function loadFacets() {
        const { data: rpcFacets, error: rpcErr } = await supabase.rpc('fn_facets_publicaciones_externas');
        if (!rpcErr && rpcFacets && typeof rpcFacets === 'object') {
            setFacets({
                brands: Array.isArray((rpcFacets as any).brands) ? (rpcFacets as any).brands : [],
                domains: Array.isArray((rpcFacets as any).domains) ? (rpcFacets as any).domains : [],
            });
            return;
        }

        const [brandsResult, domainsResult] = await Promise.all([
            supabase.from('publicaciones_externas').select('brand').not('brand', 'is', null),
            supabase.from('publicaciones_externas').select('domain_id').not('domain_id', 'is', null),
        ]);

        // Count manually client-side (Supabase free tier doesn't support GROUP BY in RPC easily)
        const brandCounts = countValues((brandsResult.data || []).map((r: any) => r.brand));
        const domainCounts = countValues((domainsResult.data || []).map((r: any) => r.domain_id));

        setFacets({
            brands: brandCounts.slice(0, 20).map(([v, c]) => ({ value: v, label: v, count: c })),
            domains: domainCounts.slice(0, 20).map(([v, c]) => ({ value: v, label: v.split('-').pop() || v, count: c })),
        });
    }

    function countValues(arr: string[]): [string, number][] {
        const map: Record<string, number> = {};
        for (const v of arr) map[v] = (map[v] || 0) + 1;
        return Object.entries(map).sort((a, b) => b[1] - a[1]);
    }

    async function loadListings(silent = false) {
        const seq = ++requestSeq.current;
        if (!silent) setLoading(true);
        try {
            const from = page * PAGE_SIZE;
            const to = from + PAGE_SIZE - 1;

            // --- Búsqueda universal: usa RPC cuando hay término de búsqueda ------------------
            // La RPC busca en TODAS las pubs (incluidos catálogos ocultos) y devuelve
            // resultados con score de relevancia (SKU exacto > prefijo > título).
            if (debouncedSearch.trim().length >= 3) {
                const rpcFilters = {
                    mapeoFilter: filters.mapeoFilter,
                    posiblesEliminadas: filters.posiblesEliminadas,
                    statusExterno: filters.statusExterno,
                    tipoPublicacion: filters.tipoPublicacion,
                    bundleFilter: filters.bundleFilter,
                    brands: filters.brands,
                    domainIds: filters.domainIds,
                    listingTypes: filters.listingTypes,
                    logisticTypes: filters.logisticTypes,
                    freeShipping: filters.freeShipping,
                    condition: filters.condition,
                    priceMin: filters.priceMin,
                    priceMax: filters.priceMax,
                    healthRange: filters.healthRange,
                    salesRange: filters.salesRange,
                    stockRange: filters.stockRange,
                    auditoriaPrecioFilter: filters.auditoriaPrecioFilter,
                    brechaPrecioFilter: filters.brechaPrecioFilter,
                };
                const { data: searchData, error: searchErr } = await supabase.rpc('buscar_publicaciones', {
                    p_term:           debouncedSearch.trim(),
                    p_marketplace_id: filters.marketplace_id || null,
                    p_limit:          PAGE_SIZE,
                    p_offset:         from,
                    p_filters:        rpcFilters,
                });
                if (searchErr) throw searchErr;
                if (seq !== requestSeq.current) return; // respuesta obsoleta: ignorar
                setLoadError(null);
                const rows = (searchData as any[]) || [];
                // Enriquecer resultados con datos de auditoría y precio sugerido por motor
                if (rows.length > 0) {
                    const ids = rows.map(r => r.id);
                    const { data: enriched } = await supabase
                        .from('publicaciones_externas')
                        .select('id, ultima_auditoria_precio_el, ultima_auditoria_precio_accion, publication_pricing_drafts (draft_price, draft_cost, pricing_status)')
                        .in('id', ids);
                    if (enriched && enriched.length > 0) {
                        const enrichMap = new Map(enriched.map((e: any) => [e.id, e]));
                        for (const r of rows) {
                            const e = enrichMap.get(r.id);
                            if (e) {
                                r.ultima_auditoria_precio_el = e.ultima_auditoria_precio_el;
                                r.ultima_auditoria_precio_accion = e.ultima_auditoria_precio_accion;
                                r.publication_pricing_drafts = e.publication_pricing_drafts;
                            }
                        }
                    }
                }
                setListings(rows);
                setTotalCount(
                    rows[0]?.total_count != null ? Number(rows[0].total_count) : rows.length,
                );
                return;
            }

            const isFilteringCost = filters.brechaPrecioFilter !== 'all';
            const draftsJoin = isFilteringCost
                ? 'publication_pricing_drafts!inner (draft_price, draft_cost, pricing_status)'
                : 'publication_pricing_drafts (draft_price, draft_cost, pricing_status)';

            let query = supabase
                .from('publicaciones_externas')
                // count 'estimated' (no COUNT(*) escaneo completo) para no reventar el statement_timeout
                .select(`*, par_item_id, es_bundle, catalog_count, associated_count, ${draftsJoin}`, { count: 'estimated' });

            // Auditoría: los más urgentes primero (nunca auditados = NULL primero, luego los más antiguos).
            if (filters.sortBy === 'ultima_auditoria_precio_el') {
                query = query.order('ultima_auditoria_precio_el', { ascending: true, nullsFirst: true });
            } else {
                query = query.order(filters.sortBy, { ascending: filters.sortDir === 'asc' });
            }
            query = query.range(from, to);

            // --- Exclusión server-side de catálogos con par --------------------------
            // Excluir publicaciones de catálogo que son hijas de una tradicional (tienen par_item_id).
            // Condición: par_item_id IS NULL  →  incluir (huérfanos de catálogo + todas las tradicionales)
            // Solo aplica cuando el usuario NO filtra explícitamente por tipo catálogo.
            if (filters.tipoPublicacion.length === 0 || !filters.tipoPublicacion.some(t => t.startsWith('catalogo'))) {
                // Muestra filas que sean: tradicionales, up (User Products), null, catálogos sin par (huérfanos)
                query = query.or(
                    'tipo_publicacion.eq.tradicional,' +
                    'tipo_publicacion.eq.up,' +
                    'tipo_publicacion.is.null,' +
                    'and(tipo_publicacion.eq.catalogo,par_item_id.is.null),' +
                    'and(tipo_publicacion.eq.catalogo_derivada,par_item_id.is.null)'
                );
            }

            // Excluir siempre registros de canal private exclusivo
            query = query.not('channels', 'eq', '{"private"}');

            // Marketplace (vidriera)
            if (filters.marketplace_id) query = query.eq('marketplace_id', filters.marketplace_id);
            // Tipo de publicación
            if (filters.tipoPublicacion.length > 0) query = query.in('tipo_publicacion', filters.tipoPublicacion);
            // Estado: sin filtro explícito → solo vitrinas vivas (ocultar por defecto
            // cerradas/borradas/inactivas). Con filtro explícito se respeta la selección
            // (p. ej. marcar "Cerrada" para verlas).
            if (filters.posiblesEliminadas) {
                // Solo publicaciones marcadas como "posible eliminada" (incluye cerradas).
                query = query.eq('posible_eliminada', true);
            } else if (filters.statusExterno.length > 0 && filters.statusExterno.length < 4) {
                query = query.in('status_externo', filters.statusExterno);
            } else if (filters.statusExterno.length === 0) {
                query = query.in('status_externo', ['active', 'paused', 'under_review']);
            }

            if (!filters.statusExterno.includes('closed') && !filters.posiblesEliminadas) {
                query = query.neq('status_externo', 'closed');
            }
            // Mapeo
            if (filters.mapeoFilter === 'unmapped') query = query.eq('esta_mapeado', false);
            else if (filters.mapeoFilter === 'mapped') query = query.eq('esta_mapeado', true);
            // Bundles
            if (filters.bundleFilter === 'only_bundles') query = query.contains('tags', ['bundle']);
            else if (filters.bundleFilter === 'hide_bundles') query = query.not('tags', 'cs', '{"bundle"}');
            // Marca
            if (filters.brands.length > 0) query = query.in('brand', filters.brands);
            // Dominio
            if (filters.domainIds.length > 0) query = query.in('domain_id', filters.domainIds);
            // Listing type
            if (filters.listingTypes.length > 0) query = query.in('listing_type_id', filters.listingTypes);
            // Logística
            if (filters.logisticTypes.length > 0) query = query.in('logistic_type', filters.logisticTypes);
            // Envío gratis
            if (filters.freeShipping !== null) query = query.eq('free_shipping', filters.freeShipping);
            // Condición
            if (filters.condition) query = query.eq('condition', filters.condition);
            // Precio
            if (filters.priceMin !== null) query = query.gte('precio_venta', filters.priceMin);
            if (filters.priceMax !== null) query = query.lte('precio_venta', filters.priceMax);
            // Health
            if (filters.healthRange === 'high') query = query.gte('health', 0.7);
            else if (filters.healthRange === 'medium') query = query.gte('health', 0.4).lt('health', 0.7);
            else if (filters.healthRange === 'low') query = query.lt('health', 0.4);
            else if (filters.healthRange === 'none') query = query.is('health', null);
            // Ventas
            if (filters.salesRange === '0') query = query.eq('sold_quantity', 0);
            else if (filters.salesRange === '1-10') query = query.gte('sold_quantity', 1).lte('sold_quantity', 10);
            else if (filters.salesRange === '11-50') query = query.gte('sold_quantity', 11).lte('sold_quantity', 50);
            else if (filters.salesRange === '50+') query = query.gte('sold_quantity', 51);
            // Stock
            // V71: al filtrar SOLO "Full", el stock es el del depósito Full
            // (stock_full); en cualquier otro caso es el stock publicado normal.
            const soloFull = filters.logisticTypes.length === 1 && filters.logisticTypes[0] === 'fulfillment';
            const stockCol = soloFull ? 'stock_full' : 'stock_publicado';
            if (filters.stockRange === '0') query = query.eq(stockCol, 0);
            else if (filters.stockRange === '1-5') query = query.gte(stockCol, 1).lte(stockCol, 5);
            else if (filters.stockRange === '6-20') query = query.gte(stockCol, 6).lte(stockCol, 20);
            else if (filters.stockRange === '20+') query = query.gte(stockCol, 21);

            // Auditoría de precio
            const sevenDaysAgo = new Date(Date.now() - 7 * 86400000).toISOString();
            if (filters.auditoriaPrecioFilter === 'sin_auditar') {
                query = query.is('ultima_auditoria_precio_el', null);
            } else if (filters.auditoriaPrecioFilter === 'mas_7_dias') {
                query = query.not('ultima_auditoria_precio_el', 'is', null).lt('ultima_auditoria_precio_el', sevenDaysAgo);
            } else if (filters.auditoriaPrecioFilter === 'auditado') {
                query = query.gte('ultima_auditoria_precio_el', sevenDaysAgo);
            }

            // Brecha de motor con costo activo
            if (filters.brechaPrecioFilter === 'con_costo') {
                query = query.gt('publication_pricing_drafts.draft_price', 0)
                             .neq('publication_pricing_drafts.pricing_status', 'missing_cost');
            } else if (filters.brechaPrecioFilter === 'sin_precio') {
                query = query.gt('publication_pricing_drafts.draft_price', 0)
                             .neq('publication_pricing_drafts.pricing_status', 'missing_cost')
                             .lte('precio_venta', 0);
            } else if (filters.brechaPrecioFilter !== 'all') {
                query = query.gt('publication_pricing_drafts.draft_price', 0)
                             .neq('publication_pricing_drafts.pricing_status', 'missing_cost');
            }

            const { data, error, count } = await query;
            if (error) throw error;
            if (seq !== requestSeq.current) return; // respuesta obsoleta: ignorar
            setLoadError(null);

            let rows = data || [];
            if (filters.brechaPrecioFilter === 'perdida') {
                rows = rows.filter((r: any) => {
                    const d = getPricingDraft(r);
                    return d && (r.precio_venta || 0) > 0 && (r.precio_venta < d.draft_price);
                });
            } else if (filters.brechaPrecioFilter === 'sobreprecio') {
                rows = rows.filter((r: any) => {
                    const d = getPricingDraft(r);
                    return d && (r.precio_venta || 0) > 0 && (r.precio_venta > d.draft_price);
                });
            } else if (filters.brechaPrecioFilter === 'alineado') {
                rows = rows.filter((r: any) => {
                    const d = getPricingDraft(r);
                    return d && (r.precio_venta || 0) === d.draft_price;
                });
            }

            setListings(rows);
            setTotalCount(count || 0);
        } catch (error: any) {
            if (seq === requestSeq.current) {
                console.error('Error fetching listings:', error);
                setLoadError(error?.message || 'Error al cargar las publicaciones');
            }
        } finally {
            if (seq === requestSeq.current) setLoading(false);
        }
    }

    async function handleForceSync() {
        setSyncing(true);
        setDebugLogs([]);
        addLog('Iniciando sincronización Serverless...');
        try {
            const { data: configs, error: configsErr } = await supabase
                .from('marketplace_configs').select('id, account_name').eq('is_active', true);
            if (configsErr) throw configsErr;
            if (!configs || configs.length === 0) { addLog('ERROR: No hay tiendas activas.'); return; }

            let totalGeneral = 0;
            for (const config of configs) {
                addLog(`Tienda: ${config.account_name}`);
                let hasMore = true;
                let currentScrollId: string | null = null;
                let cachedUserId: string | null = null;
                let relayCount = 0;
                while (hasMore) {
                    relayCount++;
                    addLog(`Relay #${relayCount} → ${config.account_name}`);
                    const res = await fetch('/api/sync/manual', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ accountId: config.id, scrollId: currentScrollId, userId: cachedUserId })
                    });
                    const text = await res.text();
                    let result;
                    try { result = JSON.parse(text); } catch { throw new Error(`Vercel 500: ${text.substring(0, 200)}`); }
                    if (!res.ok) throw new Error(`Error: ${result.error || result.message}`);
                    if (result.userId) cachedUserId = result.userId;
                    if (result.diagnosticLogs) result.diagnosticLogs.forEach((dl: string) => addLog(`🔍 ${dl}`));
                    const delta = result.totalProcessed || result.processedSoFar || 0;
                    if (delta > 0) { totalGeneral += delta; addLog(`+${delta} ítems. Total: ${totalGeneral}`); }
                    if (result.hasMore) {
                        hasMore = true;
                        currentScrollId = result.scrollId || null;
                        await new Promise(r => setTimeout(r, 100));
                    } else {
                        addLog(`✓ ${config.account_name} completa.`);
                        hasMore = false;
                    }
                }

                // -- Enriquecimiento post-sync (comisiones + visitas + descripciones) --
                addLog(`⚡ Enriqueciendo datos de ${config.account_name}...`);
                try {
                    let enrichHasMore = true;
                    let enrichOffset  = 0;
                    let enrichRelay   = 0;
                    while (enrichHasMore) {
                        enrichRelay++;
                        const enrichRes = await fetch('/api/sync/enrich', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ accountId: config.id, offset: enrichOffset })
                        });
                        const enrichResult = await enrichRes.json();
                        enrichHasMore = enrichResult.hasMore ?? false;
                        enrichOffset  = enrichResult.offset ?? enrichOffset;
                        addLog(`  Enrich relay #${enrichRelay}: ${enrichResult.processed ?? 0}/${enrichResult.total ?? '?'} items`);
                        if (enrichHasMore) await new Promise(r => setTimeout(r, 150));
                    }
                    addLog(`✓ Enriquecimiento de ${config.account_name} completado.`);
                } catch (enrichErr: any) {
                    addLog(`⚠ Enrich falló (no crítico): ${enrichErr.message}`);
                }
            }
            addLog(`¡Éxito! ${totalGeneral} ítems guardados.`);
            setTimeout(() => setDebugLogs([]), 8000);
            loadListings();
        } catch (error: any) {
            addLog(`❌ ABORTO: ${error.message}`);
        } finally {
            setSyncing(false);
        }
    }

    const grouped = useMemo(() => groupByItemId(listings), [listings]);

    return (
        <div className="flex-1 overflow-auto bg-[var(--bg)] min-h-screen">
            <Page>

                {/* Cabecera */}
                <PageHeader
                    title="Vitrinas de Mercado Libre"
                    description={`${totalCount.toLocaleString()} publicaciones · ${grouped.length} ítems en esta página`}
                    actions={
                        <>
                            <Link
                                href="/catalog/external/mesa-trabajo"
                                className="touch-target inline-flex items-center justify-center gap-2 rounded-lg font-bold transition-all px-3 py-2 text-sm bg-[var(--accent)]/15 text-[var(--accent)] border border-[var(--accent)]/40 hover:bg-[var(--accent)]/25"
                                title="Flujo guiado de 6 estaciones: Mapeo → Calidad → Precio → Catálogo → Réplica + Condiciones → Control"
                            >
                                <Workflow className="w-4 h-4" /> Mesa de Trabajo
                            </Link>
                            <Link
                                href="/catalog/replicar"
                                className="touch-target inline-flex items-center justify-center gap-2 rounded-lg font-semibold transition-all px-3 py-2 text-sm bg-[var(--surface-2)] text-[var(--text)] border border-[var(--border)] hover:bg-[var(--border)]/60"
                            >
                                <Copy className="w-4 h-4 text-[var(--accent)]" /> Replicar Cuentas
                            </Link>
                            <Link
                                href="/catalog/publicar"
                                className="touch-target inline-flex items-center justify-center gap-2 rounded-lg font-bold transition-all px-3 py-2 text-sm bg-[var(--accent)] text-[var(--accent-ink)] hover:brightness-110 shadow-sm"
                            >
                                <Send className="w-4 h-4" /> + Nueva publicación
                            </Link>
                            <Link
                                href="/catalog/external/urgencia-precios"
                                className="touch-target inline-flex items-center justify-center gap-2 rounded-lg font-medium transition-colors px-3 py-2 text-sm bg-[var(--surface)] text-[var(--err)] border border-[var(--err)]/30 hover:bg-[var(--err)]/10"
                            >
                                <AlertCircle className="w-4 h-4 text-[var(--err)]" /> Urgencia Precios
                            </Link>
                            <Link
                                href="/catalog/external/sobrepeso"
                                className="touch-target inline-flex items-center justify-center gap-2 rounded-lg font-medium transition-colors px-3 py-2 text-sm bg-[var(--surface)] text-amber-500 border border-amber-500/30 hover:bg-amber-500/10"
                                title="Detector en vivo de publicaciones con peso o medidas infladas por MeLi"
                            >
                                <Scale className="w-4 h-4 text-amber-500" /> Sobrepeso MeLi
                            </Link>
                            <Link
                                href="/catalog/external/en-revision"
                                className="touch-target inline-flex items-center justify-center gap-2 rounded-lg font-medium transition-colors px-3 py-2 text-sm bg-[var(--surface)] text-amber-500 border border-amber-500/30 hover:bg-amber-500/10"
                                title="Publicaciones bloqueadas, en revisión o con causas de MeLi"
                            >
                                <AlertCircle className="w-4 h-4 text-amber-500" /> En Revisión / Bloqueadas
                            </Link>
                            <Link
                                href="/catalog/external/mapeo-mixto"
                                className="touch-target inline-flex items-center justify-center gap-2 rounded-lg font-medium transition-colors px-3 py-2 text-sm bg-[var(--surface)] text-[var(--accent)] border border-[var(--accent)]/30 hover:bg-[var(--accent)]/10"
                            >
                                <Link2 className="w-4 h-4" /> Mapeo mixto
                            </Link>
                            <Btn variant={showFilters ? 'primary' : 'ghost'} onClick={() => setShowFilters(o => !o)} icon={<SlidersHorizontal className="w-4 h-4" />}>
                                Filtros
                            </Btn>
                            <Btn onClick={handleForceSync} disabled={syncing} loading={syncing} icon={<RefreshCw className="w-4 h-4" />}>
                                {syncing ? 'Sincronizando...' : 'Forzar Sync MeLi'}
                            </Btn>
                            <Btn variant="ghost" onClick={() => loadListings()} icon={<RefreshCw className="w-4 h-4" />}>
                                Refrescar
                            </Btn>
                        </>
                    }
                />

                {/* Buscador */}
                <div className="relative">
                    <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-[var(--text-faint)]" />
                    <input
                        type="text"
                        placeholder="Buscar por título, MLM, SKU, marca…"
                        className="w-full pl-9 pr-9 py-2.5 bg-[var(--surface)] border border-[var(--border)] rounded-xl focus:ring-2 focus:ring-[var(--accent)] text-sm text-[var(--text)] placeholder:text-[var(--text-faint)] shadow-sm"
                        value={searchTerm}
                        onChange={e => setSearchTerm(e.target.value)}
                    />
                    {searchTerm.length > 0 && (
                        <button
                            type="button"
                            onClick={() => { setSearchTerm(''); setDebouncedSearch(''); setPage(0); }}
                            aria-label="Limpiar búsqueda"
                            title="Limpiar búsqueda"
                            className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 rounded-md text-[var(--text-faint)] hover:text-[var(--text)] hover:bg-[var(--surface-2)] transition-colors"
                        >
                            <X className="w-4 h-4" />
                        </button>
                    )}
                </div>

                {/* Layout: Sidebar + Tabla */}
                <div className="flex flex-col lg:flex-row gap-5 items-start">
                    {showFilters && (
                        <FiltersSidebar filters={filters} onChange={handleFiltersChange} facets={facets} marketplaces={marketplaces} />
                    )}

                    <div className="flex-1 min-w-0">
                        <Card className="overflow-hidden">
                            <div className="overflow-x-auto">
                                <table className="w-full text-left text-sm hidden md:table">
                                    <thead className="bg-[var(--bg)] text-[var(--text-muted)] border-b border-[var(--border)]">
                                        <tr>
                                            <th className="w-10 px-3 py-3">
                                                <input
                                                    type="checkbox"
                                                    checked={grouped.length > 0 && grouped.every(g => selectedPubs.has(g.parent.id))}
                                                    onChange={() => {
                                                        const allSel = grouped.length > 0 && grouped.every(g => selectedPubs.has(g.parent.id));
                                                        if (allSel) {
                                                            setSelectedPubs(prev => {
                                                                const next = new Map(prev);
                                                                for (const g of grouped) next.delete(g.parent.id);
                                                                return next;
                                                            });
                                                            return;
                                                        }
                                                        setSelectedPubs(prev => {
                                                            const next = new Map(prev);
                                                            let activeSource = next.values().next().value as string | undefined;
                                                            for (const g of grouped) {
                                                                if (next.size >= MAX_REPLICAR_SELECT) break;
                                                                const mId = g.parent.marketplace_id || '';
                                                                if (!activeSource && mId) activeSource = mId;
                                                                if (activeSource && mId && mId !== activeSource) continue;
                                                                next.set(g.parent.id, mId);
                                                            }
                                                            if (grouped.length > MAX_REPLICAR_SELECT && next.size >= MAX_REPLICAR_SELECT) {
                                                                toast.info(`Se seleccionaron hasta ${MAX_REPLICAR_SELECT} publicaciones (límite por lote).`);
                                                            }
                                                            return next;
                                                        });
                                                    }}
                                                    aria-label="Seleccionar página actual para replicar"
                                                    className="h-4 w-4 rounded border-[var(--border)] text-[var(--accent)] focus:ring-[var(--accent)] cursor-pointer"
                                                />
                                            </th>
                                            <th className="px-4 py-3 font-semibold text-xs uppercase tracking-wider">Estado</th>
                                            <th className="px-4 py-3 font-semibold text-xs uppercase tracking-wider">Producto</th>
                                            <th className="px-4 py-3 font-semibold text-xs uppercase tracking-wider">Marca / SKU</th>
                                            <th className="px-4 py-3 font-semibold text-xs uppercase tracking-wider">Precio / Ventas</th>
                                            <th className="px-4 py-3 font-semibold text-xs uppercase tracking-wider">Stock / Logíst.</th>
                                            <th className="px-4 py-3 font-semibold text-xs uppercase tracking-wider text-right">Acción</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-[var(--border)]">
                                        {loading ? (
                                            <tr>
                                                <td colSpan={7} className="px-6 py-12 text-center text-[var(--text-faint)]">
                                                    <RefreshCw className="w-6 h-6 animate-spin mx-auto mb-2 text-[var(--accent)]" />
                                                    Cargando publicaciones...
                                                </td>
                                            </tr>
                                        ) : grouped.length === 0 ? (
                                            <tr>
                                                <td colSpan={7} className="px-6 py-12 text-center text-[var(--text-faint)]">
                                                    {loadError ? (
                                                        <span className="text-[var(--err)]">⚠️ {loadError}</span>
                                                    ) : (
                                                        'No se encontraron publicaciones con estos filtros.'
                                                    )}
                                                </td>
                                            </tr>
                                        ) : (
                                            grouped.map(group => (
                                                <GroupedListingRows
                                                    key={group.parent.id}
                                                    group={group}
                                                    onMapear={setSelectedListing}
                                                    onCondiciones={setConditionsPub}
                                                    mappingIds={mappingIds}
                                                    onPriceAudited={handlePriceAudited}
                                                    selected={selectedPubs.has(group.parent.id)}
                                                    onToggleSelect={toggleSelectPub}
                                                />
                                            ))
                                        )}
                                    </tbody>
                                </table>
                            </div>

                            {/* Móvil: cards apiladas */}
                            <div className="md:hidden divide-y divide-[var(--border)]">
                                {loading ? (
                                    <div className="px-6 py-12 text-center text-[var(--text-faint)]">
                                        <RefreshCw className="w-6 h-6 animate-spin mx-auto mb-2 text-[var(--accent)]" />
                                        Cargando publicaciones...
                                    </div>
                                ) : grouped.length === 0 ? (
                                    <div className="px-6 py-12 text-center text-[var(--text-faint)]">
                                        {loadError ? (
                                            <span className="text-[var(--err)]">⚠️ {loadError}</span>
                                        ) : (
                                            'No se encontraron publicaciones con estos filtros.'
                                        )}
                                    </div>
                                ) : (
                                    grouped.map(group => {
                                        const p = group.parent;
                                        const isFull = p.logistic_type === 'fulfillment';
                                        const stock = isFull && p.stock_full != null ? p.stock_full : p.stock_publicado;
                                        const sku = !esSkuBasuraUI(p.seller_custom_field) ? p.seller_custom_field
                                            : !esSkuBasuraUI(p.seller_sku) ? p.seller_sku : null;
                                        return (
                                            <div key={p.id} className={cn("px-4 py-3 space-y-2", selectedPubs.has(p.id) && "bg-[var(--accent)]/5")}>
                                                <div className="flex items-start gap-3">
                                                    <input
                                                        type="checkbox"
                                                        checked={selectedPubs.has(p.id)}
                                                        onChange={() => toggleSelectPub(p)}
                                                        aria-label={`Seleccionar ${p.external_item_id} para replicar`}
                                                        className="mt-1 h-4 w-4 shrink-0 rounded border-[var(--border)] text-[var(--accent)] focus:ring-[var(--accent)] cursor-pointer"
                                                    />
                                                    {p.url_imagen ? (
                                                        <img src={p.url_imagen} alt="" className="w-12 h-12 rounded-lg object-cover border border-[var(--border)] shrink-0" />
                                                    ) : (
                                                        <div className="w-12 h-12 rounded-lg bg-[var(--surface-2)] border border-[var(--border)] flex items-center justify-center shrink-0">
                                                            <Package className="w-5 h-5 text-[var(--text-faint)]" />
                                                        </div>
                                                    )}
                                                    <div className="min-w-0 flex-1">
                                                        <Link href={`/catalog/external/${p.id}?from=/catalog/external`} className="text-sm font-medium text-[var(--text)] hover:text-[var(--accent)] line-clamp-2 leading-tight block">
                                                            {p.titulo}
                                                        </Link>
                                                        <div className="flex flex-wrap items-center gap-1.5 mt-1.5">
                                                            <span className={cn("inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold border", statusColors[p.status_externo] || 'bg-[var(--surface-2)] text-[var(--text-muted)] border-[var(--border)]')}>
                                                                {statusLabels[p.status_externo] || p.status_externo}
                                                            </span>
                                                            {p.posible_eliminada && <PosibleEliminadaBadge />}
                                                            <PrecioAuditBadge precioEl={p.ultima_auditoria_precio_el ?? null} />
                                                            {mappingIds.has(p.id) ? (
                                                                <span className="inline-flex items-center gap-1 text-[10px] text-[var(--info)] font-semibold"><RefreshCw className="w-3 h-3 animate-spin" /> Mapeando…</span>
                                                            ) : p.esta_mapeado ? (
                                                                <span className="inline-flex items-center gap-1 text-[10px] text-[var(--ok)] font-medium"><CheckCircle2 className="w-3 h-3" /> Mapeado</span>
                                                            ) : (
                                                                <span className="inline-flex items-center gap-1 text-[10px] text-[var(--err)] font-medium"><AlertCircle className="w-3 h-3" /> Sin mapear</span>
                                                            )}
                                                            {sku && <span className="text-[10px] font-mono text-[var(--text-faint)]">{sku}</span>}
                                                        </div>
                                                    </div>
                                                </div>
                                                <div className="grid grid-cols-3 gap-2 text-xs">
                                                    <div className="min-w-0">
                                                        <div className="text-[var(--text-faint)] uppercase text-[10px]">Precio</div>
                                                        <div className="font-bold text-[var(--text)] truncate">{p.precio_venta ? `$${Number(p.precio_venta).toLocaleString('es-MX')}` : '—'}</div>
                                                        <MotorSuggestedBadge listing={p} />
                                                    </div>
                                                    <div className="min-w-0">
                                                        <div className="text-[var(--text-faint)] uppercase text-[10px]">Stock</div>
                                                        <div className="font-semibold text-[var(--text)] truncate">{stock ?? '—'}</div>
                                                    </div>
                                                    <div className="min-w-0">
                                                        <div className="text-[var(--text-faint)] uppercase text-[10px]">Vendidos</div>
                                                        <div className="text-[var(--text)] truncate">{p.sold_quantity > 0 ? p.sold_quantity : '—'}</div>
                                                    </div>
                                                </div>
                                                <div className="grid grid-cols-2 gap-2">
                                                    <Link href={`/catalog/external/${p.id}?from=/catalog/external`} className="min-w-0 inline-flex items-center justify-center gap-1.5 px-3 py-2 bg-[var(--accent)]/10 text-[var(--accent)] text-xs font-semibold rounded-lg border border-[var(--accent)]/30">
                                                        Abrir Ficha
                                                    </Link>
                                                    <Btn size="sm" variant="ghost" onClick={() => setSelectedListing(p)} icon={<Link2 className="w-4 h-4" />} className="min-w-0">
                                                        <span className="truncate">{p.esta_mapeado ? 'Editar Mapeo' : 'Crear Enlace'}</span>
                                                    </Btn>
                                                </div>
                                            </div>
                                        );
                                    })
                                )}
                            </div>
                        </Card>

                        {/* Paginación */}
                        {!loading && totalCount > PAGE_SIZE && (
                            <div className="flex items-center justify-between mt-4">
                                <p className="text-sm text-[var(--text-muted)]">
                                    {page * PAGE_SIZE + 1} – {Math.min((page + 1) * PAGE_SIZE, totalCount)} de {totalCount.toLocaleString()}
                                </p>
                                <div className="flex gap-2">
                                    <button onClick={() => setPage(p => Math.max(0, p - 1))} disabled={page === 0}
                                        className="px-4 py-2 text-sm font-medium bg-[var(--surface)] border border-[var(--border)] rounded-lg hover:bg-[var(--bg)] disabled:opacity-40">
                                        Anterior
                                    </button>
                                    <button onClick={() => setPage(p => p + 1)} disabled={(page + 1) * PAGE_SIZE >= totalCount}
                                        className="px-4 py-2 text-sm font-medium bg-[var(--surface)] border border-[var(--border)] rounded-lg hover:bg-[var(--bg)] disabled:opacity-40">
                                        Siguiente
                                    </button>
                                </div>
                            </div>
                        )}
                    </div>
                </div>
            </Page>

            {/* Consola de Sync */}
            {debugLogs.length > 0 && (
                <div className="fixed bottom-0 left-0 right-0 lg:left-64 bg-[var(--surface-2)] border-t border-[var(--border)] p-4 max-h-52 overflow-y-auto z-40">
                    <div className="flex justify-between items-center mb-2">
                        <h4 className="text-xs font-bold text-[var(--text-faint)] uppercase tracking-wider">Consola de Sincronización</h4>
                        <button onClick={() => setDebugLogs([])} className="text-xs text-[var(--text-muted)] hover:text-[var(--text-muted)]">Limpiar</button>
                    </div>
                    <div className="font-mono text-xs space-y-0.5">
                        {debugLogs.map((log, i) => (
                            <div key={i} className={log.includes('❌') || log.includes('ERROR') ? 'text-[var(--err)]' : log.includes('✓') || log.includes('Éxito') ? 'text-[var(--ok)]' : 'text-[var(--text-faint)]'}>
                                {log}
                            </div>
                        ))}
                    </div>
                </div>
            )}

            {/* Barra flotante de selección múltiple para replicar */}
            {selectedPubs.size > 0 && (
                <div className="fixed bottom-5 left-1/2 -translate-x-1/2 z-40 flex items-center gap-3 px-4 py-2.5 rounded-2xl bg-[var(--surface)] border border-[var(--accent)]/50 shadow-xl backdrop-blur-md">
                    <span className="text-xs font-bold text-[var(--text)]">
                        {selectedPubs.size}/{MAX_REPLICAR_SELECT} seleccionadas
                    </span>
                    <button
                        type="button"
                        onClick={() => setSelectedPubs(new Map())}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-xs text-[var(--text-muted)] hover:bg-[var(--surface-2)]"
                    >
                        <X className="w-3.5 h-3.5" /> Limpiar
                    </button>
                    <Link
                        href={`/catalog/replicar?ids=${encodeURIComponent(Array.from(selectedPubs.keys()).join(','))}${selectedPubs.values().next().value ? `&source=${encodeURIComponent(selectedPubs.values().next().value as string)}` : ''}`}
                        className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-[var(--accent)] text-[var(--accent-ink)] text-xs font-bold hover:brightness-110 transition-all shadow-sm"
                    >
                        <Copy className="w-3.5 h-3.5" /> Copiar seleccionadas a otra cuenta →
                    </Link>
                </div>
            )}

            {/* Modal de Mapeo */}
            {selectedListing && (
                <MappingModal
                    listing={selectedListing}
                    onClose={() => setSelectedListing(null)}
                    onSuccess={() => { loadListings(true); }}
                    onMappingChange={toggleMapping}
                />
            )}

            {/* Modal de Condiciones Enlazadas UP */}
            {conditionsPub && (
                <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4" onClick={() => setConditionsPub(null)}>
                    <div
                        className="w-full max-w-2xl max-h-[90vh] overflow-y-auto bg-[var(--surface)] rounded-2xl border border-[var(--border)] shadow-2xl p-4 space-y-3"
                        onClick={(e) => e.stopPropagation()}
                    >
                        <div className="flex items-center justify-between gap-2">
                            <div className="min-w-0">
                                <p className="font-mono text-xs text-[var(--text-faint)]">{conditionsPub.external_item_id}</p>
                                <p className="text-sm font-bold text-[var(--text)] truncate">{conditionsPub.titulo}</p>
                            </div>
                            <button
                                type="button"
                                onClick={() => setConditionsPub(null)}
                                className="p-1.5 rounded-lg text-[var(--text-muted)] hover:bg-[var(--surface-2)]"
                                aria-label="Cerrar"
                            >
                                <X className="w-4 h-4" />
                            </button>
                        </div>
                        <LinkedConditionsCard publicacionId={conditionsPub.id} />
                    </div>
                </div>
            )}
        </div>
    );
}
