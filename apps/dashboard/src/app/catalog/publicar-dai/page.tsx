"use client";

import React, { useState, useEffect, useRef } from 'react';
import { supabase } from '@/lib/supabase';
import { PageHeader } from '@/components/ui/PageHeader';
import { Card } from '@/components/ui/Card';
import { Btn } from '@/components/ui/Btn';
import { Page } from '@/components/ui/Page';
import {
    Search,
    CheckCircle2,
    ExternalLink,
    Layers,
    Square,
    ArrowRight,
    Send,
    X,
    RefreshCw,
    AlertCircle,
    Warehouse,
    SlidersHorizontal,
} from 'lucide-react';
import Link from 'next/link';
import { PublishPanel, PublishResultItem } from '@/components/publish-panel';
import { resolvePublishableImageUrls } from '@/lib/image-utils';

interface FilaDai {
    sku_proveedor: string;
    descripcion: string;
    valor: number;
    codigo_barra: string;
    codigo_sat?: string | null;
    ficha_articulo_id: string | null;
    catalogo_articulo_id?: string | null;
    en_catalogo?: boolean;
    stock_bodega?: number;
}

interface SelectedSku {
    sku: string;
    descripcion: string;
    articulo_id: string | null;
}

interface LoteProgress {
    running: boolean;
    mode: 'prepare' | 'preflight' | 'editor';
    total: number;
    procesados: number;
    exitosos: number;
    errores: number;
    encolados: number;
    actual: string | null;
    cancelado: boolean;
    readyArticuloIds: string[];
}

interface PublishJob {
    id: string;
    sku?: string | null;
    status: string;
    payload: any;
    attempts: number;
    error_log: string | null;
    created_at: string;
    processed_at: string | null;
}

interface QueueCounts {
    pending: number;
    processing: number;
    completed: number;
    failed: number;
}

interface StorePriceBreakdown {
    sale_price: number | null;
    base_price: number | null;
    rule_name: string | null;
    margen_pct: number | null;
    comision_pct: number | null;
    envio_fijo: number | null;
    status: string;
    error?: string;
}

interface PreflightRow {
    articulo_id: string;
    sku: string;
    nombre: string;
    marca: string;
    codigo_sat: string | null;
    category_id: string | null;
    category_name: string | null;
    imagenes_count: number;
    compats_count: number;
    stock_bodega: number;
    stock_calculado: number;
    stock_modo: string;
    dias_preparacion?: number;
    duplicados_por_tienda?: Record<string, { level: 'free' | 'warning' | 'exact'; summary?: string; matches?: Array<{ external_item_id?: string }> }>;
    tiene_duplicado_exacto?: boolean;
    costo_base: number | null;
    precio_sugerido: number | null;
    precios_por_tienda: Record<string, StorePriceBreakdown>;
    error?: string;
}

interface EditorSkuStatus {
    state: 'published' | 'partial' | 'error';
    okCount: number;
    totalCount: number;
    itemIds: string[];
}
interface UnitPublishTarget {
    articulo_id: string;
    ficha_id?: string;
    sku: string;
    nombre: string;
    codigo_universal?: string;
    imagenes?: string[];
}

