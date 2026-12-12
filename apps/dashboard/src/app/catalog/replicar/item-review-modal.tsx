'use client';

import React, { useEffect, useRef, useState } from 'react';
import {
    X, RefreshCw, AlertCircle, CheckCircle2, ShieldAlert, Globe, Image as ImageIcon,
    Plus, Trash2, ArrowUp, ArrowDown, Upload, Wand2, ExternalLink, Lock, Sparkles, Save, PauseCircle
} from 'lucide-react';
import { toast } from 'sonner';
import { Btn } from '@/components/ui/Btn';
import { cn } from '@/lib/utils';
import { measureImage, upscaleImage, ImageSize } from '@/lib/image-utils';

interface ItemReviewModalProps {
    open: boolean;
    onClose: () => void;
    sourcePublicacionId: string | null;
    targetMarketplaceId: string;
    onSaved: () => void;
}

const strictMeliSizeOk = (s: ImageSize | null | undefined) =>
    Boolean(s && Math.max(s.w, s.h) >= 500 && Math.min(s.w, s.h) >= 250);

function parseSizeStr(raw: string | null | undefined): ImageSize | null {
    if (!raw) return null;
    const m = String(raw).match(/(\d+)\s*x\s*(\d+)/i);
    return m ? { w: Number(m[1]), h: Number(m[2]) } : null;
}

