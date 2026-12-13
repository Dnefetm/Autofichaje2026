'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { Layers, Plus, RefreshCw, ExternalLink, CheckCircle2, AlertTriangle, X, ShieldCheck } from 'lucide-react';
import { Btn } from '@/components/ui/Btn';
import { cn } from '@/lib/utils';
import { toast } from 'sonner';

interface LinkedSibling {
    id: string;
    external_item_id: string;
    titulo: string;
    precio_venta: number | null;
    stock_publicado: number | null;
    status_externo: string;
    listing_type_id: string | null;
    free_shipping: boolean;
    tipo_publicacion: string | null;
    permalink: string | null;
    is_current: boolean;
}

interface ReferenceCondition {
    external_item_id: string;
    account_name: string;
    listing_type_id: string | null;
    free_shipping: boolean;
    precio_venta: number | null;
}

export function LinkedConditionsCard({ publicacionId }: { publicacionId: string }) {
    const [loading, setLoading] = useState(true);
    const [base, setBase] = useState<any>(null);
    const [siblings, setSiblings] = useState<LinkedSibling[]>([]);
    const [references, setReferences] = useState<ReferenceCondition[]>([]);

    // Modal nueva condición
    const [modalOpen, setModalOpen] = useState(false);
    const [listingType, setListingType] = useState<'gold_special' | 'gold_pro'>('gold_special');
    const [freeShipping, setFreeShipping] = useState(true);
    const [priceInput, setPriceInput] = useState('');
    const [validating, setValidating] = useState(false);
    const [creating, setCreating] = useState(false);
    const [validateResult, setValidateResult] = useState<any>(null);

    async function loadData() {
        setLoading(true);
        try {
            const res = await fetch(`/api/publish/new-condition?publicacion_id=${encodeURIComponent(publicacionId)}`);
            const data = await res.json();
            if (res.ok && data?.ok) {
                setBase(data.base);
                setSiblings(data.siblings || []);
                setReferences(data.reference_conditions || []);
                if (data.base?.precio_venta != null) {
                    setPriceInput(String(data.base.precio_venta));
                }
            }
        } catch { /* silencioso si falla */ } finally {
            setLoading(false);
        }
    }

    useEffect(() => {
        if (publicacionId) loadData();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [publicacionId]);

    function openCreateModal() {
        setValidateResult(null);
        // Sugerir primera combinación faltante
        const hasClassicFS = siblings.some((s) => s.listing_type_id === 'gold_special' && s.free_shipping);
        const hasPremiumFS = siblings.some((s) => s.listing_type_id === 'gold_pro' && s.free_shipping);
        const defaultLt: 'gold_special' | 'gold_pro' = !hasClassicFS ? 'gold_special' : (hasPremiumFS ? 'gold_special' : 'gold_pro');
        const defaultFs = !hasClassicFS || !hasPremiumFS;
        setListingType(defaultLt);
        setFreeShipping(defaultFs);

        const matchingRef = references.find((r) => r.listing_type_id === defaultLt && r.free_shipping === defaultFs);
        if (matchingRef?.precio_venta != null) {
            setPriceInput(String(matchingRef.precio_venta));
        } else if (base?.precio_venta != null) {
            setPriceInput(String(base.precio_venta));
        }
        setModalOpen(true);
    }

    async function runMeliValidate() {
        if (!base) return;
        const parsedPrice = Number(priceInput);
        if (!Number.isFinite(parsedPrice) || parsedPrice <= 0) {
            toast.warning('Ingresa un precio válido mayor a $0');
            return;
        }
        setValidating(true);
        setValidateResult(null);
        try {
            const res = await fetch('/api/publish/new-condition', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    marketplace_id: base.marketplace_id,
                    item_id: base.external_item_id,
                    listing_type_id: listingType,
                    free_shipping: freeShipping,
                    price_override: parsedPrice,
                    dry_run: true,
                    validate_meli: true,
                }),
            });
            const data = await res.json();
            setValidateResult(data);
            if (!res.ok || !data?.ok) {
                toast.error(data?.error || 'Error validando condición');
            } else if (data?.trace?.meli_validate?.valid) {
                toast.success('MeLi aprobó la validación (/items/validate)');
            } else {
                toast.warning('MeLi devolvió observaciones; revisa el detalle en el modal');
            }
        } catch (err: any) {
            toast.error(err?.message || 'Error ejecutando validación');
        } finally {
            setValidating(false);
        }
    }

    async function createLinkedCondition() {
        if (!base) return;
        const parsedPrice = Number(priceInput);
        if (!Number.isFinite(parsedPrice) || parsedPrice <= 0) {
            toast.warning('Ingresa un precio válido mayor a $0');
            return;
        }
        setCreating(true);
        try {
            const res = await fetch('/api/publish/new-condition', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    marketplace_id: base.marketplace_id,
                    item_id: base.external_item_id,
                    listing_type_id: listingType,
                    free_shipping: freeShipping,
                    price_override: parsedPrice,
                    dry_run: false,
                }),
            });
            const data = await res.json();
            if (!res.ok || !data?.ok) {
                throw new Error(data?.error || 'Error creando condición de venta');
            }
            toast.success(
                data.linked_same_up
                    ? `Condición creada (${data.item_id}) · Enlazada a ${data.user_product_id}`
                    : `Condición creada (${data.item_id})${data.user_product_id ? ` · MeLi asignó ${data.user_product_id} independiente` : ''}`,
            );
            setModalOpen(false);
            await loadData();
        } catch (err: any) {
            toast.error(err?.message || 'Error creando condición de venta');
        } finally {
            setCreating(false);
        }
    }

    const ltLabel = (lt: string | null) =>
        lt === 'gold_pro' ? 'Premium' : lt === 'gold_special' ? 'Clásica' : (lt || '—');

    return (
        <div className="bg-[var(--surface)] rounded-[var(--radius)] border border-[var(--border)] overflow-hidden">
            <div className="px-5 py-2.5 border-b border-[var(--border)] flex flex-wrap items-center justify-between gap-2 bg-[var(--surface-2)]">
                <div className="flex items-center gap-2">
                    <Layers className="w-4 h-4 text-[var(--accent)]" />
                    <h2 className="text-sm font-bold text-[var(--text)] uppercase tracking-wider">
                        Condiciones de Venta Enlazadas ({siblings.length})
                    </h2>
                    {base?.user_product_id && (
                        <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-[var(--surface)] border border-[var(--border)] text-[var(--text-muted)]">
                            {base.user_product_id}
                        </span>
                    )}
                </div>
                {base && base.status_externo !== 'closed' && base.tipo_publicacion !== 'catalogo' && (
                    <Btn
                        variant="ghost"
                        onClick={openCreateModal}
                        icon={<Plus className="w-3.5 h-3.5 text-[var(--accent)]" />}
                    >
                        + Agregar condición de venta
                    </Btn>
                )}
            </div>

            <div className="p-4 space-y-2 text-xs">
                {loading ? (
                    <div className="py-4 text-center text-[var(--text-faint)]">
                        <RefreshCw className="w-4 h-4 animate-spin mx-auto mb-1" />
                        Cargando condiciones…
                    </div>
                ) : siblings.length === 0 ? (
                    <p className="text-[var(--text-faint)]">Sin condiciones adicionales enlazadas.</p>
                ) : (
                    <div className="divide-y divide-[var(--border)] rounded-lg border border-[var(--border)]">
                        {siblings.map((s) => (
                            <div
                                key={s.id}
                                className={cn(
                                    'px-3 py-2 flex flex-wrap items-center justify-between gap-2',
                                    s.is_current && 'bg-[var(--accent)]/5',
                                )}
                            >
                                <div className="space-y-0.5">
                                    <div className="flex flex-wrap items-center gap-1.5">
                                        <Link
                                            href={`/catalog/external/${s.id}`}
                                            className="font-mono font-bold text-[var(--accent)] hover:underline"
                                        >
                                            {s.external_item_id}
                                        </Link>
                                        {s.is_current && (
                                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--accent)]/15 text-[var(--accent)] font-bold">
                                                Actual
                                            </span>
                                        )}
                                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--surface-2)] font-semibold">
                                            {ltLabel(s.listing_type_id)}
                                        </span>
                                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--surface-2)]">
                                            {s.free_shipping ? 'Envío gratis' : 'Sin envío gratis'}
                                        </span>
                                        <span
                                            className={cn(
                                                'text-[10px] px-1.5 py-0.5 rounded font-semibold',
                                                s.status_externo === 'active'
                                                    ? 'bg-[var(--ok)]/10 text-[var(--ok)]'
                                                    : 'bg-[var(--warn)]/10 text-[var(--warn)]',
                                            )}
                                        >
                                            {s.status_externo}
                                        </span>
                                    </div>
                                </div>
                                <div className="flex items-center gap-3">
                                    <span className="font-bold text-[var(--text)]">
                                        ${Number(s.precio_venta || 0).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                    </span>
                                    {s.permalink && (
                                        <a href={s.permalink} target="_blank" rel="noreferrer" className="text-[var(--text-faint)] hover:text-[var(--accent)]">
                                            <ExternalLink className="w-3.5 h-3.5" />
                                        </a>
                                    )}
                                </div>
                            </div>
                        ))}
                    </div>
                )}
            </div>

            {/* Modal creación de nueva condición enlazada */}
            {modalOpen && base && (
                <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4" onClick={() => setModalOpen(false)}>
                    <div
                        className="w-full max-w-lg bg-[var(--surface)] rounded-2xl border border-[var(--border)] shadow-2xl overflow-hidden"
                        onClick={(e) => e.stopPropagation()}
                    >
                        <div className="px-5 py-3.5 border-b border-[var(--border)] bg-[var(--surface-2)] flex items-center justify-between">
                            <div>
                                <h3 className="text-sm font-bold text-[var(--text)] uppercase tracking-wider">
                                    Nueva Condición de Venta Enlazada
                                </h3>
                                <p className="text-[11px] text-[var(--text-faint)] font-mono">
                                    Base: {base.external_item_id} · {base.user_product_id || 'Sin MLMU'}
                                </p>
                            </div>
                            <button type="button" onClick={() => setModalOpen(false)} className="p-1 text-[var(--text-muted)] hover:text-[var(--text)]">
                                <X className="w-4 h-4" />
                            </button>
                        </div>

                        <div className="p-5 space-y-4 text-xs">
                            <div className="grid grid-cols-2 gap-3">
                                <label className="block">
                                    <span className="text-[10px] font-bold uppercase text-[var(--text-faint)]">Tipo de publicación</span>
                                    <select
                                        value={listingType}
                                        onChange={(e) => {
                                            setListingType(e.target.value as any);
                                            setValidateResult(null);
                                        }}
                                        className="mt-1 w-full px-3 py-2 border border-[var(--border)] rounded-lg bg-[var(--surface)] font-semibold"
                                    >
                                        <option value="gold_special">Clásica (gold_special)</option>
                                        <option value="gold_pro">Premium (gold_pro)</option>
                                    </select>
                                </label>
                                <label className="block">
                                    <span className="text-[10px] font-bold uppercase text-[var(--text-faint)]">Envío</span>
                                    <select
                                        value={freeShipping ? 'yes' : 'no'}
                                        onChange={(e) => {
                                            setFreeShipping(e.target.value === 'yes');
                                            setValidateResult(null);
                                        }}
                                        className="mt-1 w-full px-3 py-2 border border-[var(--border)] rounded-lg bg-[var(--surface)] font-semibold"
                                    >
                                        <option value="no">Sin envío gratis (comprador paga)</option>
                                        <option value="yes">Con envío gratis (absorbido en precio)</option>
                                    </select>
                                </label>
                            </div>

                            <label className="block">
                                <span className="text-[10px] font-bold uppercase text-[var(--text-faint)]">Precio en MXN (editable)</span>
                                <input
                                    type="number"
                                    step="0.01"
                                    min="1"
                                    value={priceInput}
                                    onChange={(e) => {
                                        setPriceInput(e.target.value);
                                        setValidateResult(null);
                                    }}
                                    className="mt-1 w-full px-3 py-2 border border-[var(--border)] rounded-lg bg-[var(--surface)] font-mono font-bold text-sm"
                                />
                            </label>

                            {references.length > 0 && (
                                <div className="p-2.5 rounded-lg border border-[var(--border)] bg-[var(--surface-2)] space-y-1.5">
                                    <p className="text-[10px] font-bold uppercase text-[var(--text-faint)]">
                                        Referencias en otras cuentas (clic para usar precio):
                                    </p>
                                    <div className="flex flex-wrap gap-1.5">
                                        {references.map((r) => (
                                            <button
                                                key={r.external_item_id}
                                                type="button"
                                                onClick={() => {
                                                    if (r.listing_type_id === 'gold_special' || r.listing_type_id === 'gold_pro') {
                                                        setListingType(r.listing_type_id);
                                                    }
                                                    setFreeShipping(r.free_shipping);
                                                    if (r.precio_venta != null) setPriceInput(String(r.precio_venta));
                                                    setValidateResult(null);
                                                }}
                                                className="px-2 py-1 rounded border border-[var(--border)] bg-[var(--surface)] hover:border-[var(--accent)] text-[11px] font-semibold"
                                            >
                                                {ltLabel(r.listing_type_id)} · {r.free_shipping ? 'Envío gratis' : 'Sin envío'}:{' '}
                                                <strong>${Number(r.precio_venta || 0).toLocaleString('es-MX')}</strong>
                                            </button>
                                        ))}
                                    </div>
                                </div>
                            )}

                            {validateResult && (
                                <div
                                    className={cn(
                                        'p-3 rounded-lg border text-[11px] space-y-1',
                                        validateResult?.ok && validateResult?.trace?.meli_validate?.valid
                                            ? 'bg-[var(--ok)]/10 border-[var(--ok)]/30 text-[var(--ok)]'
                                            : 'bg-[var(--warn)]/10 border-[var(--warn)]/30 text-[var(--warn)]',
                                    )}
                                >
                                    <div className="flex items-center gap-1.5 font-bold">
                                        {validateResult?.ok && validateResult?.trace?.meli_validate?.valid ? (
                                            <>
                                                <CheckCircle2 className="w-3.5 h-3.5" /> MeLi /items/validate aprobó el payload
                                            </>
                                        ) : (
                                            <>
                                                <AlertTriangle className="w-3.5 h-3.5" /> {validateResult?.error || 'Observaciones de MeLi'}
                                            </>
                                        )}
                                    </div>
                                    {validateResult?.trace?.meli_validate?.error && (
                                        <pre className="text-[10px] whitespace-pre-wrap overflow-x-auto max-h-32 text-[var(--text)]">
                                            {JSON.stringify(validateResult.trace.meli_validate.error, null, 2)}
                                        </pre>
                                    )}
                                </div>
                            )}
                        </div>

                        <div className="px-5 py-3.5 border-t border-[var(--border)] bg-[var(--surface-2)] flex flex-wrap items-center justify-end gap-2">
                            <Btn variant="ghost" onClick={() => setModalOpen(false)}>Cancelar</Btn>
                            <Btn
                                variant="ghost"
                                onClick={runMeliValidate}
                                loading={validating}
                                icon={<ShieldCheck className="w-3.5 h-3.5 text-[var(--accent)]" />}
                            >
                                Validar en MeLi (Dry Run)
                            </Btn>
                            <Btn
                                onClick={createLinkedCondition}
                                loading={creating}
                                icon={<Plus className="w-3.5 h-3.5" />}
                            >
                                Crear condición enlazada
                            </Btn>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}