export default function PublicarDaiPage() {
    const [accounts, setAccounts] = useState<{ id: string; account_name: string }[]>([]);
    const [selectedAccounts, setSelectedAccounts] = useState<string[]>([]);

    const [filas, setFilas] = useState<FilaDai[]>([]);
    const [totalDisponible, setTotalDisponible] = useState<number | null>(null);
    const [page, setPage] = useState(1);
    const [hasMore, setHasMore] = useState(false);
    const [busqueda, setBusqueda] = useState('');
    const [soloSinFicha, setSoloSinFicha] = useState(false);
    const [enBodega, setEnBodega] = useState(false);
    const [enCatalogo, setEnCatalogo] = useState(false);
    const [minCosto, setMinCosto] = useState('');
    const [conEan, setConEan] = useState(false);
    const [conSat, setConSat] = useState(false);

    // Opciones explícitas de publicación (sin caja negra)
    const [listingType, setListingType] = useState<'gold_special' | 'gold_pro'>('gold_special');
    const [autoSearchCatalog, setAutoSearchCatalog] = useState(false);
    const [publishPaused, setPublishPaused] = useState(false);
    const [warrantyTime, setWarrantyTime] = useState<'1 mes' | '3 meses' | '6 meses' | '12 meses' | 'Sin garantía'>('1 mes');
    const [editorQueue, setEditorQueue] = useState<UnitPublishTarget[]>([]);
    const [editorIndex, setEditorIndex] = useState(0);
    const [editorBusy, setEditorBusy] = useState(false);
    const [editorOmittedSkus, setEditorOmittedSkus] = useState<string[]>([]);
    const [editorStatus, setEditorStatus] = useState<Record<string, EditorSkuStatus>>({});

    const [loading, setLoading] = useState(false);
    const [preparando, setPreparando] = useState<string | null>(null);
    const [publicandoSku, setPublicandoSku] = useState<string | null>(null);
    const [resultado, setResultado] = useState<Record<string, any>>({});
    const [publishMsg, setPublishMsg] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [proveedor, setProveedor] = useState('DAI Autopartes');

    // Selección persistente entre búsquedas y páginas
    const [seleccionados, setSeleccionados] = useState<Record<string, SelectedSku>>({});
    const [incluir360, setIncluir360] = useState(true);
    const [lote, setLote] = useState<LoteProgress>({
        running: false,
        mode: 'preflight',
        total: 0,
        procesados: 0,
        exitosos: 0,
        errores: 0,
        encolados: 0,
        actual: null,
        cancelado: false,
        readyArticuloIds: [],
    });
    const cancelRef = useRef(false);

    // Pre-vuelo editable antes de confirmar envío a MeLi
    const [preflightLoading, setPreflightLoading] = useState(false);
    const [preflightRows, setPreflightRows] = useState<PreflightRow[] | null>(null);
    const [editedPrices, setEditedPrices] = useState<Record<string, string>>({});
    const [editedStocks, setEditedStocks] = useState<Record<string, string>>({});
    const [editedPrepDays, setEditedPrepDays] = useState<Record<string, string>>({});
    const [confirmingPublish, setConfirmingPublish] = useState(false);
    const [clearSelectionAfterConfirm, setClearSelectionAfterConfirm] = useState(true);

    // Cola y publicaciones existentes
    const [publicados, setPublicados] = useState<Record<string, string[]>>({});
    const [publicadosDetalle, setPublicadosDetalle] = useState<
        Record<string, Array<{ id: string; external_item_id: string; marketplace_id?: string }>>
    >({});
    const [eliminandoPubId, setEliminandoPubId] = useState<string | null>(null);
    const [queueJobs, setQueueJobs] = useState<PublishJob[]>([]);
    const [queueCounts, setQueueCounts] = useState<QueueCounts>({
        pending: 0,
        processing: 0,
        completed: 0,
        failed: 0,
    });
    const [loadingQueue, setLoadingQueue] = useState(false);

    useEffect(() => {
        const sp = new URLSearchParams(window.location.search);
        const p = sp.get('proveedor') || 'DAI Autopartes';
        setProveedor(p);

        supabase
            .from('marketplace_configs')
            .select('id, account_name')
            .eq('is_active', true)
            .then(({ data }) => {
                if (data?.length) {
                    setAccounts(data);
                    setSelectedAccounts([data[0].id]);
                }
            });

        cargar('', p, undefined, 1);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    function mktShortName(id?: string): string {
        if (!id) return '';
        const found = accounts.find((a) => a.id === id);
        if (!found) return '';
        return found.account_name.split('(')[0].trim();
    }

    async function cargarCola(acctIds: string[] = selectedAccounts, list: FilaDai[] = filas) {
        if (!acctIds || acctIds.length === 0) return;
        setLoadingQueue(true);
        try {
            const artIds = Array.from(
                new Set(
                    list
                        .map((f) => resultado[f.sku_proveedor]?.articulo_id || f.ficha_articulo_id || f.catalogo_articulo_id)
                        .filter(Boolean) as string[],
                ),
            ).slice(0, 50);

            const qs = new URLSearchParams({ account_ids: acctIds.join(',') });
            if (artIds.length > 0) qs.set('articulo_ids', artIds.join(','));

            const res = await fetch(`/api/publish/batch?${qs.toString()}`);
            const d = await res.json();
            if (d.ok) {
                setQueueJobs(d.jobs || []);
                if (d.counts) setQueueCounts(d.counts);
                if (d.publicados) setPublicados(d.publicados);
                if (d.publicados_detalle) setPublicadosDetalle(d.publicados_detalle);
            }
        } catch {
            // No bloquear la pantalla si falla refresco de cola
        } finally {
            setLoadingQueue(false);
        }
    }

    async function limpiarHistorialCola() {
        setLoadingQueue(true);
        try {
            await fetch('/api/publish/batch', { method: 'DELETE' });
            await cargarCola(selectedAccounts, filas);
        } catch {
            // Ignorar error de red transitorio
        } finally {
            setLoadingQueue(false);
        }
    }

    useEffect(() => {
        if (selectedAccounts.length === 0) return;
        cargarCola(selectedAccounts, filas);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [selectedAccounts, filas]);

    async function cargar(
        term: string,
        prov: string = proveedor,
        overrides?: {
            soloSinFicha?: boolean;
            enBodega?: boolean;
            enCatalogo?: boolean;
            minCosto?: string;
            conEan?: boolean;
            conSat?: boolean;
        },
        targetPage: number = 1,
    ) {
        setLoading(true);
        setError(null);
        const effSoloSin = overrides?.soloSinFicha ?? soloSinFicha;
        const effEnBodega = overrides?.enBodega ?? enBodega;
        const effEnCatalogo = overrides?.enCatalogo ?? enCatalogo;
        const effMinCosto = overrides?.minCosto ?? minCosto;
        const effConEan = overrides?.conEan ?? conEan;
        const effConSat = overrides?.conSat ?? conSat;
        const cleanPage = Math.max(1, targetPage);
        try {
            const qs = new URLSearchParams({
                proveedor: prov,
                busqueda: term,
                page: String(cleanPage),
                limit: '100',
            });
            if (effSoloSin) qs.set('solo_sin_ficha', '1');
            if (effEnBodega) qs.set('en_bodega', '1');
            if (effEnCatalogo) qs.set('en_catalogo', '1');
            if (effMinCosto.trim() !== '') qs.set('min_costo', effMinCosto.trim());
            if (effConEan) qs.set('con_ean', '1');
            if (effConSat) qs.set('con_sat', '1');

            const r = await fetch(`/api/dai/skus?${qs.toString()}`);
            const d = await r.json();
            if (!d.ok) throw new Error(d.error);
            const list = (d.filas as FilaDai[]) || [];
            setFilas(list);
            setPage(cleanPage);
            setHasMore(Boolean(d.has_more));
            setTotalDisponible(typeof d.total === 'number' ? d.total : null);

            // Actualizar articulo_id de SKUs seleccionados si aparecen en esta vista (SIN borrar selecciones previas)
            setSeleccionados((prev) => {
                let changed = false;
                const next = { ...prev };
                for (const f of list) {
                    const resolvedId = f.ficha_articulo_id || null;
                    if (next[f.sku_proveedor] && resolvedId && next[f.sku_proveedor].articulo_id !== resolvedId) {
                        next[f.sku_proveedor] = { ...next[f.sku_proveedor], articulo_id: resolvedId };
                        changed = true;
                    }
                }
                return changed ? next : prev;
            });
        } catch (e: any) {
            setError(e.message);
        } finally {
            setLoading(false);
        }
    }

    async function prepararSkuInterno(sku: string): Promise<{ ok: boolean; articulo_id: string | null; merged: any }> {
        const rp = await fetch('/api/dai/preparar', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ sku, proveedor }),
        });
        const dp = await rp.json();
        let merged = dp;
        if (dp.ok && dp.articulo_id && !dp.alias_error) {
            setFilas((prev) =>
                prev.map((x) =>
                    x.sku_proveedor === sku
                        ? { ...x, ficha_articulo_id: dp.articulo_id, catalogo_articulo_id: dp.articulo_id, en_catalogo: true }
                        : x,
                ),
            );
            setSeleccionados((prev) =>
                prev[sku] ? { ...prev, [sku]: { ...prev[sku], articulo_id: dp.articulo_id } } : prev,
            );
            if (incluir360 && proveedor === 'DAI Autopartes' && dp.w360) {
                try {
                    const r360 = await fetch('/api/dai/capturar-360', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ codigo: sku, articulo_id: dp.articulo_id }),
                    });
                    const d360 = await r360.json();
                    merged = { ...dp, capturadas360: d360.capturadas, frames360: d360.frames_disponibles };
                } catch {
                    /* no abortar lote si falla 360 opcional */
                }
            }
            return { ok: true, articulo_id: dp.articulo_id, merged };
        }
        if (dp.ok && dp.articulo_id) {
            setFilas((prev) =>
                prev.map((x) =>
                    x.sku_proveedor === sku
                        ? { ...x, ficha_articulo_id: dp.articulo_id, catalogo_articulo_id: dp.articulo_id, en_catalogo: true }
                        : x,
                ),
            );
            merged = { ...dp, ok: false, error: `Error al vincular alias: ${dp.alias_error}` };
        }
        return { ok: false, articulo_id: null, merged };
    }

    async function preparar(sku: string) {
        setPreparando(sku);
        setError(null);
        try {
            const r = await fetch('/api/dai/preparar', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ sku, proveedor }),
            });
            const d = await r.json();
            setResultado((prev) => ({ ...prev, [sku]: d }));
            if (d.ok && d.articulo_id) {
                setFilas((prev) =>
                    prev.map((x) =>
                        x.sku_proveedor === sku
                            ? { ...x, ficha_articulo_id: d.articulo_id, catalogo_articulo_id: d.articulo_id, en_catalogo: true }
                            : x,
                    ),
                );
                setSeleccionados((prev) =>
                    prev[sku] ? { ...prev, [sku]: { ...prev[sku], articulo_id: d.articulo_id } } : prev,
                );
            }
            if (d.alias_error) setError(`Error al vincular el alias: ${d.alias_error}`);
        } catch (e: any) {
            setError(e.message);
        } finally {
            setPreparando(null);
        }
    }

    async function cargarPreflightParaItems(readyList: Array<{ articulo_id: string; sku: string }>) {
        if (readyList.length === 0) return;
        setPreflightLoading(true);
        setError(null);
        try {
            const allRows: PreflightRow[] = [];
            const CHUNK = 50;
            for (let i = 0; i < readyList.length; i += CHUNK) {
                const slice = readyList.slice(i, i + CHUNK);
                const res = await fetch('/api/publish/preflight', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        items: slice.map((x) => ({ articulo_id: x.articulo_id, sku: x.sku, proveedor })),
                        marketplace_ids: selectedAccounts,
                        listing_type_id: listingType,
                    }),
                });
                const d = await res.json();
                if (!res.ok || !d.ok) {
                    throw new Error(d?.error || `Error en pre-vuelo HTTP ${res.status}`);
                }
                allRows.push(...(d.rows || []));
            }
            const nextPrices: Record<string, string> = {};
            const nextStocks: Record<string, string> = {};
            const nextPrepDays: Record<string, string> = {};
            for (const row of allRows) {
                nextPrices[row.articulo_id] = row.precio_sugerido != null ? Number(row.precio_sugerido).toFixed(2) : '';
                nextStocks[row.articulo_id] = '';
                nextPrepDays[row.articulo_id] = '';
            }
            setEditedPrices(nextPrices);
            setEditedStocks(nextStocks);
            setEditedPrepDays(nextPrepDays);
            setPreflightRows(allRows);
        } catch (e: any) {
            setError(e?.message || 'No se pudo cargar el pre-vuelo');
        } finally {
            setPreflightLoading(false);
        }
    }

    async function ejecutarLote(mode: 'prepare' | 'preflight' | 'editor') {
        const items = Object.values(seleccionados);
        if (items.length === 0 || lote.running || preflightLoading) return;
        if ((mode === 'preflight' || mode === 'editor') && selectedAccounts.length === 0) {
            setError('Selecciona al menos una tienda de destino MeLi antes de publicar.');
            return;
        }

        cancelRef.current = false;
        setError(null);
        setPublishMsg(null);
        setPreflightRows(null);
        setLote({
            running: true,
            mode,
            total: items.length,
            procesados: 0,
            exitosos: 0,
            errores: 0,
            encolados: 0,
            actual: items[0].sku,
            cancelado: false,
            readyArticuloIds: [],
        });

        let okCount = 0;
        let errCount = 0;
        let doneCount = 0;
        const readyIds: string[] = [];
        const readyItems: Array<{ articulo_id: string; sku: string; fallbackNombre?: string }> = [];
        const failedSkus: string[] = [];

        for (const item of items) {
            if (cancelRef.current) break;
            setLote({
                running: true,
                mode,
                total: items.length,
                procesados: doneCount,
                exitosos: okCount,
                errores: errCount,
                encolados: 0,
                actual: item.sku,
                cancelado: false,
                readyArticuloIds: readyIds,
            });
            try {
                // En modo preflight/editor: si ya tiene ficha vinculada, no re-preparamos innecesariamente
                const existingArtId = artIdDe(item.sku) || item.articulo_id;
                if ((mode === 'preflight' || mode === 'editor') && existingArtId) {
                    readyIds.push(existingArtId);
                    readyItems.push({ articulo_id: existingArtId, sku: item.sku, fallbackNombre: item.descripcion });
                    okCount++;
                } else {
                    const prep = await prepararSkuInterno(item.sku);
                    setResultado((prev) => ({ ...prev, [item.sku]: prep.merged }));
                    if (prep.ok && prep.articulo_id) {
                        readyIds.push(prep.articulo_id);
                        readyItems.push({ articulo_id: prep.articulo_id, sku: item.sku, fallbackNombre: item.descripcion });
                        okCount++;
                    } else {
                        errCount++;
                        failedSkus.push(item.sku);
                    }
                }
            } catch (e: any) {
                errCount++;
                failedSkus.push(item.sku);
                setResultado((prev) => ({ ...prev, [item.sku]: { ok: false, error: e?.message || 'Error de red' } }));
            }
            doneCount++;
        }

        setLote({
            running: false,
            mode,
            total: items.length,
            procesados: doneCount,
            exitosos: okCount,
            errores: errCount,
            encolados: 0,
            actual: null,
            cancelado: cancelRef.current,
            readyArticuloIds: readyIds,
        });

        if (mode === 'preflight' && !cancelRef.current && readyItems.length > 0) {
            setClearSelectionAfterConfirm(true);
            await cargarPreflightParaItems(readyItems);
        } else if (mode === 'editor' && !cancelRef.current) {
            if (readyItems.length > 0) {
                await abrirEditorParaItems(readyItems, failedSkus);
            } else {
                setError('No se pudo preparar ningún SKU para abrir el editor.');
            }
        }
    }

    async function revisarPreparadosAhora(targetMode: 'preflight' | 'editor' = 'editor') {
        if (selectedAccounts.length === 0) {
            setError('Selecciona al menos una tienda de destino MeLi.');
            return;
        }
        const pairs = Object.values(seleccionados)
            .map((s) => ({ articulo_id: artIdDe(s.sku) || s.articulo_id || '', sku: s.sku, fallbackNombre: s.descripcion }))
            .filter((x) => Boolean(x.articulo_id));
        const finalList =
            pairs.length > 0
                ? pairs
                : lote.readyArticuloIds.map((id) => ({ articulo_id: id, sku: id }));
        if (finalList.length === 0) return;
        if (targetMode === 'editor') {
            await abrirEditorParaItems(finalList);
        } else {
            setClearSelectionAfterConfirm(true);
            await cargarPreflightParaItems(finalList);
        }
    }

    async function abrirEditorParaItems(
        readyList: Array<{ articulo_id: string; sku: string; fallbackNombre?: string }>,
        omittedSkus: string[] = [],
    ) {
        // Deduplicar preservando orden de selección
        const seen = new Set<string>();
        const deduped: Array<{ articulo_id: string; sku: string; fallbackNombre?: string }> = [];
        for (const item of readyList) {
            if (!item.articulo_id || seen.has(item.articulo_id)) continue;
            seen.add(item.articulo_id);
            deduped.push(item);
        }
        if (deduped.length === 0) return;

        const artMap = new Map<string, { nombre?: string; codigo_universal?: string | null; url_imagen?: string | null; imagenes?: any }>();
        const fichaMap = new Map<string, string>();
        const CHUNK = 50;

        for (let i = 0; i < deduped.length; i += CHUNK) {
            const ids = deduped.slice(i, i + CHUNK).map((x) => x.articulo_id);
            const [{ data: arts }, { data: fichas }] = await Promise.all([
                supabase
                    .from('articulos')
                    .select('articulo_id, nombre, codigo_universal, url_imagen, imagenes')
                    .in('articulo_id', ids),
                supabase
                    .from('fichas_tecnicas')
                    .select('id, articulo_id, updated_at')
                    .in('articulo_id', ids)
                    .order('updated_at', { ascending: false }),
            ]);
            for (const a of arts || []) {
                artMap.set(String(a.articulo_id), a);
            }
            // Dedup: conservar solo la primera ficha (más reciente por updated_at DESC)
            for (const fi of fichas || []) {
                const key = String(fi.articulo_id);
                if (!fichaMap.has(key) && fi.id) {
                    fichaMap.set(key, String(fi.id));
                }
            }
        }

        const targets: UnitPublishTarget[] = deduped.map((item) => {
            const art = artMap.get(item.articulo_id);
            const rawImgs: Array<string | null | undefined> = [
                art?.url_imagen,
                ...(Array.isArray(art?.imagenes) ? art.imagenes : []),
            ];
            const latestFichaId = fichaMap.get(item.articulo_id);
            return {
                articulo_id: item.articulo_id,
                ...(latestFichaId ? { ficha_id: latestFichaId } : {}),
                sku: item.sku,
                nombre: art?.nombre || item.fallbackNombre || item.sku,
                codigo_universal: art?.codigo_universal || undefined,
                imagenes: resolvePublishableImageUrls(rawImgs),
            };
        });

        setEditorStatus({});
        setEditorBusy(false);
        setEditorOmittedSkus(omittedSkus);
        setEditorIndex(0);
        setEditorQueue(targets);
    }

    async function abrirPublishPanelCompleto(targetArtId: string, sku: string, fallbackNombre?: string) {
        await abrirEditorParaItems([{ articulo_id: targetArtId, sku, fallbackNombre }]);
    }

    function handleEditorPublished(target: UnitPublishTarget, results: PublishResultItem[]) {
        const okResults = results.filter((r) => r.ok);
        const okCount = okResults.length;
        const totalCount = results.length;
        const state: EditorSkuStatus['state'] =
            totalCount > 0 && okCount === totalCount ? 'published' : okCount > 0 ? 'partial' : 'error';
        const itemIds = okResults.map((r) => r.item_id).filter((x): x is string => Boolean(x));

        setEditorStatus((prev) => ({
            ...prev,
            [target.articulo_id]: { state, okCount, totalCount, itemIds },
        }));

        if (state === 'published') {
            setSeleccionados((prev) => {
                if (!prev[target.sku]) return prev;
                const next = { ...prev };
                delete next[target.sku];
                return next;
            });
        }
        cargarCola(selectedAccounts, filas);
    }

    function cerrarEditor() {
        if (editorBusy) return;
        setEditorQueue([]);
        setEditorIndex(0);
        setEditorOmittedSkus([]);
        cargarCola(selectedAccounts, filas);
    }

    async function publicarUno(sku: string, existingCatId: string | null) {
        if (selectedAccounts.length === 0) {
            setError('Selecciona al menos una tienda de destino MeLi antes de publicar.');
            return;
        }
        setPublicandoSku(sku);
        setError(null);
        try {
            let targetArtId = artIdDe(sku);
            if (!targetArtId) {
                // Aunque exista en catálogo sin alias, preparar vincula alias, costo y ficha DAI antes de abrir PublishPanel
                const prep = await prepararSkuInterno(sku);
                setResultado((prev) => ({ ...prev, [sku]: prep.merged }));
                if (prep.ok && prep.articulo_id) {
                    targetArtId = prep.articulo_id;
                } else {
                    targetArtId = existingCatId;
                }
            }
            if (!targetArtId) {
                setError(`No se pudo preparar el SKU ${sku} para publicar.`);
                return;
            }
            await abrirPublishPanelCompleto(targetArtId, sku);
        } finally {
            setPublicandoSku(null);
        }
    }

    async function confirmarPublicacionPreflight() {
        if (!preflightRows || preflightRows.length === 0) return;
        if (selectedAccounts.length === 0) {
            setError('Selecciona al menos una tienda de destino MeLi.');
            return;
        }

        const validRows = preflightRows.filter((r) => !r.error);
        if (validRows.length === 0) {
            setError('No hay artículos válidos en el pre-vuelo para publicar.');
            return;
        }

        setConfirmingPublish(true);
        setError(null);
        setPublishMsg(null);
        try {
            const itemsToEnqueue: any[] = [];
            for (const row of validRows) {
                const rawPrice = (editedPrices[row.articulo_id] ?? '').trim();
                const numPrice = rawPrice !== '' ? Number(rawPrice) : NaN;
                const changedFromSuggested =
                    row.precio_sugerido == null
                        ? (!isNaN(numPrice) && numPrice > 0)
                        : (!isNaN(numPrice) && numPrice > 0 && Math.abs(numPrice - row.precio_sugerido) >= 0.01);

                const rawStock = (editedStocks[row.articulo_id] ?? '').trim();
                const numStock = rawStock !== '' ? Number(rawStock) : NaN;
                const hasStockOverride = rawStock !== '' && !isNaN(numStock) && numStock >= 0;

                const rawPrep = (editedPrepDays[row.articulo_id] ?? '').trim();
                const numPrep = rawPrep !== '' ? Number(rawPrep) : NaN;
                const hasPrepOverride = rawPrep !== '' && !isNaN(numPrep) && numPrep >= 0 && numPrep <= 60;

                const wType = warrantyTime === 'Sin garantía' ? 'Sin garantía' : 'Garantía del vendedor';
                const wTime = warrantyTime === 'Sin garantía' ? null : warrantyTime;

                for (const mktId of selectedAccounts) {
                    itemsToEnqueue.push({
                        articulo_id: row.articulo_id,
                        marketplace_id: mktId,
                        listing_type_id: listingType,
                        auto_search_catalog: autoSearchCatalog,
                        create_paused: publishPaused,
                        warranty_type: wType,
                        ...(wTime ? { warranty_time: wTime } : {}),
                        ...(changedFromSuggested ? { price_override: Number(numPrice.toFixed(2)) } : {}),
                        ...(hasStockOverride ? { stock_override: Math.floor(numStock) } : {}),
                        ...(hasPrepOverride ? { manufacturing_time_days: Math.round(numPrep) } : {}),
                    });
                }
            }

            const res = await fetch('/api/publish/batch', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ items: itemsToEnqueue }),
            });
            const data = await res.json();
            if (!res.ok || !data.ok) {
                setError(data?.error || `HTTP ${res.status}`);
                return;
            }

            const enqueued = Number(data.enqueued ?? itemsToEnqueue.length);
            setPublishMsg(
                `${enqueued} publicación(es) enviada(s) a MeLi (${validRows.length} art. × ${selectedAccounts.length} tienda${selectedAccounts.length > 1 ? 's' : ''}) y worker activado.`,
            );
            setPreflightRows(null);
            if (clearSelectionAfterConfirm) {
                setSeleccionados({});
                setLote((prev) => ({ ...prev, encolados: enqueued }));
            }
            await cargarCola(selectedAccounts, filas);
        } catch (e: any) {
            setError(e?.message || 'Error al encolar publicación');
        } finally {
            setConfirmingPublish(false);
        }
    }

    function artIdDe(sku: string): string | null {
        return resultado[sku]?.articulo_id || filas.find((x) => x.sku_proveedor === sku)?.ficha_articulo_id || null;
    }

    function toggleAccount(id: string) {
        setSelectedAccounts((prev) => {
            if (prev.includes(id)) {
                return prev.length > 1 ? prev.filter((x) => x !== id) : prev;
            }
            return [...prev, id];
        });
    }

    function toggleFila(f: FilaDai) {
        setSeleccionados((prev) => {
            const next = { ...prev };
            if (next[f.sku_proveedor]) {
                delete next[f.sku_proveedor];
            } else {
                next[f.sku_proveedor] = {
                    sku: f.sku_proveedor,
                    descripcion: f.descripcion,
                    articulo_id: artIdDe(f.sku_proveedor),
                };
            }
            return next;
        });
    }

    const todosVisiblesSeleccionados = filas.length > 0 && filas.every((f) => Boolean(seleccionados[f.sku_proveedor]));
    function toggleTodosVisibles() {
        setSeleccionados((prev) => {
            const next = { ...prev };
            if (todosVisiblesSeleccionados) {
                for (const f of filas) delete next[f.sku_proveedor];
            } else {
                for (const f of filas) {
                    next[f.sku_proveedor] = {
                        sku: f.sku_proveedor,
                        descripcion: f.descripcion,
                        articulo_id: artIdDe(f.sku_proveedor),
                    };
                }
            }
            return next;
        });
    }

    async function borrar(sku: string) {
        const artId = artIdDe(sku);
        if (!artId) return;
        if (!confirm(`¿Borrar la ficha del código ${sku} del catálogo? Podrás prepararlo de nuevo desde cero.`)) return;
        setPreparando(sku);
        setError(null);
        try {
            const r = await fetch(`/api/catalog/${artId}`, { method: 'DELETE' });
            const d = await r.json();
            if (!d.ok) {
                setError(d.error || 'No se pudo borrar');
                return;
            }
            setResultado((prev) => {
                const n = { ...prev };
                delete n[sku];
                return n;
            });
            setFilas((prev) => prev.map((x) => (x.sku_proveedor === sku ? { ...x, ficha_articulo_id: null } : x)));
            setSeleccionados((prev) =>
                prev[sku] ? { ...prev, [sku]: { ...prev[sku], articulo_id: null } } : prev,
            );
        } catch (e: any) {
            setError(e.message);
        } finally {
            setPreparando(null);
        }
    }

    async function eliminarPublicacion(pubId: string, extId: string) {
        if (!confirm(`¿Cerrar y eliminar definitivamente ${extId} de Mercado Libre? Esta acción no se puede deshacer.`)) return;
        setEliminandoPubId(pubId);
        setError(null);
        setPublishMsg(null);
        try {
            const res = await fetch(`/api/vitrinas/${pubId}`, { method: 'DELETE' });
            const d = await res.json();
            if (!res.ok || !d.ok) {
                setError(d?.error || `No se pudo eliminar ${extId}`);
                return;
            }
            setPublishMsg(`Publicación ${extId} cerrada y eliminada de Mercado Libre.`);
            await cargarCola(selectedAccounts, filas);
        } catch (e: any) {
            setError(e?.message || 'Error de red');
        } finally {
            setEliminandoPubId(null);
        }
    }

    async function capturar360(sku: string) {
        setPreparando(sku);
        setError(null);
        try {
            let artId = artIdDe(sku);
            if (!artId) {
                const rp = await fetch('/api/dai/preparar', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ sku, proveedor }),
                });
                const dp = await rp.json();
                if (!dp.ok) throw new Error(dp.error);
                artId = dp.articulo_id;
                setResultado((prev) => ({ ...prev, [sku]: dp }));
                setFilas((prev) =>
                    prev.map((x) =>
                        x.sku_proveedor === sku
                            ? { ...x, ficha_articulo_id: dp.articulo_id, catalogo_articulo_id: dp.articulo_id, en_catalogo: true }
                            : x,
                    ),
                );
                setSeleccionados((prev) =>
                    prev[sku] ? { ...prev, [sku]: { ...prev[sku], articulo_id: dp.articulo_id } } : prev,
                );
            }
            const r = await fetch('/api/dai/capturar-360', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ codigo: sku, articulo_id: artId }),
            });
            const d = await r.json();
            if (!d.ok) {
                setError(d.error || 'Error al capturar 360');
                return;
            }
            if (d.capturadas === 0) {
                setError(`No se capturó ningún frame (${d.frames_disponibles ?? 0} disponibles). Verifica que el código tenga vista 360 en DAI.`);
            }
            setResultado((prev) => ({
                ...prev,
                [sku]: { ...(prev[sku] || {}), capturadas360: d.capturadas, frames360: d.frames_disponibles },
            }));
        } catch (e: any) {
            setError(e.message);
        } finally {
            setPreparando(null);
        }
    }

    const listaSeleccionados = Object.values(seleccionados);
    const totalSeleccionados = listaSeleccionados.length;
    const marcaLote = proveedor === 'DAI Autopartes' ? 'DAI' : proveedor;

    return (
        <div className="flex-1 overflow-auto bg-[var(--bg)] min-h-screen">
            <Page>
                <PageHeader
                    title="Publicar desde lista de precios"
                    description={`Proveedor: ${proveedor} · Selecciona códigos (incluso entre búsquedas), elige tienda(s), revisa precio/stock en pre-vuelo y publica sin caja negra.`}
                    actions={
                        <Link href={`/catalog/publicar-lote?marca=${encodeURIComponent(marcaLote)}`}>
                            <Btn size="sm" variant="ghost">
                                Catálogo general en Lote <ArrowRight className="w-3.5 h-3.5 ml-1" />
                            </Btn>
                        </Link>
                    }
                />

                <Card className="p-4 space-y-4">
                    {/* Buscador */}
                    <div className="flex items-center gap-2">
                        <Search className="w-4 h-4 text-[var(--text-faint)]" />
                        <input
                            type="text"
                            placeholder="Buscar por código o descripción… (tu selección se conserva entre búsquedas)"
                            value={busqueda}
                            onChange={(e) => setBusqueda(e.target.value)}
                            onKeyDown={(e) => e.key === 'Enter' && cargar(busqueda)}
                            className="w-full px-3 py-2 text-sm border border-[var(--border)] rounded-lg bg-[var(--surface)] focus:ring-2 focus:ring-[var(--accent)]"
                        />
                        <Btn variant="ghost" onClick={() => cargar(busqueda)} disabled={loading || lote.running}>Buscar</Btn>
                    </div>

                    {/* Filtros rápidos */}
                    <div className="flex flex-wrap items-center justify-between gap-3 pt-1 border-t border-[var(--border)] text-xs">
                        <div className="flex flex-wrap items-center gap-4">
                            <label className="inline-flex items-center gap-1.5 cursor-pointer">
                                <input
                                    type="checkbox"
                                    checked={enBodega}
                                    onChange={(e) => { setEnBodega(e.target.checked); cargar(busqueda, proveedor, { enBodega: e.target.checked }, 1); }}
                                    className="rounded text-[var(--accent)]"
                                />
                                <span className="inline-flex items-center gap-1 font-medium">
                                    <Warehouse className="w-3.5 h-3.5 text-[var(--ok)]" /> En bodega (&gt;0)
                                </span>
                            </label>
                            <label className="inline-flex items-center gap-1.5 cursor-pointer">
                                <input
                                    type="checkbox"
                                    checked={enCatalogo}
                                    onChange={(e) => { setEnCatalogo(e.target.checked); cargar(busqueda, proveedor, { enCatalogo: e.target.checked }, 1); }}
                                    className="rounded text-[var(--accent)]"
                                />
                                <span>Ya en catálogo</span>
                            </label>
                            <label className="inline-flex items-center gap-1.5 cursor-pointer">
                                <input
                                    type="checkbox"
                                    checked={soloSinFicha}
                                    onChange={(e) => { setSoloSinFicha(e.target.checked); cargar(busqueda, proveedor, { soloSinFicha: e.target.checked }, 1); }}
                                    className="rounded text-[var(--accent)]"
                                />
                                <span>Solo sin ficha</span>
                            </label>
                            <label className="inline-flex items-center gap-1.5 cursor-pointer">
                                <input
                                    type="checkbox"
                                    checked={conEan}
                                    onChange={(e) => { setConEan(e.target.checked); cargar(busqueda, proveedor, { conEan: e.target.checked }, 1); }}
                                    className="rounded text-[var(--accent)]"
                                />
                                <span>Con EAN</span>
                            </label>
                            <label className="inline-flex items-center gap-1.5 cursor-pointer">
                                <input
                                    type="checkbox"
                                    checked={conSat}
                                    onChange={(e) => { setConSat(e.target.checked); cargar(busqueda, proveedor, { conSat: e.target.checked }, 1); }}
                                    className="rounded text-[var(--accent)]"
                                />
                                <span>Con SAT</span>
                            </label>
                            <div className="inline-flex items-center gap-1.5">
                                <span className="text-[var(--text-muted)]">Costo mín. ($):</span>
                                <input
                                    type="number"
                                    min="0"
                                    placeholder="0"
                                    value={minCosto}
                                    onChange={(e) => setMinCosto(e.target.value)}
                                    onKeyDown={(e) => e.key === 'Enter' && cargar(busqueda)}
                                    className="w-20 px-2 py-1 border border-[var(--border)] rounded bg-[var(--surface)] font-mono"
                                />
                                <button type="button" onClick={() => { setMinCosto('35'); cargar(busqueda, proveedor, { minCosto: '35' }, 1); }} className="px-2 py-0.5 rounded border border-[var(--border)] hover:bg-[var(--bg)]">≥$35</button>
                                <button type="button" onClick={() => { setMinCosto('200'); cargar(busqueda, proveedor, { minCosto: '200' }, 1); }} className="px-2 py-0.5 rounded border border-[var(--border)] hover:bg-[var(--bg)]" title="Garantiza precio de venta >= $299 (evita cargo fijo MeLi)">≥$200</button>
                                <button type="button" onClick={() => { setMinCosto(''); cargar(busqueda, proveedor, { minCosto: '' }, 1); }} className="px-2 py-0.5 rounded border border-[var(--border)] hover:bg-[var(--bg)]">Todos</button>
                            </div>
                        </div>
                        <span className="text-[var(--text-faint)]">
                            Página {page} · Mostrando {filas.length}{totalDisponible !== null ? ` (total coincidente: ${totalDisponible})` : ''}
                        </span>
                    </div>

                    {/* Barra de selección persistente, tiendas destino y modo explícito de publicación */}
                    <div className="p-3 rounded-lg border border-[var(--border)] bg-[var(--bg)]/60 space-y-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-3">
                            <div className="flex flex-wrap items-center gap-3 text-xs">
                                <span className="font-semibold flex items-center gap-1.5">
                                    <Layers className="w-4 h-4 text-[var(--accent)]" />
                                    Seleccionados: {totalSeleccionados}
                                </span>

                                <div className="flex flex-wrap items-center gap-2 pl-2 border-l border-[var(--border)]">
                                    <span className="text-[var(--text-muted)] font-medium">Tiendas destino:</span>
                                    {accounts.map((a) => (
                                        <label
                                            key={a.id}
                                            className={`inline-flex items-center gap-1.5 px-2 py-1 rounded border cursor-pointer transition-colors ${
                                                selectedAccounts.includes(a.id)
                                                    ? 'border-[var(--accent)] bg-[var(--accent)]/10 text-[var(--text)] font-medium'
                                                    : 'border-[var(--border)] bg-[var(--surface)] text-[var(--text-muted)]'
                                            }`}
                                        >
                                            <input
                                                type="checkbox"
                                                checked={selectedAccounts.includes(a.id)}
                                                disabled={lote.running}
                                                onChange={() => toggleAccount(a.id)}
                                                className="rounded text-[var(--accent)]"
                                            />
                                            <span>{a.account_name}</span>
                                        </label>
                                    ))}
                                    {accounts.length > 1 && (
                                        <button
                                            type="button"
                                            disabled={lote.running}
                                            onClick={() => setSelectedAccounts(accounts.map((a) => a.id))}
                                            className="text-[11px] text-[var(--accent)] hover:underline"
                                        >
                                            Todas
                                        </button>
                                    )}
                                </div>
                            </div>

                            <div className="flex flex-wrap items-center gap-2">
                                {lote.running ? (
                                    <Btn size="sm" variant="ghost" onClick={() => { cancelRef.current = true; }}>
                                        <Square className="w-3.5 h-3.5 mr-1 text-[var(--err)]" /> Detener
                                    </Btn>
                                ) : (
                                    <>
                                        <Btn
                                            size="sm"
                                            variant="ghost"
                                            onClick={() => ejecutarLote('prepare')}
                                            disabled={totalSeleccionados === 0 || loading || preflightLoading}
                                            title="Solo crea/actualiza las fichas en tu catálogo sin publicar en MeLi"
                                        >
                                            Solo preparar ficha ({totalSeleccionados})
                                        </Btn>
                                        <Btn
                                            size="sm"
                                            variant="ghost"
                                            loading={preflightLoading}
                                            onClick={() => ejecutarLote('preflight')}
                                            disabled={totalSeleccionados === 0 || loading || selectedAccounts.length === 0}
                                            title="Tabla rápida para enviar en cola automática (sin abrir el editor completo)"
                                        >
                                            <SlidersHorizontal className="w-3.5 h-3.5 mr-1" />
                                            Envío masivo rápido ({totalSeleccionados})
                                        </Btn>
                                        <Btn
                                            size="sm"
                                            onClick={() => ejecutarLote('editor')}
                                            disabled={totalSeleccionados === 0 || loading || preflightLoading || selectedAccounts.length === 0}
                                            title="Prepara lo necesario y abre el editor completo para 1 o N códigos con control total"
                                        >
                                            <Send className="w-3.5 h-3.5 mr-1" />
                                            Publicar ({totalSeleccionados})
                                        </Btn>
                                    </>
                                )}
                            </div>
                        </div>

                        {/* Controles explícitos del modo de publicación */}
                        <div className="flex flex-wrap items-center gap-4 pt-2 border-t border-[var(--border)]/60 text-xs">
                            <div className="inline-flex items-center gap-1.5">
                                <span className="text-[var(--text-muted)]">Tipo de publicación:</span>
                                <select
                                    value={listingType}
                                    disabled={lote.running}
                                    onChange={(e) => setListingType(e.target.value === 'gold_pro' ? 'gold_pro' : 'gold_special')}
                                    className="px-2 py-1 text-xs border border-[var(--border)] rounded bg-[var(--surface)]"
                                >
                                    <option value="gold_special">Clásica (gold_special)</option>
                                    <option value="gold_pro">Premium MSI (gold_pro)</option>
                                </select>
                            </div>

                            <label className="inline-flex items-center gap-1.5 cursor-pointer">
                                <input
                                    type="checkbox"
                                    checked={autoSearchCatalog}
                                    disabled={lote.running}
                                    onChange={(e) => setAutoSearchCatalog(e.target.checked)}
                                    className="rounded text-[var(--accent)]"
                                />
                                <span>Vincular a Catálogo MeLi si existe GTIN</span>
                            </label>

                            <div className="inline-flex items-center gap-1.5">
                                <span className="text-[var(--text-muted)]">Estado inicial:</span>
                                <select
                                    value={publishPaused ? 'paused' : 'active'}
                                    disabled={lote.running}
                                    onChange={(e) => setPublishPaused(e.target.value === 'paused')}
                                    className="px-2 py-1 text-xs border border-[var(--border)] rounded bg-[var(--surface)]"
                                >
                                    <option value="active">Activa (a la venta)</option>
                                    <option value="paused">Pausada para revisar</option>
                                </select>
                            </div>

                            <div className="inline-flex items-center gap-1.5">
                                <span className="text-[var(--text-muted)]">Garantía:</span>
                                <select
                                    value={warrantyTime}
                                    disabled={lote.running}
                                    onChange={(e) => setWarrantyTime(e.target.value as any)}
                                    className="px-2 py-1 text-xs border border-[var(--border)] rounded bg-[var(--surface)]"
                                >
                                    <option value="1 mes">Vendedor · 1 mes</option>
                                    <option value="3 meses">Vendedor · 3 meses</option>
                                    <option value="6 meses">Vendedor · 6 meses</option>
                                    <option value="12 meses">Vendedor · 12 meses</option>
                                    <option value="Sin garantía">Sin garantía</option>
                                </select>
                            </div>

                            {proveedor === 'DAI Autopartes' && (
                                <label className="inline-flex items-center gap-1.5 cursor-pointer text-[var(--text-muted)]">
                                    <input
                                        type="checkbox"
                                        checked={incluir360}
                                        disabled={lote.running}
                                        onChange={(e) => setIncluir360(e.target.checked)}
                                        className="rounded text-[var(--accent)]"
                                    />
                                    <span>Incluir 360</span>
                                </label>
                            )}
                        </div>

                        {totalSeleccionados > 0 && (
                            <div className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-[var(--border)]/60 text-xs">
                                {listaSeleccionados.map((s) => (
                                    <span
                                        key={s.sku}
                                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[var(--surface)] border border-[var(--border)] font-mono"
                                        title={s.descripcion}
                                    >
                                        {s.sku}
                                        {s.articulo_id && <CheckCircle2 className="w-3 h-3 text-[var(--ok)]" />}
                                        {!lote.running && (
                                            <button
                                                type="button"
                                                onClick={() => setSeleccionados((prev) => { const n = { ...prev }; delete n[s.sku]; return n; })}
                                                className="text-[var(--text-faint)] hover:text-[var(--err)]"
                                                title={`Quitar ${s.sku}`}
                                            >
                                                <X className="w-3 h-3" />
                                            </button>
                                        )}
                                    </span>
                                ))}
                                {!lote.running && (
                                    <button
                                        type="button"
                                        onClick={() => setSeleccionados({})}
                                        className="text-[11px] text-[var(--text-faint)] hover:text-[var(--err)] underline ml-1"
                                    >
                                        Limpiar selección
                                    </button>
                                )}
                            </div>
                        )}
                    </div>

                    {(lote.running || lote.total > 0) && (
                        <div className="p-3 rounded-lg border border-[var(--border)] bg-[var(--surface)] space-y-2 text-xs">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="font-semibold">
                                    {lote.running
                                        ? `${lote.mode === 'editor' ? 'Preparando para editor' : lote.mode === 'preflight' ? 'Preparando para envío rápido' : 'Preparando'} SKU ${lote.actual || ''} (${lote.procesados}/${lote.total})…`
                                        : lote.cancelado
                                            ? `Proceso detenido por usuario (${lote.procesados}/${lote.total})`
                                            : `Preparación completada (${lote.procesados}/${lote.total})`}
                                </span>
                                <div className="flex items-center gap-2 font-mono">
                                    <span className="text-[var(--ok)]">{lote.exitosos} OK</span>
                                    {lote.errores > 0 && <span className="text-[var(--err)]">{lote.errores} errores</span>}
                                    {lote.encolados > 0 && <span className="text-blue-500">{lote.encolados} en cola MeLi</span>}
                                    {!lote.running && lote.mode === 'prepare' && lote.readyArticuloIds.length > 0 && !preflightRows && lote.encolados === 0 && (
                                        <>
                                            <Btn size="sm" variant="ghost" onClick={() => revisarPreparadosAhora('preflight')} loading={preflightLoading} disabled={selectedAccounts.length === 0}>
                                                <SlidersHorizontal className="w-3 h-3 mr-1" />
                                                Envío masivo rápido ({lote.readyArticuloIds.length})
                                            </Btn>
                                            <Btn size="sm" onClick={() => revisarPreparadosAhora('editor')} disabled={selectedAccounts.length === 0}>
                                                <Send className="w-3 h-3 mr-1" />
                                                Publicar ({lote.readyArticuloIds.length}) →
                                            </Btn>
                                        </>
                                    )}
                                </div>
                            </div>
                            <div className="w-full h-2 bg-[var(--bg)] rounded overflow-hidden">
                                <div
                                    className="h-full bg-[var(--accent)] transition-all"
                                    style={{ width: `${lote.total > 0 ? Math.round((lote.procesados / lote.total) * 100) : 0}%` }}
                                />
                            </div>
                        </div>
                    )}

                    {/* Panel Pre-vuelo editable antes de confirmar publicación */}
                    {preflightRows && preflightRows.length > 0 && (
                        <div className="p-4 rounded-xl border-2 border-[var(--accent)]/50 bg-[var(--surface)] space-y-3">
                            <div className="flex flex-wrap items-start justify-between gap-3">
                                <div>
                                    <h3 className="text-sm font-bold flex items-center gap-2">
                                        <SlidersHorizontal className="w-4 h-4 text-[var(--accent)]" />
                                        Pre-vuelo de publicación — revisa precio, stock y modo antes de enviar a MeLi
                                    </h3>
                                    <p className="text-xs text-[var(--text-muted)] mt-0.5">
                                        Destino: <strong>{selectedAccounts.map((id) => mktShortName(id)).join(' + ')}</strong> ·{' '}
                                        {preflightRows.filter((r) => !r.error).length} artículo(s) × {selectedAccounts.length} tienda(s) ={' '}
                                        <strong>{preflightRows.filter((r) => !r.error).length * selectedAccounts.length} publicación(es)</strong> ·{' '}
                                        Tipo: <strong>{listingType === 'gold_pro' ? 'Premium MSI' : 'Clásica'}</strong> ·{' '}
                                        Estado: <strong>{publishPaused ? 'Pausada' : 'Activa'}</strong> ·{' '}
                                        Garantía: <strong>{warrantyTime}</strong> ·{' '}
                                        Catálogo MeLi: <strong>{autoSearchCatalog ? 'Sí' : 'No'}</strong>
                                    </p>
                                </div>
                                <button
                                    type="button"
                                    onClick={() => setPreflightRows(null)}
                                    disabled={confirmingPublish}
                                    className="text-xs text-[var(--text-muted)] hover:text-[var(--text)] flex items-center gap-1"
                                >
                                    <X className="w-3.5 h-3.5" /> Cerrar
                                </button>
                            </div>

                            <div className="overflow-x-auto border border-[var(--border)] rounded-lg">
                                <table className="w-full text-left text-xs">
                                    <thead className="bg-[var(--bg)] text-[var(--text-muted)] border-b border-[var(--border)]">
                                        <tr>
                                            <th className="px-3 py-2 uppercase">SKU / Producto</th>
                                            <th className="px-3 py-2 uppercase">Listo / Duplicados</th>
                                            <th className="px-3 py-2 uppercase">Costo base</th>
                                            <th className="px-3 py-2 uppercase">Precio MeLi (editable)</th>
                                            <th className="px-3 py-2 uppercase">Stock a publicar</th>
                                            <th className="px-3 py-2 uppercase">Preparación (días)</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-[var(--border)]">
                                        {preflightRows.map((row) => {
                                            const firstBreakdown = selectedAccounts
                                                .map((id) => ({ id, b: row.precios_por_tienda?.[id] }))
                                                .filter((x) => x.b);
                                            const modoLabel = row.stock_modo === 'fisico_bodega' ? 'bodega' : row.stock_modo;
                                            const diasAuto = Number(row.dias_preparacion ?? 0);
                                            return (
                                                <tr key={row.articulo_id} className="align-top">
                                                    <td className="px-3 py-2 max-w-xs">
                                                        <div className="flex items-center gap-2">
                                                            <span className="font-mono font-bold">{row.sku}</span>
                                                            {!row.error && (
                                                                <button
                                                                    type="button"
                                                                    onClick={() => abrirPublishPanelCompleto(row.articulo_id, row.sku, row.nombre)}
                                                                    className="text-[10px] text-[var(--accent)] hover:underline font-medium"
                                                                    title="Abrir editor completo (PublishPanel) para este artículo"
                                                                >
                                                                    Editor completo
                                                                </button>
                                                            )}
                                                        </div>
                                                        <div className="text-[var(--text-muted)] line-clamp-2">{row.nombre}</div>
                                                        {row.category_id && (
                                                            <div className="text-[10px] text-[var(--text-faint)] mt-0.5">
                                                                Cat: {row.category_id}{row.category_name ? ` · ${row.category_name}` : ''}
                                                            </div>
                                                        )}
                                                        {row.error && <div className="text-[var(--err)] font-semibold mt-0.5">{row.error}</div>}
                                                    </td>
                                                    <td className="px-3 py-2 whitespace-nowrap space-y-1">
                                                        <div className="flex flex-wrap gap-1 font-mono text-[10px]">
                                                            <span className={`px-1.5 py-0.5 rounded ${row.imagenes_count > 0 ? 'bg-[var(--ok)]/10 text-[var(--ok)]' : 'bg-[var(--err)]/10 text-[var(--err)]'}`}>
                                                                Img: {row.imagenes_count}
                                                            </span>
                                                            <span className={`px-1.5 py-0.5 rounded ${row.compats_count > 0 ? 'bg-blue-500/10 text-blue-600' : 'bg-[var(--bg)] text-[var(--text-faint)]'}`}>
                                                                Compats: {row.compats_count}
                                                            </span>
                                                            <span className={`px-1.5 py-0.5 rounded ${row.codigo_sat ? 'bg-[var(--ok)]/10 text-[var(--ok)]' : 'bg-amber-500/10 text-amber-600'}`}>
                                                                {row.codigo_sat ? `SAT ${row.codigo_sat}` : 'Sin SAT'}
                                                            </span>
                                                        </div>
                                                        {row.duplicados_por_tienda && (
                                                            <div className="flex flex-wrap gap-1 text-[10px]">
                                                                {selectedAccounts.map((mktId) => {
                                                                    const d = row.duplicados_por_tienda?.[mktId];
                                                                    if (!d) return null;
                                                                    const extId = d.matches?.[0]?.external_item_id;
                                                                    const tone =
                                                                        d.level === 'exact'
                                                                            ? 'bg-[var(--err)]/15 text-[var(--err)]'
                                                                            : d.level === 'warning'
                                                                                ? 'bg-amber-500/15 text-amber-600'
                                                                                : 'bg-[var(--ok)]/10 text-[var(--ok)]';
                                                                    const label =
                                                                        d.level === 'exact'
                                                                            ? `Duplicado${extId ? ` ${extId}` : ''}`
                                                                            : d.level === 'warning'
                                                                                ? `Aviso${extId ? ` ${extId}` : ''}`
                                                                                : 'Libre';
                                                                    return (
                                                                        <span key={mktId} className={`px-1.5 py-0.5 rounded font-medium ${tone}`} title={d.summary || ''}>
                                                                            {selectedAccounts.length > 1 ? `${mktShortName(mktId).slice(0, 6)}: ` : ''}{label}
                                                                        </span>
                                                                    );
                                                                })}
                                                            </div>
                                                        )}
                                                    </td>
                                                    <td className="px-3 py-2 font-mono whitespace-nowrap">
                                                        {row.costo_base != null ? `$${Number(row.costo_base).toFixed(2)}` : '—'}
                                                    </td>
                                                    <td className="px-3 py-2 space-y-1">
                                                        <input
                                                            type="number"
                                                            step="0.01"
                                                            min="1"
                                                            placeholder={row.precio_sugerido != null ? row.precio_sugerido.toFixed(2) : 'Manual'}
                                                            value={editedPrices[row.articulo_id] ?? ''}
                                                            disabled={confirmingPublish}
                                                            onChange={(e) => setEditedPrices((prev) => ({ ...prev, [row.articulo_id]: e.target.value }))}
                                                            className="w-28 px-2 py-1 border border-[var(--border)] rounded bg-[var(--bg)] font-mono font-semibold"
                                                        />
                                                        <div className="space-y-0.5 text-[10px] text-[var(--text-faint)]">
                                                            {firstBreakdown.map(({ id, b }) => (
                                                                <div key={id}>
                                                                    {selectedAccounts.length > 1 ? `${mktShortName(id)}: ` : ''}
                                                                    {b.sale_price != null ? `$${b.sale_price.toFixed(2)}` : (b.error || b.status)}
                                                                    {b.rule_name ? ` · ${b.rule_name}` : ''}
                                                                    {b.margen_pct != null ? ` · M:${b.margen_pct}%` : ''}
                                                                    {b.comision_pct != null ? ` · C:${b.comision_pct}%` : ''}
                                                                    {b.envio_fijo ? ` · Env:$${b.envio_fijo}` : ''}
                                                                </div>
                                                            ))}
                                                        </div>
                                                    </td>
                                                    <td className="px-3 py-2 space-y-1 whitespace-nowrap">
                                                        <input
                                                            type="number"
                                                            min="0"
                                                            step="1"
                                                            placeholder={`Auto: ${row.stock_calculado} (${modoLabel})`}
                                                            value={editedStocks[row.articulo_id] ?? ''}
                                                            disabled={confirmingPublish}
                                                            onChange={(e) => setEditedStocks((prev) => ({ ...prev, [row.articulo_id]: e.target.value }))}
                                                            className="w-36 px-2 py-1 border border-[var(--border)] rounded bg-[var(--bg)] font-mono"
                                                        />
                                                        <div className="text-[10px] text-[var(--text-faint)]">
                                                            Auto: <strong>{row.stock_calculado}</strong> ({modoLabel}) · Bodega: <strong>{row.stock_bodega}</strong>
                                                        </div>
                                                    </td>
                                                    <td className="px-3 py-2 space-y-1 whitespace-nowrap">
                                                        <input
                                                            type="number"
                                                            min="0"
                                                            max="60"
                                                            step="1"
                                                            placeholder={diasAuto > 0 ? `Auto: ${diasAuto} d.` : 'Auto: 0 (inm.)'}
                                                            value={editedPrepDays[row.articulo_id] ?? ''}
                                                            disabled={confirmingPublish}
                                                            onChange={(e) => setEditedPrepDays((prev) => ({ ...prev, [row.articulo_id]: e.target.value }))}
                                                            className="w-28 px-2 py-1 border border-[var(--border)] rounded bg-[var(--bg)] font-mono"
                                                        />
                                                        <div className="text-[10px] text-[var(--text-faint)]">
                                                            {diasAuto > 0 ? `Política: ${diasAuto} días` : 'Inmediato (0 días)'}
                                                        </div>
                                                    </td>
                                                </tr>
                                            );
                                        })}
                                    </tbody>
                                </table>
                            </div>

                            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                                <span className="text-[11px] text-[var(--text-faint)]">
                                    Vacío = aplica automáticamente precio, stock y días de preparación del motor (bodega → inmediato y pausa en 0 al agotarse).
                                </span>
                                <div className="flex items-center gap-2">
                                    <Btn size="sm" variant="ghost" onClick={() => setPreflightRows(null)} disabled={confirmingPublish}>
                                        Cancelar
                                    </Btn>
                                    <Btn size="sm" onClick={confirmarPublicacionPreflight} loading={confirmingPublish}>
                                        <Send className="w-3.5 h-3.5 mr-1" />
                                        Confirmar y publicar en MeLi ({preflightRows.filter((r) => !r.error).length * selectedAccounts.length})
                                    </Btn>
                                </div>
                            </div>
                        </div>
                    )}

                    {publishMsg && (
                        <div className="p-3 bg-[var(--ok)]/10 border border-[var(--ok)]/30 rounded-lg text-sm text-[var(--ok)] font-semibold flex items-center gap-1.5">
                            <CheckCircle2 className="w-4 h-4 shrink-0" /> {publishMsg}
                        </div>
                    )}
                    {error && <p className="text-sm text-[var(--err)]">{error}</p>}

                    <div className="overflow-x-auto border border-[var(--border)] rounded-lg">
                        <table className="w-full text-left text-sm">
                            <thead className="bg-[var(--bg)] text-[var(--text-muted)] border-b border-[var(--border)]">
                                <tr>
                                    <th className="px-3 py-2 text-xs uppercase w-8">
                                        <input
                                            type="checkbox"
                                            checked={todosVisiblesSeleccionados}
                                            disabled={lote.running || filas.length === 0}
                                            onChange={toggleTodosVisibles}
                                            title="Seleccionar todos los visibles de esta página"
                                            className="rounded text-[var(--accent)]"
                                        />
                                    </th>
                                    <th className="px-3 py-2 text-xs uppercase">Código</th>
                                    <th className="px-3 py-2 text-xs uppercase">Descripción</th>
                                    <th className="px-3 py-2 text-xs uppercase">EAN</th>
                                    <th className="px-3 py-2 text-xs uppercase">SAT</th>
                                    <th className="px-3 py-2 text-xs uppercase">Costo</th>
                                    <th className="px-3 py-2 text-xs uppercase">Bodega</th>
                                    <th className="px-3 py-2 text-xs uppercase">Ficha / MeLi</th>
                                    <th className="px-3 py-2 text-xs uppercase text-right">Acción</th>
                                </tr>
                            </thead>
                            <tbody className="divide-y divide-[var(--border)]">
                                {loading ? (
                                    <tr><td colSpan={9} className="px-4 py-8 text-center text-[var(--text-faint)]">Cargando…</td></tr>
                                ) : filas.length === 0 ? (
                                    <tr><td colSpan={9} className="px-4 py-8 text-center text-[var(--text-faint)]">Sin resultados.</td></tr>
                                ) : (
                                    filas.map((f) => {
                                        const r = resultado[f.sku_proveedor];
                                        const artId = artIdDe(f.sku_proveedor);
                                        const catId = f.catalogo_articulo_id || artId;
                                        const checked = Boolean(seleccionados[f.sku_proveedor]);
                                        const pubIds = catId ? (publicados[catId] || []) : [];
                                        const pubDetailList = catId ? (publicadosDetalle[catId] || []) : [];
                                        const stockBodega = Number(f.stock_bodega ?? 0);
                                        return (
                                            <tr key={f.sku_proveedor} className="hover:bg-[var(--bg)]/60">
                                                <td className="px-3 py-2">
                                                    <input
                                                        type="checkbox"
                                                        checked={checked}
                                                        disabled={lote.running}
                                                        onChange={() => toggleFila(f)}
                                                        className="rounded text-[var(--accent)]"
                                                    />
                                                </td>
                                                <td className="px-3 py-2 font-mono font-semibold">{f.sku_proveedor}</td>
                                                <td className="px-3 py-2 max-w-md">
                                                    <div className="line-clamp-2">{f.descripcion}</div>
                                                    {r?.imagen && <img src={r.imagen} alt="" className="mt-1 w-10 h-10 object-contain border border-[var(--border)] rounded" />}
                                                    {r?.error && <div className="text-[11px] text-[var(--err)] mt-0.5">{r.error}</div>}
                                                </td>
                                                <td className="px-3 py-2 font-mono text-xs text-[var(--text-faint)]">{f.codigo_barra?.replace(/^'+/, '') || '—'}</td>
                                                <td className="px-3 py-2 font-mono text-xs text-[var(--text-faint)]">{f.codigo_sat || '—'}</td>
                                                <td className="px-3 py-2 font-mono">${Number(f.valor).toFixed(2)}</td>
                                                <td className="px-3 py-2 whitespace-nowrap font-mono text-xs">
                                                    {stockBodega > 0 ? (
                                                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[var(--ok)]/15 text-[var(--ok)] font-bold">
                                                            {stockBodega} pzas
                                                        </span>
                                                    ) : (
                                                        <span className="text-[var(--text-faint)]">0</span>
                                                    )}
                                                </td>
                                                <td className="px-3 py-2 whitespace-nowrap">
                                                    <div className="flex flex-col gap-0.5">
                                                        {artId ? (
                                                            <Link href={`/catalog/${artId}`} className="inline-flex items-center gap-1 text-xs font-semibold text-[var(--ok)] hover:underline">
                                                                <CheckCircle2 className="w-3.5 h-3.5" /> Ficha <ExternalLink className="w-3 h-3" />
                                                            </Link>
                                                        ) : f.catalogo_articulo_id ? (
                                                            <Link
                                                                href={`/catalog/${f.catalogo_articulo_id}`}
                                                                className="inline-flex items-center gap-1 text-xs font-semibold text-amber-500 hover:underline"
                                                                title="Ya existe en tu catálogo (aún sin alias de esta lista)"
                                                            >
                                                                En catálogo <ExternalLink className="w-3 h-3" />
                                                            </Link>
                                                        ) : (
                                                            <span className="text-[var(--text-faint)]">—</span>
                                                        )}
                                                        {(pubDetailList.length > 0 ? pubDetailList : pubIds.map((extId) => ({ id: '', external_item_id: extId, marketplace_id: '' }))).map((pItem) => (
                                                            <span key={pItem.external_item_id} className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-blue-500/10 text-blue-500 font-mono text-[10px] w-fit">
                                                                {pItem.id ? (
                                                                    <Link href={`/catalog/external/${pItem.id}`} className="hover:underline" title={`Abrir ${pItem.external_item_id}${pItem.marketplace_id ? ` (${mktShortName(pItem.marketplace_id)})` : ''}`}>
                                                                        {pItem.external_item_id}
                                                                    </Link>
                                                                ) : (
                                                                    pItem.external_item_id
                                                                )}
                                                                {selectedAccounts.length > 1 && pItem.marketplace_id && (
                                                                    <span className="text-[9px] text-blue-400 font-sans">
                                                                        ({mktShortName(pItem.marketplace_id).slice(0, 6)})
                                                                    </span>
                                                                )}
                                                                {pItem.id && (
                                                                    <button
                                                                        type="button"
                                                                        disabled={eliminandoPubId === pItem.id}
                                                                        onClick={() => eliminarPublicacion(pItem.id, pItem.external_item_id)}
                                                                        className="text-[var(--text-faint)] hover:text-[var(--err)] disabled:opacity-40"
                                                                        title={`Cerrar y eliminar ${pItem.external_item_id} de Mercado Libre`}
                                                                    >
                                                                        <X className="w-2.5 h-2.5" />
                                                                    </button>
                                                                )}
                                                            </span>
                                                        ))}
                                                    </div>
                                                </td>
                                                <td className="px-3 py-2 text-right whitespace-nowrap">
                                                    <div className="flex items-center justify-end gap-1.5">
                                                        {artId && (
                                                            <button onClick={() => borrar(f.sku_proveedor)} disabled={lote.running || preparando === f.sku_proveedor} className="text-[10px] font-semibold text-[var(--err)] hover:underline disabled:opacity-50" title="Borrar ficha del catálogo">
                                                                Borrar
                                                            </button>
                                                        )}
                                                        {proveedor === 'DAI Autopartes' && (
                                                            artId && r !== undefined && !r.w360 ? (
                                                                <span className="text-[10px] text-[var(--text-faint)] italic">Sin 360 en DAI</span>
                                                            ) : (
                                                                <Btn size="sm" variant="ghost" disabled={lote.running} onClick={() => capturar360(f.sku_proveedor)} loading={preparando === f.sku_proveedor}>
                                                                    {r?.capturadas360 ? `360 (${r.capturadas360})` : 'Capturar 360'}
                                                                </Btn>
                                                            )
                                                        )}
                                                        {catId ? (
                                                            <Btn size="sm" variant="ghost" disabled={lote.running} onClick={() => preparar(f.sku_proveedor)} loading={preparando === f.sku_proveedor} title={artId ? 'Regenerar ficha desde web del proveedor' : 'Vincular y enriquecer desde web del proveedor'}>
                                                                {artId ? 'Rehacer' : 'Vincular'}
                                                            </Btn>
                                                        ) : (
                                                            <Btn size="sm" variant="ghost" disabled={lote.running} onClick={() => preparar(f.sku_proveedor)} loading={preparando === f.sku_proveedor}>
                                                                Preparar
                                                            </Btn>
                                                        )}
                                                        <Btn
                                                            size="sm"
                                                            disabled={lote.running || preflightLoading || selectedAccounts.length === 0}
                                                            loading={publicandoSku === f.sku_proveedor}
                                                            onClick={() => publicarUno(f.sku_proveedor, catId)}
                                                            title="Prepara si hace falta y abre el editor completo para publicar en las tiendas seleccionadas"
                                                        >
                                                            <Send className="w-3 h-3 mr-1" /> Publicar
                                                        </Btn>
                                                    </div>
                                                </td>
                                            </tr>
                                        );
                                    })
                                )}
                            </tbody>
                        </table>
                    </div>

                    <div className="flex items-center justify-between pt-1 text-xs">
                        <span className="text-[var(--text-faint)]">Página {page}</span>
                        <div className="flex items-center gap-2">
                            <Btn
                                size="sm"
                                variant="ghost"
                                disabled={loading || lote.running || page <= 1}
                                onClick={() => cargar(busqueda, proveedor, undefined, page - 1)}
                            >
                                ← Anterior
                            </Btn>
                            <Btn
                                size="sm"
                                variant="ghost"
                                disabled={loading || lote.running || !hasMore}
                                onClick={() => cargar(busqueda, proveedor, undefined, page + 1)}
                            >
                                Siguiente →
                            </Btn>
                        </div>
                    </div>
                </Card>

                {/* Monitor directo de cola publish_item sin salir de esta pantalla */}
                <Card className="p-4 space-y-3 mt-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-3">
                            <h3 className="text-sm font-semibold">Cola de publicación (últimas 24h)</h3>
                            <div className="flex flex-wrap items-center gap-1.5 text-xs font-mono">
                                <span className="px-2 py-0.5 rounded bg-amber-500/10 text-amber-600">Pendientes: {queueCounts.pending}</span>
                                <span className="px-2 py-0.5 rounded bg-blue-500/10 text-blue-600">Procesando: {queueCounts.processing}</span>
                                <span className="px-2 py-0.5 rounded bg-[var(--ok)]/10 text-[var(--ok)]">Completados: {queueCounts.completed}</span>
                                <span className="px-2 py-0.5 rounded bg-[var(--err)]/10 text-[var(--err)]">Fallidos: {queueCounts.failed}</span>
                            </div>
                        </div>
                        <div className="flex items-center gap-2">
                            {(queueCounts.completed > 0 || queueCounts.failed > 0) && (
                                <Btn size="sm" variant="ghost" onClick={limpiarHistorialCola} loading={loadingQueue}>
                                    <X className="w-3.5 h-3.5 mr-1" /> Limpiar historial
                                </Btn>
                            )}
                            <Btn size="sm" variant="ghost" onClick={() => cargarCola()} loading={loadingQueue} disabled={selectedAccounts.length === 0}>
                                <RefreshCw className="w-3.5 h-3.5 mr-1" /> Actualizar cola
                            </Btn>
                        </div>
                    </div>

                    {queueJobs.length === 0 ? (
                        <p className="text-xs text-[var(--text-faint)]">No hay jobs recientes en la cola `publish_item`.</p>
                    ) : (
                        <div className="overflow-x-auto border border-[var(--border)] rounded-lg">
                            <table className="w-full text-left text-xs">
                                <thead className="bg-[var(--bg)] text-[var(--text-muted)] border-b border-[var(--border)]">
                                    <tr>
                                        <th className="px-3 py-1.5 uppercase">SKU / Artículo / Tienda</th>
                                        <th className="px-3 py-1.5 uppercase">Estado</th>
                                        <th className="px-3 py-1.5 uppercase">Intentos</th>
                                        <th className="px-3 py-1.5 uppercase">Resultado / Detalle</th>
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-[var(--border)]">
                                    {queueJobs.slice(0, 15).map((j) => {
                                        const res = j.payload?._result;
                                        return (
                                            <tr key={j.id}>
                                                <td className="px-3 py-1.5 font-mono">
                                                    {j.sku && <div className="font-bold text-[var(--text)]">{j.sku}</div>}
                                                    <div className="text-[11px] text-[var(--text-muted)]">
                                                        {j.payload?.articulo_id || j.payload?.source_item_id || j.id.slice(0, 8)}
                                                    </div>
                                                    {j.payload?.marketplace_id && (
                                                        <div className="text-[10px] text-[var(--text-faint)] font-sans">
                                                            {mktShortName(j.payload.marketplace_id) || j.payload.marketplace_id.slice(0, 8)}
                                                        </div>
                                                    )}
                                                </td>
                                                <td className="px-3 py-1.5">
                                                    <span className={`px-1.5 py-0.5 rounded font-semibold ${
                                                        j.status === 'completed' ? 'bg-[var(--ok)]/10 text-[var(--ok)]' :
                                                        j.status === 'failed' ? 'bg-[var(--err)]/10 text-[var(--err)]' :
                                                        j.status === 'processing' ? 'bg-blue-500/10 text-blue-600' :
                                                        'bg-amber-500/10 text-amber-600'
                                                    }`}>
                                                        {j.status}
                                                    </span>
                                                </td>
                                                <td className="px-3 py-1.5 font-mono">{j.attempts}</td>
                                                <td className="px-3 py-1.5 max-w-md text-[var(--text-muted)]">
                                                    {j.error_log ? (
                                                        <span className="inline-flex items-center gap-1 text-[var(--err)]" title={j.error_log}>
                                                            <AlertCircle className="w-3 h-3 shrink-0" /> {j.error_log}
                                                        </span>
                                                    ) : res ? (
                                                        <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px]">
                                                            {res.item_id && (
                                                                <span className="px-1.5 py-0.5 rounded bg-blue-500/10 text-blue-500 font-semibold">
                                                                    {res.item_id}
                                                                </span>
                                                            )}
                                                            {res.precio != null && <span>${Number(res.precio).toFixed(2)}</span>}
                                                            {res.stock != null && <span>· {res.stock} u.</span>}
                                                            {res.compat_error ? (
                                                                <span className="px-1.5 py-0.5 rounded bg-[var(--err)]/10 text-[var(--err)]" title={res.compat_error}>
                                                                    ⚠ compat: {res.compat_error}
                                                                </span>
                                                            ) : res.compat_enviadas > 0 ? (
                                                                <span className="px-1.5 py-0.5 rounded bg-[var(--ok)]/10 text-[var(--ok)]">
                                                                    {res.compat_creadas ?? res.compat_enviadas} compats
                                                                </span>
                                                            ) : null}
                                                            {Array.isArray(res.compat_warnings) && res.compat_warnings.length > 0 && (
                                                                <span className="text-[10px] text-amber-600" title={res.compat_warnings.join(' | ')}>
                                                                    ({res.compat_warnings.length} avisos)
                                                                </span>
                                                            )}
                                                        </div>
                                                    ) : j.processed_at ? new Date(j.processed_at).toLocaleString() : 'En espera'}
                                                </td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        </div>
                    )}
                </Card>

                {/* Modal carrusel supervisado 1..N: reutiliza <PublishPanel /> real con control total */}
                {editorQueue.length > 0 && (() => {
                    const activeTarget = editorQueue[editorIndex] || editorQueue[0];
                    const activeStatus = editorStatus[activeTarget.articulo_id];
                    const isMulti = editorQueue.length > 1;
                    const publishedCount = editorQueue.filter((q) => editorStatus[q.articulo_id]?.state === 'published').length;
                    const pendingCount = editorQueue.length - publishedCount;
                    let nextPendingIndex = -1;
                    for (let i = editorIndex + 1; i < editorQueue.length; i++) {
                        if (editorStatus[editorQueue[i].articulo_id]?.state !== 'published') {
                            nextPendingIndex = i;
                            break;
                        }
                    }
                    if (nextPendingIndex === -1) {
                        for (let i = 0; i < editorIndex; i++) {
                            if (editorStatus[editorQueue[i].articulo_id]?.state !== 'published') {
                                nextPendingIndex = i;
                                break;
                            }
                        }
                    }

                    return (
                        <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/60 p-4 overflow-y-auto">
                            <div className="w-full max-w-4xl bg-[var(--bg)] border border-[var(--border)] rounded-2xl shadow-2xl overflow-hidden my-6">
                                {/* Header único unificado (sin anidación) */}
                                <div className="px-5 py-3 border-b border-[var(--border)] bg-[var(--surface)] space-y-2.5">
                                    <div className="flex flex-wrap items-center justify-between gap-3">
                                        <div className="min-w-0">
                                            <div className="flex flex-wrap items-center gap-2">
                                                <h3 className="text-sm font-bold text-[var(--text)]">
                                                    Publicar SKU <span className="font-mono">{activeTarget.sku}</span>
                                                </h3>
                                                {isMulti && (
                                                    <span className="px-2 py-0.5 rounded-full bg-[var(--accent)]/15 text-[var(--accent)] text-[11px] font-bold font-mono">
                                                        {editorIndex + 1} de {editorQueue.length}
                                                    </span>
                                                )}
                                                {isMulti && (
                                                    <span className="text-[11px] text-[var(--text-muted)] font-mono">
                                                        {publishedCount} publicados · {pendingCount} pendientes
                                                    </span>
                                                )}
                                            </div>
                                            <p className="text-xs text-[var(--text-muted)] truncate max-w-xl">
                                                {activeTarget.nombre}
                                            </p>
                                        </div>

                                        <div className="flex items-center gap-1.5">
                                            {isMulti && (
                                                <>
                                                    <Btn
                                                        size="sm"
                                                        variant="ghost"
                                                        disabled={editorBusy || editorIndex <= 0}
                                                        onClick={() => setEditorIndex((i) => Math.max(0, i - 1))}
                                                    >
                                                        ← Anterior
                                                    </Btn>
                                                    <Btn
                                                        size="sm"
                                                        variant="ghost"
                                                        disabled={editorBusy || editorIndex >= editorQueue.length - 1}
                                                        onClick={() => setEditorIndex((i) => Math.min(editorQueue.length - 1, i + 1))}
                                                    >
                                                        Siguiente →
                                                    </Btn>
                                                </>
                                            )}
                                            <button
                                                type="button"
                                                disabled={editorBusy}
                                                onClick={cerrarEditor}
                                                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold text-[var(--text-muted)] hover:bg-[var(--surface-2)] hover:text-[var(--text)] disabled:opacity-50"
                                            >
                                                <X className="w-4 h-4" /> {editorBusy ? 'Publicando…' : 'Cerrar'}
                                            </button>
                                        </div>
                                    </div>

                                    {editorOmittedSkus.length > 0 && (
                                        <div className="px-3 py-1.5 rounded-lg bg-amber-500/10 border border-amber-500/30 text-[11px] text-amber-600 flex items-center gap-1.5">
                                            <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                                            <span>
                                                Se omitieron {editorOmittedSkus.length} SKU(s) por error al preparar: <span className="font-mono font-semibold">{editorOmittedSkus.join(', ')}</span>
                                            </span>
                                        </div>
                                    )}

                                    {isMulti && (
                                        <div className="flex items-center gap-1.5 overflow-x-auto pb-1 whitespace-nowrap">
                                            {editorQueue.map((item, idx) => {
                                                const st = editorStatus[item.articulo_id];
                                                const isActive = idx === editorIndex;
                                                const badge =
                                                    st?.state === 'published'
                                                        ? '✓'
                                                        : st?.state === 'partial'
                                                            ? `⚠ ${st.okCount}/${st.totalCount}`
                                                            : st?.state === 'error'
                                                                ? '✗'
                                                                : '';
                                                const tone =
                                                    st?.state === 'published'
                                                        ? 'border-[var(--ok)]/50 bg-[var(--ok)]/10 text-[var(--ok)]'
                                                        : st?.state === 'partial'
                                                            ? 'border-amber-500/50 bg-amber-500/10 text-amber-600'
                                                            : st?.state === 'error'
                                                                ? 'border-[var(--err)]/50 bg-[var(--err)]/10 text-[var(--err)]'
                                                                : 'border-[var(--border)] bg-[var(--bg)] text-[var(--text-muted)]';
                                                return (
                                                    <button
                                                        key={item.articulo_id}
                                                        type="button"
                                                        disabled={editorBusy}
                                                        onClick={() => setEditorIndex(idx)}
                                                        className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md border text-[11px] font-mono transition-colors disabled:opacity-50 ${tone} ${
                                                            isActive ? 'ring-2 ring-[var(--accent)] font-bold' : 'hover:border-[var(--accent)]/60'
                                                        }`}
                                                        title={item.nombre}
                                                    >
                                                        <span>{item.sku}</span>
                                                        {badge && <span>{badge}</span>}
                                                    </button>
                                                );
                                            })}
                                        </div>
                                    )}
                                </div>

                                <div className="p-4 space-y-3">
                                    {activeStatus?.state === 'published' && (
                                        <div className="px-3.5 py-2 rounded-lg bg-[var(--ok)]/10 border border-[var(--ok)]/30 text-xs text-[var(--ok)] font-semibold flex items-center gap-2">
                                            <CheckCircle2 className="w-4 h-4 shrink-0" />
                                            <span>
                                                Ya publicado en esta sesión{activeStatus.itemIds.length > 0 ? ` (${activeStatus.itemIds.join(', ')})` : ''}
                                            </span>
                                        </div>
                                    )}
                                    {activeStatus?.state === 'partial' && (
                                        <div className="px-3.5 py-2 rounded-lg bg-amber-500/10 border border-amber-500/30 text-xs text-amber-600 font-semibold flex items-center gap-2">
                                            <AlertCircle className="w-4 h-4 shrink-0" />
                                            <span>
                                                Publicación parcial ({activeStatus.okCount}/{activeStatus.totalCount} tienda(s) OK){activeStatus.itemIds.length > 0 ? ` · ${activeStatus.itemIds.join(', ')}` : ''}
                                            </span>
                                        </div>
                                    )}

                                    {/*
                                      CRÍTICO: key={activeTarget.articulo_id} obliga a React a desmontar/remozar
                                      PublishPanel al cambiar de SKU en el carrusel 1..N, evitando fuga de
                                      overrides (precio, stock, título, descripción, fotos, preview/result).
                                    */}
                                    <PublishPanel
                                        key={activeTarget.articulo_id}
                                        modalMode
                                        articulo_id={activeTarget.articulo_id}
                                        ficha_id={activeTarget.ficha_id}
                                        nombreArticulo={activeTarget.nombre}
                                        codigoUniversal={activeTarget.codigo_universal}
                                        imagenesBase={activeTarget.imagenes}
                                        initialSelectedAccounts={selectedAccounts}
                                        initialListingType={listingType}
                                        initialCreatePaused={publishPaused}
                                        initialAutoSearchCatalog={autoSearchCatalog}
                                        initialWarrantyTime={warrantyTime}
                                        onBusyChange={setEditorBusy}
                                        onPublished={(results) => handleEditorPublished(activeTarget, results)}
                                    />
                                </div>

                                {activeStatus && (activeStatus.state === 'published' || activeStatus.state === 'partial') && (
                                    <div className="px-5 py-3 border-t border-[var(--border)] bg-[var(--surface)] flex flex-wrap items-center justify-between gap-2">
                                        <span className="text-xs text-[var(--text-muted)]">
                                            {publishedCount} de {editorQueue.length} SKU(s) completados en esta sesión.
                                        </span>
                                        {nextPendingIndex !== -1 ? (
                                            <Btn
                                                size="sm"
                                                disabled={editorBusy}
                                                onClick={() => setEditorIndex(nextPendingIndex)}
                                            >
                                                Siguiente pendiente: SKU {editorQueue[nextPendingIndex].sku} ({nextPendingIndex + 1} de {editorQueue.length}) →
                                            </Btn>
                                        ) : (
                                            <button
                                                type="button"
                                                disabled={editorBusy}
                                                onClick={cerrarEditor}
                                                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-[var(--ok)] text-white text-xs font-bold hover:brightness-110 disabled:opacity-50"
                                            >
                                                <CheckCircle2 className="w-3.5 h-3.5" />
                                                Todo publicado ({editorQueue.length}/{editorQueue.length}) — Cerrar
                                            </button>
                                        )}
                                    </div>
                                )}
                            </div>
                        </div>
                    );
                })()}
            </Page>
        </div>
    );
}