export function ItemReviewModal({
    open,
    onClose,
    sourcePublicacionId,
    targetMarketplaceId,
    onSaved,
}: ItemReviewModalProps) {
    const [loading, setLoading] = useState(false);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [ctx, setCtx] = useState<any>(null);

    // Campos editables (propuesta del operador para replicación)
    const [sellerSku, setSellerSku] = useState('');
    const [gtin, setGtin] = useState('');
    const [emptyGtinReason, setEmptyGtinReason] = useState('');
    const [isKit, setIsKit] = useState(false);
    const [brand, setBrand] = useState('');
    const [model, setModel] = useState('');
    const [familyName, setFamilyName] = useState('');
    const [categoryId, setCategoryId] = useState('');
    const [skipCatalog, setSkipCatalog] = useState(false);
    const [attrSelections, setAttrSelections] = useState<Record<string, { value_id?: string; value_name: string }>>({});

    // Fotos y extracción de fabricante
    const [pictures, setPictures] = useState<string[]>([]);
    const [sizes, setSizes] = useState<Record<string, ImageSize | null>>({});
    const [newPicUrl, setNewPicUrl] = useState('');
    const [uploading, setUploading] = useState(false);
    const [upscaling, setUpscaling] = useState<Record<string, boolean>>({});
    const fileInputRef = useRef<HTMLInputElement>(null);

    // Motores existentes de extracción web
    const [loadingWebAdapter, setLoadingWebAdapter] = useState(false);
    const [webFichaUrl, setWebFichaUrl] = useState<string | null>(null);
    const [extractUrl, setExtractUrl] = useState('');
    const [extractingUrl, setExtractingUrl] = useState(false);
    const [candidateImages, setCandidateImages] = useState<Array<{ url: string; source: string }>>([]);

    // Ámbitos explícitos adicionales (APAGADOS por default: control total del operador)
    const [alsoUpdateCatalog, setAlsoUpdateCatalog] = useState(false);
    const [catalogSyncGtin, setCatalogSyncGtin] = useState(false);
    const [catalogSyncPics, setCatalogSyncPics] = useState(false);

    const [alsoUpdateMeliOrigin, setAlsoUpdateMeliOrigin] = useState(false);
    const [meliSyncSku, setMeliSyncSku] = useState(false);
    const [meliSyncGtin, setMeliSyncGtin] = useState(false);
    const [meliSyncPics, setMeliSyncPics] = useState(false);
    const [meliSyncAttrs, setMeliSyncAttrs] = useState(false);

    useEffect(() => {
        if (!open || !sourcePublicacionId || !targetMarketplaceId) return;
        let cancelled = false;
        setLoading(true);
        setError(null);
        setCandidateImages([]);
        setWebFichaUrl(null);
        setExtractUrl('');
        setAlsoUpdateCatalog(false);
        setCatalogSyncGtin(false);
        setCatalogSyncPics(false);
        setAlsoUpdateMeliOrigin(false);
        setMeliSyncSku(false);
        setMeliSyncGtin(false);
        setMeliSyncPics(false);
        setMeliSyncAttrs(false);

        fetch(
            `/api/catalog/replicar/item-state?source_publicacion_id=${encodeURIComponent(sourcePublicacionId)}&target_marketplace_id=${encodeURIComponent(targetMarketplaceId)}`,
        )
            .then(r => r.json())
            .then(data => {
                if (cancelled) return;
                if (!data?.ok) throw new Error(data?.error || 'Error cargando detalles del ítem');
                setCtx(data);
                const ov = data.state?.overrides_json || {};
                const sp = data.source_pub || {};
                const ga = data.gtin_analysis || {};

                setSellerSku(String(ov.seller_sku ?? sp.seller_sku ?? ''));
                // Si ya hay override GTIN guardado, úsalo; si no, precarga solo si viene limpio sin texto inválido
                if (ov.gtin != null) {
                    setGtin(String(ov.gtin));
                } else if (ga.pub_parsed?.invalid?.length === 0 && ga.pub_parsed?.joined) {
                    setGtin(ga.pub_parsed.joined);
                } else if (ga.art_parsed?.invalid?.length === 0 && ga.art_parsed?.joined) {
                    setGtin(ga.art_parsed.joined);
                } else {
                    setGtin('');
                }
                setEmptyGtinReason(String(ov.empty_gtin_reason ?? ''));
                setIsKit(Boolean(ov.is_kit));
                setBrand(String(ov.brand ?? sp.brand ?? ''));
                setModel(String(ov.model ?? sp.model ?? ''));
                setFamilyName(String(ov.family_name ?? ''));
                setCategoryId(String(ov.category_id ?? ''));
                setSkipCatalog(Boolean(ov.skip_catalog));

                const nextAttrMap: Record<string, { value_id?: string; value_name: string }> = {};
                if (Array.isArray(ov.attribute_overrides)) {
                    for (const a of ov.attribute_overrides) {
                        if (a?.id) nextAttrMap[a.id] = { value_id: a.value_id, value_name: String(a.value_name || '') };
                    }
                }
                setAttrSelections(nextAttrMap);

                const initPics: string[] = Array.isArray(ov.pictures) && ov.pictures.length > 0
                    ? ov.pictures
                    : (sp.pictures || []).map((p: any) => p.url).filter(Boolean);
                setPictures(initPics);

                const knownSizes: Record<string, ImageSize | null> = {};
                for (const p of sp.pictures || []) {
                    const parsed = parseSizeStr(p.size) || parseSizeStr(p.max_size);
                    if (p.url && parsed) knownSizes[p.url] = parsed;
                }
                setSizes(knownSizes);
            })
            .catch(err => {
                if (!cancelled) setError(err?.message || 'Error cargando revisión');
            })
            .finally(() => {
                if (!cancelled) setLoading(false);
            });

        return () => { cancelled = true; };
    }, [open, sourcePublicacionId, targetMarketplaceId]);

    // Medir dimensiones reales de fotos actuales + candidatas
    useEffect(() => {
        if (!open) return;
        const allUrls = Array.from(new Set([...pictures, ...candidateImages.map(c => c.url)]));
        const toMeasure = allUrls.filter(u => sizes[u] === undefined);
        if (toMeasure.length === 0) return;

        let cancelled = false;
        (async () => {
            for (const u of toMeasure) {
                const s = await measureImage(u);
                if (cancelled) return;
                setSizes(prev => ({ ...prev, [u]: s }));
            }
        })();
        return () => { cancelled = true; };
    }, [open, pictures, candidateImages, sizes]);

    if (!open) return null;

    const addPicture = (url: string, prepend = false) => {
        const clean = url.trim();
        if (!clean.startsWith('http')) {
            toast.error('La URL debe empezar con http');
            return;
        }
        setPictures(prev => (prev.includes(clean) ? prev : (prepend ? [clean, ...prev] : [...prev, clean])));
    };

    const removePicture = (idx: number) => setPictures(prev => prev.filter((_, i) => i !== idx));

    const movePicture = (idx: number, dir: -1 | 1) => {
        setPictures(prev => {
            const target = idx + dir;
            if (target < 0 || target >= prev.length) return prev;
            const copy = [...prev];
            [copy[idx], copy[target]] = [copy[target], copy[idx]];
            return copy;
        });
    };

    async function handleFiles(files: FileList | null) {
        if (!files || files.length === 0) return;
        setUploading(true);
        try {
            for (const file of Array.from(files)) {
                const form = new FormData();
                form.append('file', file, file.name);
                const res = await fetch('/api/upload-imagen', { method: 'POST', body: form });
                const data = await res.json();
                if (!res.ok || !data?.ok) throw new Error(data?.error || 'Error al subir archivo');
                addPicture(data.url);
            }
            toast.success('Imagen(es) agregada(s) a la propuesta de replicación');
        } catch (err: any) {
            toast.error(err?.message || 'Error subiendo imagen');
        } finally {
            setUploading(false);
        }
    }

    async function manualUpscale(url: string) {
        setUpscaling(prev => ({ ...prev, [url]: true }));
        try {
            const newUrl = await upscaleImage(url);
            if (!newUrl) {
                toast.error('No se pudo ampliar esta imagen desde el navegador');
                return;
            }
            setPictures(prev => prev.map(u => (u === url ? newUrl : u)));
            toast.success('Imagen adaptada manualmente a ≥500px para replicación');
        } catch (err: any) {
            toast.error(err?.message || 'Error ampliando imagen');
        } finally {
            setUpscaling(prev => ({ ...prev, [url]: false }));
        }
    }

    // Reutiliza Motor 1: POST /api/enriquecer-web
    async function extractFromWebAdapter() {
        const artId = ctx?.articulo?.articulo_id;
        if (!artId) return;
        setLoadingWebAdapter(true);
        try {
            const res = await fetch('/api/enriquecer-web', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ articulo_id: artId }),
            });
            const data = await res.json();
            if (!res.ok || !data?.ok) throw new Error(data?.error || 'No se pudo consultar la web del fabricante');
            const enr = data.enriquecimiento || {};
            if (enr.urlFicha) setWebFichaUrl(enr.urlFicha);
            const found: string[] = Array.from(new Set([enr.imagen, ...(enr.imagenes || [])].filter((u: any) => typeof u === 'string' && u.startsWith('http'))));
            if (found.length === 0) {
                toast.info('El adapter oficial no devolvió imágenes para este código; prueba pegar la URL del producto.');
                return;
            }
            setCandidateImages(prev => {
                const seen = new Set(prev.map(x => x.url));
                return [...prev, ...found.filter(u => !seen.has(u)).map(u => ({ url: u, source: `Web ${data.proveedor || 'oficial'}` }))];
            });
            toast.success(`Se extrajeron ${found.length} imagen(es) del fabricante para que revises`);
        } catch (err: any) {
            toast.error(err?.message || 'Error consultando adapter web');
        } finally {
            setLoadingWebAdapter(false);
        }
    }

    // Reutiliza Motor 2: POST /api/publish/extract-images
    async function extractFromCustomUrl() {
        const cleanUrl = extractUrl.trim();
        if (!cleanUrl.startsWith('http')) {
            toast.error('Pega una URL válida (http...)');
            return;
        }
        setExtractingUrl(true);
        try {
            const res = await fetch('/api/publish/extract-images', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ url: cleanUrl }),
            });
            const data = await res.json();
            if (!res.ok || !data?.ok) throw new Error(data?.error || 'Error extrayendo imágenes');
            const imgs: string[] = (data.imagenes || []).map((i: any) => i.url).filter((u: any) => typeof u === 'string' && u.startsWith('http'));
            if (imgs.length === 0) {
                toast.info(data.advertencia || 'No se encontraron imágenes de producto en esa URL');
                return;
            }
            setCandidateImages(prev => {
                const seen = new Set(prev.map(x => x.url));
                return [...prev, ...imgs.filter(u => !seen.has(u)).map(u => ({ url: u, source: 'URL fabricante' }))];
            });
            toast.success(`Se extrajeron ${imgs.length} imagen(es) de la página`);
        } catch (err: any) {
            toast.error(err?.message || 'Error extrayendo imágenes de la URL');
        } finally {
            setExtractingUrl(false);
        }
    }

    async function handleSaveAll() {
        if (!sourcePublicacionId || !targetMarketplaceId) return;
        setSaving(true);
        try {
            // Construir overrides solo con lo que el operador aprobó
            const overrides: Record<string, any> = {};
            const sp = ctx?.source_pub || {};
            if (sellerSku.trim() && sellerSku.trim() !== (sp.seller_sku || '')) overrides.seller_sku = sellerSku.trim();
            else if (sellerSku.trim() && sp.seller_sku) overrides.seller_sku = sellerSku.trim();

            if (emptyGtinReason.trim()) {
                overrides.empty_gtin_reason = emptyGtinReason.trim();
            } else if (gtin.trim()) {
                overrides.gtin = gtin.trim();
            }
            if (isKit) overrides.is_kit = true;
            if (brand.trim() && brand.trim() !== (sp.brand || '')) overrides.brand = brand.trim();
            if (model.trim() && model.trim() !== (sp.model || '')) overrides.model = model.trim();
            if (familyName.trim()) overrides.family_name = familyName.trim().slice(0, 60);
            if (categoryId.trim() && categoryId.trim() !== (sp.category_id || '')) overrides.category_id = categoryId.trim();
            if (skipCatalog) overrides.skip_catalog = true;

            const attrOvList = Object.entries(attrSelections)
                .filter(([, v]) => Boolean(v?.value_name || v?.value_id))
                .map(([id, v]) => ({ id, ...(v.value_id ? { value_id: v.value_id } : {}), value_name: v.value_name }));
            if (attrOvList.length > 0) overrides.attribute_overrides = attrOvList;

            const origPics = (sp.pictures || []).map((p: any) => p.url);
            const picsChanged = pictures.length > 0 && JSON.stringify(pictures) !== JSON.stringify(origPics);
            if (picsChanged) overrides.pictures = pictures;

            // 1. Siempre guardar overrides solo para replicación (ámbito 1, sin tocar origen/catálogo)
            const r1 = await fetch('/api/catalog/replicar/item-state', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    action: 'save_overrides',
                    target_marketplace_id: targetMarketplaceId,
                    source_publicacion_id: sourcePublicacionId,
                    overrides_json: overrides,
                    restore: Boolean(ctx?.state?.excluded),
                }),
            });
            const d1 = await r1.json();
            if (!r1.ok || !d1?.ok) throw new Error(d1?.error || 'Error guardando ajustes de replicación');

            // 2. Solo si el operador marcó explícitamente Catálogo Maestro
            if (alsoUpdateCatalog && ctx?.articulo?.articulo_id) {
                const campos: Record<string, any> = {};
                if (catalogSyncGtin && gtin.trim() && !emptyGtinReason) campos.codigo_universal = gtin.trim();
                if (catalogSyncPics && pictures.length > 0) campos.imagenes = pictures;
                if (Object.keys(campos).length > 0) {
                    const r2 = await fetch('/api/catalog/replicar/item-state', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            action: 'apply_catalog_articulo',
                            source_publicacion_id: sourcePublicacionId,
                            articulo_id: ctx.articulo.articulo_id,
                            campos,
                        }),
                    });
                    const d2 = await r2.json();
                    if (!r2.ok || !d2?.ok) throw new Error(d2?.error || 'Error actualizando Catálogo Maestro');
                    toast.success('Catálogo Maestro actualizado (origin: web → baja a Sheets)');
                }
            }

            // 3. Solo si el operador marcó explícitamente Publicación Origen MeLi
            if (alsoUpdateMeliOrigin) {
                const changes: Array<{ field: string; value: any; valueId?: string | null }> = [];
                if (meliSyncSku && sellerSku.trim()) changes.push({ field: 'sku', value: sellerSku.trim() });
                if (meliSyncGtin && gtin.trim() && !emptyGtinReason) changes.push({ field: 'gtin', value: gtin.trim() });
                if (meliSyncPics && pictures.length > 0) changes.push({ field: 'pictures', value: pictures });
                if (meliSyncAttrs) {
                    for (const a of attrOvList) {
                        changes.push({ field: `attr:${a.id}`, value: a.value_name, valueId: a.value_id || null });
                    }
                }
                if (changes.length > 0) {
                    const r3 = await fetch('/api/catalog/replicar/item-state', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            action: 'apply_source_meli',
                            source_publicacion_id: sourcePublicacionId,
                            changes,
                        }),
                    });
                    const d3 = await r3.json();
                    if (!r3.ok || !d3?.ok) throw new Error(d3?.error || 'Error actualizando origen en MeLi');
                    const failed = (d3.applied || []).filter((x: any) => !x.ok);
                    if (failed.length > 0) {
                        toast.warning(`Algunos campos no se actualizaron en MeLi origen: ${failed.map((f: any) => `${f.field} (${f.error})`).join('; ')}`);
                    } else {
                        toast.success('Publicación origen actualizada en MeLi');
                    }
                }
            }

            toast.success('Ajustes guardados para replicación');
            onSaved();
            onClose();
        } catch (err: any) {
            toast.error(err?.message || 'Error guardando cambios');
        } finally {
            setSaving(false);
        }
    }

    async function handlePostponeFromModal() {
        if (!sourcePublicacionId || !targetMarketplaceId) return;
        setSaving(true);
        try {
            const res = await fetch('/api/catalog/replicar/item-state', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    action: 'set_excluded',
                    target_marketplace_id: targetMarketplaceId,
                    publicacion_ids: [sourcePublicacionId],
                    excluded: true,
                    reason: ctx?.last_attempt?.error_code || 'Pospuesta durante revisión',
                }),
            });
            const data = await res.json();
            if (!res.ok || !data?.ok) throw new Error(data?.error || 'Error posponiendo');
            toast.success('Publicación movida a Pospuestas (reversible en cualquier momento)');
            onSaved();
            onClose();
        } catch (err: any) {
            toast.error(err?.message || 'Error');
        } finally {
            setSaving(false);
        }
    }

    const sp = ctx?.source_pub;
    const art = ctx?.articulo;
    const ga = ctx?.gtin_analysis;
    const perms = ctx?.editable_perms || {};
    const smallPicsCount = pictures.filter(u => sizes[u] && !strictMeliSizeOk(sizes[u])).length;

    return (
        <div className="fixed inset-0 z-50 bg-black/65 flex items-center justify-center p-4" onClick={onClose}>
            <div
                className="w-full max-w-5xl max-h-[92vh] bg-[var(--surface)] rounded-2xl border border-[var(--border)] flex flex-col shadow-2xl overflow-hidden"
                onClick={e => e.stopPropagation()}
            >
                {/* Header */}
                <div className="px-5 py-3.5 border-b border-[var(--border)] bg-[var(--surface-2)] flex items-center justify-between gap-3">
                    <div className="min-w-0">
                        <h3 className="text-sm font-bold uppercase tracking-wider text-[var(--text)] flex items-center gap-2">
                            <Sparkles className="w-4 h-4 text-[var(--accent)]" />
                            Revisar y Corregir para Replicación (Control del Operador)
                        </h3>
                        <p className="text-[11px] text-[var(--text-faint)] truncate">
                            Por defecto solo se guardan ajustes para la copia en destino; tu cuenta origen y Catálogo Maestro NO se tocan salvo aprobación explícita.
                        </p>
                    </div>
                    <button type="button" onClick={onClose} className="p-1.5 text-[var(--text-muted)] hover:text-[var(--text)]">
                        <X className="w-4 h-4" />
                    </button>
                </div>

                {/* Body */}
                <div className="flex-1 overflow-y-auto p-5 space-y-5 text-xs">
                    {loading ? (
                        <div className="py-16 text-center text-[var(--text-faint)]">
                            <RefreshCw className="w-6 h-6 animate-spin mx-auto mb-2 text-[var(--accent)]" />
                            Cargando datos reales de MeLi, Catálogo Maestro y taxonomía de categoría…
                        </div>
                    ) : error ? (
                        <div className="p-4 rounded-xl bg-[var(--err)]/10 border border-[var(--err)]/30 text-[var(--err)]">
                            {error}
                        </div>
                    ) : ctx && (
                        <>
                            {/* Contexto origen + último error */}
                            <div className="p-3.5 rounded-xl bg-[var(--surface-2)] border border-[var(--border)] space-y-2">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                    <div>
                                        <p className="font-bold text-sm text-[var(--text)]">{sp.titulo}</p>
                                        <div className="flex flex-wrap gap-1.5 mt-1 text-[10px] font-mono">
                                            <span className="px-1.5 py-0.5 rounded bg-[var(--surface)] border border-[var(--border)]">{sp.external_item_id}</span>
                                            <span className="px-1.5 py-0.5 rounded bg-[var(--surface)] border border-[var(--border)]">Cat: {sp.category_id || '—'}</span>
                                            {sp.sold_quantity > 0 && (
                                                <span className="px-1.5 py-0.5 rounded bg-[var(--warn)]/15 text-[var(--warn)] font-bold">
                                                    {sp.sold_quantity} ventas en origen
                                                </span>
                                            )}
                                            {sp.logistic_type === 'fulfillment' && (
                                                <span className="px-1.5 py-0.5 rounded bg-[var(--info)]/15 text-[var(--info)] font-bold">Full</span>
                                            )}
                                            {sp.is_catalog && (
                                                <span className="px-1.5 py-0.5 rounded bg-[var(--info)]/15 text-[var(--info)] font-bold">Catálogo MeLi</span>
                                            )}
                                            {art && (
                                                <span className="px-1.5 py-0.5 rounded bg-[var(--ok)]/15 text-[var(--ok)] font-bold">
                                                    Art: {art.articulo_id} (×{art.cantidad_requerida})
                                                </span>
                                            )}
                                        </div>
                                    </div>
                                    {ctx.meli_warning && (
                                        <span className="text-[10px] px-2 py-1 rounded bg-[var(--warn)]/15 text-[var(--warn)]">
                                            Modo BD: {ctx.meli_warning}
                                        </span>
                                    )}
                                </div>

                                {ctx.last_attempt && ['failed_validation', 'failed_error', 'failed_policy', 'optin_failed'].includes(ctx.last_attempt.status) && (
                                    <div className="p-2.5 rounded-lg bg-[var(--err)]/10 border border-[var(--err)]/30 text-[var(--err)] flex items-start gap-2">
                                        <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
                                        <div>
                                            <span className="font-bold uppercase text-[10px]">Último error ({ctx.last_attempt.error_code || ctx.last_attempt.status}): </span>
                                            <span>{ctx.last_attempt.error_message}</span>
                                        </div>
                                    </div>
                                )}
                            </div>

                            {/* SECCIÓN 1: Identificación + GTIN + Atributos */}
                            <div className="p-4 rounded-xl border border-[var(--border)] space-y-3">
                                <h4 className="font-bold uppercase tracking-wider text-[11px] text-[var(--text-muted)]">
                                    1. Identificación, GTIN y Atributos para Destino
                                </h4>

                                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                                    <label className="block">
                                        <span className="text-[10px] font-bold text-[var(--text-muted)]">SELLER_SKU destino (actual en origen: {sp.seller_sku || '—'})</span>
                                        <input
                                            type="text"
                                            value={sellerSku}
                                            onChange={e => setSellerSku(e.target.value)}
                                            placeholder="Ej. 2x 107336"
                                            className="mt-1 w-full px-2.5 py-1.5 border border-[var(--border)] rounded-lg bg-[var(--surface)] font-mono"
                                        />
                                    </label>

                                    <div className="grid grid-cols-2 gap-2">
                                        <label className="block">
                                            <span className="text-[10px] font-bold text-[var(--text-muted)]">Marca (BRAND)</span>
                                            <input
                                                type="text"
                                                value={brand}
                                                onChange={e => setBrand(e.target.value)}
                                                className="mt-1 w-full px-2.5 py-1.5 border border-[var(--border)] rounded-lg bg-[var(--surface)]"
                                            />
                                        </label>
                                        <label className="block">
                                            <span className="text-[10px] font-bold text-[var(--text-muted)]">Modelo (MODEL)</span>
                                            <input
                                                type="text"
                                                value={model}
                                                onChange={e => setModel(e.target.value)}
                                                className="mt-1 w-full px-2.5 py-1.5 border border-[var(--border)] rounded-lg bg-[var(--surface)] font-mono"
                                            />
                                        </label>
                                    </div>
                                </div>

                                {/* GTIN con sugerencias clicables — 0 cambios silenciosos */}
                                <div className="p-3 rounded-lg bg-[var(--surface-2)] border border-[var(--border)] space-y-2">
                                    <div className="flex flex-wrap items-center justify-between gap-2">
                                        <span className="font-bold text-[11px] text-[var(--text)]">Código Universal (GTIN / EAN / UPC)</span>
                                        <span className="text-[10px] font-mono text-[var(--text-faint)]">
                                            Origen MeLi: {ga?.pub_raw || '—'} · Artículos: {ga?.art_raw || '—'}
                                        </span>
                                    </div>

                                    {ga?.suggested_candidates?.length > 0 && (
                                        <div className="flex flex-wrap items-center gap-1.5">
                                            <span className="text-[10px] text-[var(--text-muted)]">Códigos numéricos detectados (clic para elegir):</span>
                                            {ga.suggested_candidates.map((cand: string) => (
                                                <button
                                                    key={cand}
                                                    type="button"
                                                    onClick={() => { setGtin(cand); setEmptyGtinReason(''); }}
                                                    className={cn(
                                                        'px-2 py-0.5 rounded font-mono text-[11px] border transition-all',
                                                        gtin.split(',').map(s => s.trim()).includes(cand)
                                                            ? 'bg-[var(--ok)]/15 text-[var(--ok)] border-[var(--ok)]/50 font-bold'
                                                            : 'bg-[var(--surface)] border-[var(--border)] hover:border-[var(--accent)]',
                                                    )}
                                                >
                                                    {cand}
                                                </button>
                                            ))}
                                            {ga.suggested_candidates.length > 1 && (
                                                <button
                                                    type="button"
                                                    onClick={() => { setGtin(ga.suggested_candidates.join(',')); setEmptyGtinReason(''); }}
                                                    className="px-2 py-0.5 rounded font-mono text-[10px] bg-[var(--info)]/10 text-[var(--info)] border border-[var(--info)]/30"
                                                >
                                                    Usar ambos ({ga.suggested_candidates.join(',')})
                                                </button>
                                            )}
                                        </div>
                                    )}

                                    <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                                        <label className="block">
                                            <span className="text-[10px] text-[var(--text-muted)]">GTIN aprobado para replicar (8–14 dígitos)</span>
                                            <input
                                                type="text"
                                                value={gtin}
                                                onChange={e => { setGtin(e.target.value); if (e.target.value) setEmptyGtinReason(''); }}
                                                placeholder="Ej. 660731074062"
                                                className="mt-1 w-full px-2.5 py-1.5 border border-[var(--border)] rounded-lg bg-[var(--surface)] font-mono"
                                            />
                                        </label>

                                        {ga?.caps?.has_empty_reason && (
                                            <label className="block">
                                                <span className="text-[10px] text-[var(--text-muted)]">
                                                    O motivo Sin GTIN ({ga.caps.gtin_required_for_brand ? `restringido para ${brand || 'esta marca'}` : 'admitido'})
                                                </span>
                                                <select
                                                    value={emptyGtinReason}
                                                    onChange={e => { setEmptyGtinReason(e.target.value); if (e.target.value) setGtin(''); }}
                                                    disabled={ga.caps.gtin_required_for_brand}
                                                    className="mt-1 w-full px-2.5 py-1.5 border border-[var(--border)] rounded-lg bg-[var(--surface)] disabled:opacity-50"
                                                >
                                                    <option value="">— Con GTIN normal —</option>
                                                    {(ga.caps.empty_reasons || []).map((r: any) => (
                                                        <option key={r.id} value={r.name}>{r.name}</option>
                                                    ))}
                                                </select>
                                            </label>
                                        )}
                                    </div>

                                    <div className="flex flex-wrap gap-4 pt-1">
                                        {ga?.caps?.supports_is_kit && (
                                            <label className="inline-flex items-center gap-1.5 cursor-pointer">
                                                <input type="checkbox" checked={isKit} onChange={e => setIsKit(e.target.checked)} />
                                                <span>Publicar como Kit (`IS_KIT`)</span>
                                            </label>
                                        )}
                                        <label className="inline-flex items-center gap-1.5 cursor-pointer">
                                            <input type="checkbox" checked={skipCatalog} onChange={e => setSkipCatalog(e.target.checked)} />
                                            <span>Omitir vínculo a Catálogo MeLi (solo Tradicional)</span>
                                        </label>
                                    </div>
                                </div>

                                {/* Atributos de lista cerrada inválidos/rechazados por MeLi */}
                                {Array.isArray(ctx.invalid_attributes) && ctx.invalid_attributes.length > 0 && (
                                    <div className="p-3 rounded-lg bg-[var(--warn)]/10 border border-[var(--warn)]/30 space-y-2">
                                        <p className="font-bold text-[11px] text-[var(--warn)] flex items-center gap-1.5">
                                            <AlertCircle className="w-3.5 h-3.5" />
                                            Atributos rechazados / obsoletos en taxonomía actual de MeLi ({sp.category_id})
                                        </p>
                                        {ctx.invalid_attributes.map((attr: any) => {
                                            const sel = attrSelections[attr.id];
                                            return (
                                                <div key={attr.id} className="grid grid-cols-1 md:grid-cols-2 gap-2 items-center bg-[var(--surface)] p-2 rounded border border-[var(--border)]">
                                                    <div>
                                                        <span className="font-bold">{attr.name}</span> <span className="font-mono text-[10px] text-[var(--text-faint)]">({attr.id})</span>
                                                        <p className="text-[10px] text-[var(--err)]">
                                                            Valor actual inválido: {attr.current_value_name || attr.current_value_id || '(rechazado por MeLi)'}
                                                        </p>
                                                    </div>
                                                    <select
                                                        value={sel?.value_id || ''}
                                                        onChange={e => {
                                                            const v = (attr.allowed_values || []).find((x: any) => String(x.id) === e.target.value);
                                                            setAttrSelections(prev => {
                                                                const next = { ...prev };
                                                                if (v) next[attr.id] = { value_id: String(v.id), value_name: String(v.name) };
                                                                else delete next[attr.id];
                                                                return next;
                                                            });
                                                        }}
                                                        className="px-2.5 py-1.5 border border-[var(--border)] rounded-lg bg-[var(--surface)]"
                                                    >
                                                        <option value="">— Selecciona valor oficial MeLi —</option>
                                                        {(attr.allowed_values || []).map((v: any) => (
                                                            <option key={v.id} value={v.id}>{v.name}</option>
                                                        ))}
                                                    </select>
                                                </div>
                                            );
                                        })}
                                    </div>
                                )}

                                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                                    <label className="block">
                                        <span className="text-[10px] text-[var(--text-muted)]">Título / family_name destino (opcional, máx 60 chars)</span>
                                        <input
                                            type="text"
                                            maxLength={60}
                                            value={familyName}
                                            onChange={e => setFamilyName(e.target.value)}
                                            placeholder="Vacío = política automática del lote"
                                            className="mt-1 w-full px-2.5 py-1.5 border border-[var(--border)] rounded-lg bg-[var(--surface)]"
                                        />
                                    </label>
                                    <label className="block">
                                        <span className="text-[10px] text-[var(--text-muted)]">Categoría destino override (actual: {sp.category_id || '—'})</span>
                                        <input
                                            type="text"
                                            value={categoryId}
                                            onChange={e => setCategoryId(e.target.value)}
                                            placeholder="Ej. MLM456124"
                                            className="mt-1 w-full px-2.5 py-1.5 border border-[var(--border)] rounded-lg bg-[var(--surface)] font-mono"
                                        />
                                    </label>
                                </div>
                            </div>

                            {/* SECCIÓN 2: Fotos y motores del fabricante */}
                            <div className="p-4 rounded-xl border border-[var(--border)] space-y-3">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                    <h4 className="font-bold uppercase tracking-wider text-[11px] text-[var(--text-muted)] flex items-center gap-1.5">
                                        <ImageIcon className="w-3.5 h-3.5" />
                                        2. Fotos ({pictures.length}) {smallPicsCount > 0 && <span className="text-[var(--err)]">· {smallPicsCount} menor(es) a 500×250</span>}
                                    </h4>
                                    {webFichaUrl && (
                                        <a href={webFichaUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-[11px] font-bold text-[var(--info)] hover:underline">
                                            <ExternalLink className="w-3 h-3" /> Ver ficha oficial fabricante
                                        </a>
                                    )}
                                </div>

                                {/* Motores existentes de extracción web */}
                                <div className="p-3 rounded-lg bg-[var(--surface-2)] border border-[var(--border)] space-y-2.5">
                                    <div className="flex flex-wrap items-center gap-2">
                                        {art && (
                                            <Btn
                                                size="sm"
                                                variant="ghost"
                                                onClick={extractFromWebAdapter}
                                                loading={loadingWebAdapter}
                                                icon={<Globe className="w-3.5 h-3.5 text-[var(--accent)]" />}
                                            >
                                                Buscar en web del fabricante ({art.marca || art.articulo_id})
                                            </Btn>
                                        )}
                                        <div className="flex-1 flex gap-1.5 min-w-[240px]">
                                            <input
                                                type="url"
                                                value={extractUrl}
                                                onChange={e => setExtractUrl(e.target.value)}
                                                placeholder="https://... URL del fabricante (Würth, Infra, etc.)"
                                                className="flex-1 px-2.5 py-1.5 border border-[var(--border)] rounded-lg bg-[var(--surface)]"
                                            />
                                            <Btn
                                                size="sm"
                                                variant="ghost"
                                                onClick={extractFromCustomUrl}
                                                loading={extractingUrl}
                                                icon={<Globe className="w-3.5 h-3.5" />}
                                            >
                                                Extraer URL
                                            </Btn>
                                        </div>
                                    </div>

                                    {/* Candidatas extraídas de la web para que el operador apruebe */}
                                    {candidateImages.length > 0 && (
                                        <div className="space-y-1.5 pt-1 border-t border-[var(--border)]">
                                            <p className="text-[10px] font-bold text-[var(--text-muted)]">Imágenes encontradas en la web del fabricante (clic para agregar a tu galería):</p>
                                            <div className="grid grid-cols-3 sm:grid-cols-6 gap-2">
                                                {candidateImages.map((c, ci) => {
                                                    const sz = sizes[c.url];
                                                    const ok = strictMeliSizeOk(sz);
                                                    const added = pictures.includes(c.url);
                                                    return (
                                                        <div key={ci} className="border border-[var(--border)] rounded-lg bg-[var(--surface)] overflow-hidden p-1 space-y-1">
                                                            <div className="relative aspect-square bg-white rounded overflow-hidden">
                                                                <img src={c.url} alt="" className="w-full h-full object-contain" />
                                                                {sz && (
                                                                    <span className={cn('absolute top-0.5 right-0.5 px-1 rounded text-[9px] font-bold text-white', ok ? 'bg-[var(--ok)]' : 'bg-[var(--err)]')}>
                                                                        {sz.w}×{sz.h}
                                                                    </span>
                                                                )}
                                                            </div>
                                                            <button
                                                                type="button"
                                                                onClick={() => addPicture(c.url)}
                                                                disabled={added}
                                                                className="w-full py-0.5 rounded text-[10px] font-bold bg-[var(--accent)]/15 text-[var(--accent)] disabled:opacity-40"
                                                            >
                                                                {added ? 'Ya agregada' : '+ Agregar'}
                                                            </button>
                                                        </div>
                                                    );
                                                })}
                                            </div>
                                        </div>
                                    )}
                                </div>

                                {/* Galería actual seleccionada para replicar */}
                                <div className="grid grid-cols-3 sm:grid-cols-6 gap-2.5">
                                    {pictures.map((u, idx) => {
                                        const sz = sizes[u];
                                        const ok = sz ? strictMeliSizeOk(sz) : null;
                                        return (
                                            <div key={idx} className="relative aspect-square rounded-lg border border-[var(--border)] overflow-hidden group bg-white">
                                                <img src={u} alt="" className="w-full h-full object-contain" />
                                                <span className="absolute top-1 left-1 bg-black/65 text-white text-[9px] font-bold px-1 rounded">#{idx + 1}</span>
                                                {sz && (
                                                    <span className={cn('absolute top-1 right-1 text-[9px] font-bold px-1 rounded text-white', ok ? 'bg-[var(--ok)]/90' : 'bg-[var(--err)]/90')}>
                                                        {ok ? `✓ ${sz.w}×${sz.h}` : `✗ ${sz.w}×${sz.h}`}
                                                    </span>
                                                )}
                                                {sz && !ok && (
                                                    <button
                                                        type="button"
                                                        onClick={() => manualUpscale(u)}
                                                        disabled={upscaling[u]}
                                                        className="absolute bottom-7 left-1 px-1.5 py-0.5 text-[9px] font-bold bg-[var(--accent)] text-white rounded"
                                                    >
                                                        {upscaling[u] ? '…' : <><Wand2 className="w-2.5 h-2.5 inline mr-0.5" />Agrandar</>}
                                                    </button>
                                                )}
                                                <div className="absolute bottom-1 right-1 flex gap-0.5 opacity-90">
                                                    <button type="button" onClick={() => movePicture(idx, -1)} disabled={idx === 0} className="p-1 bg-black/65 text-white rounded disabled:opacity-30"><ArrowUp className="w-2.5 h-2.5" /></button>
                                                    <button type="button" onClick={() => movePicture(idx, 1)} disabled={idx === pictures.length - 1} className="p-1 bg-black/65 text-white rounded disabled:opacity-30"><ArrowDown className="w-2.5 h-2.5" /></button>
                                                    <button type="button" onClick={() => removePicture(idx)} className="p-1 bg-[var(--err)] text-white rounded"><Trash2 className="w-2.5 h-2.5" /></button>
                                                </div>
                                            </div>
                                        );
                                    })}
                                </div>

                                <div className="flex flex-wrap gap-2">
                                    <input ref={fileInputRef} type="file" accept="image/*" multiple className="hidden" onChange={e => { handleFiles(e.target.files); e.target.value = ''; }} />
                                    <Btn size="sm" variant="ghost" onClick={() => fileInputRef.current?.click()} loading={uploading} icon={<Upload className="w-3.5 h-3.5" />}>
                                        Subir archivo
                                    </Btn>
                                    <input
                                        type="url"
                                        value={newPicUrl}
                                        onChange={e => setNewPicUrl(e.target.value)}
                                        placeholder="Pegar URL directa https://..."
                                        className="flex-1 px-2.5 py-1 border border-[var(--border)] rounded-lg bg-[var(--surface)]"
                                    />
                                    <Btn size="sm" variant="ghost" onClick={() => { addPicture(newPicUrl); setNewPicUrl(''); }} icon={<Plus className="w-3.5 h-3.5" />}>
                                        Agregar URL
                                    </Btn>
                                </div>
                            </div>

                            {/* SECCIÓN 3: Ámbitos explícitos de guardado */}
                            <div className="p-4 rounded-xl border border-[var(--border)] bg-[var(--surface-2)]/60 space-y-2.5">
                                <h4 className="font-bold uppercase tracking-wider text-[11px] text-[var(--text-muted)]">
                                    3. Dónde aplicar tus cambios (control explícito)
                                </h4>
                                <p className="text-[11px] text-[var(--ok)] font-semibold flex items-center gap-1.5">
                                    <CheckCircle2 className="w-3.5 h-3.5" />
                                    Ámbito 1 (Siempre): Guardar ajustes solo para la replicación hacia esta cuenta destino (no altera origen ni catálogo).
                                </p>

                                {art && (
                                    <div className="p-2.5 rounded-lg border border-[var(--border)] bg-[var(--surface)] space-y-1.5">
                                        <label className="inline-flex items-center gap-2 font-bold cursor-pointer">
                                            <input type="checkbox" checked={alsoUpdateCatalog} onChange={e => setAlsoUpdateCatalog(e.target.checked)} />
                                            <span>Ámbito 2 (Opcional): También actualizar Catálogo Maestro (`{art.articulo_id}`) — escribe `origin=&apos;web&apos;` y baja a Sheets</span>
                                        </label>
                                        {alsoUpdateCatalog && (
                                            <div className="pl-6 flex flex-wrap gap-4 text-[11px]">
                                                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                                                    <input type="checkbox" checked={catalogSyncGtin} onChange={e => setCatalogSyncGtin(e.target.checked)} disabled={!gtin.trim()} />
                                                    <span>`codigo_universal`: {art.codigo_universal || '—'} → <strong>{gtin || '—'}</strong></span>
                                                </label>
                                                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                                                    <input type="checkbox" checked={catalogSyncPics} onChange={e => setCatalogSyncPics(e.target.checked)} />
                                                    <span>`imagenes` ({pictures.length} fotos)</span>
                                                </label>
                                            </div>
                                        )}
                                    </div>
                                )}

                                <div className="p-2.5 rounded-lg border border-[var(--border)] bg-[var(--surface)] space-y-1.5">
                                    <label className="inline-flex items-center gap-2 font-bold cursor-pointer">
                                        <input type="checkbox" checked={alsoUpdateMeliOrigin} onChange={e => setAlsoUpdateMeliOrigin(e.target.checked)} />
                                        <span>
                                            Ámbito 3 (Opcional): También actualizar publicación origen en MeLi ({sp.external_item_id})
                                            {sp.sold_quantity > 0 && <span className="text-[var(--warn)] ml-1">(¡Tiene {sp.sold_quantity} ventas!)</span>}
                                        </span>
                                    </label>
                                    {alsoUpdateMeliOrigin && (
                                        <div className="pl-6 space-y-1.5 text-[11px]">
                                            <div className="flex flex-wrap gap-4">
                                                <label className="inline-flex items-center gap-1.5">
                                                    <input type="checkbox" checked={meliSyncSku} onChange={e => setMeliSyncSku(e.target.checked)} disabled={!perms.sku?.ok} />
                                                    <span>SKU ({perms.sku?.ok ? 'editable' : perms.sku?.reason})</span>
                                                </label>
                                                <label className="inline-flex items-center gap-1.5">
                                                    <input type="checkbox" checked={meliSyncGtin} onChange={e => setMeliSyncGtin(e.target.checked)} disabled={!perms.gtin?.ok || !gtin.trim()} />
                                                    <span>GTIN ({perms.gtin?.ok ? 'editable' : perms.gtin?.reason})</span>
                                                </label>
                                                <label className="inline-flex items-center gap-1.5">
                                                    <input type="checkbox" checked={meliSyncPics} onChange={e => setMeliSyncPics(e.target.checked)} disabled={!perms.pictures?.ok} />
                                                    <span>Fotos ({perms.pictures?.ok ? 'editable' : perms.pictures?.reason})</span>
                                                </label>
                                                {Object.keys(attrSelections).length > 0 && (
                                                    <label className="inline-flex items-center gap-1.5">
                                                        <input type="checkbox" checked={meliSyncAttrs} onChange={e => setMeliSyncAttrs(e.target.checked)} disabled={sp.is_catalog} />
                                                        <span>Atributos corregidos ({Object.keys(attrSelections).join(', ')})</span>
                                                    </label>
                                                )}
                                            </div>
                                            {!perms.title?.ok && (
                                                <p className="text-[10px] text-[var(--text-faint)] flex items-center gap-1">
                                                    <Lock className="w-3 h-3" /> Título en origen bloqueado por MeLi: {perms.title?.reason}
                                                </p>
                                            )}
                                        </div>
                                    )}
                                </div>
                            </div>
                        </>
                    )}
                </div>

                {/* Footer */}
                <div className="px-5 py-3.5 border-t border-[var(--border)] bg-[var(--surface-2)] flex flex-wrap items-center justify-between gap-2">
                    <Btn
                        variant="ghost"
                        onClick={handlePostponeFromModal}
                        disabled={loading || saving}
                        icon={<PauseCircle className="w-4 h-4 text-[var(--warn)]" />}
                    >
                        Posponer (Ocultar de cola)
                    </Btn>
                    <div className="flex gap-2">
                        <Btn variant="ghost" onClick={onClose}>Cancelar</Btn>
                        <Btn
                            onClick={handleSaveAll}
                            loading={saving}
                            disabled={loading}
                            icon={<Save className="w-4 h-4" />}
                        >
                            Guardar ajustes aprobados
                        </Btn>
                    </div>
                </div>
            </div>
        </div>
    );
}
