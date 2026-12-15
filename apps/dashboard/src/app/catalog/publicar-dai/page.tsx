"use client";

import React, { useState, useEffect, useRef } from 'react';
import { PageHeader } from '@/components/ui/PageHeader';
import { Card } from '@/components/ui/Card';
import { Btn } from '@/components/ui/Btn';
import { Page } from '@/components/ui/Page';
import { Search, CheckCircle2, ExternalLink, Layers, Square, ArrowRight } from 'lucide-react';
import Link from 'next/link';

interface FilaDai {
    sku_proveedor: string;
    descripcion: string;
    valor: number;
    codigo_barra: string;
    codigo_sat?: string | null;
    ficha_articulo_id: string | null;
}

interface LoteProgress {
    running: boolean;
    total: number;
    procesados: number;
    exitosos: number;
    errores: number;
    actual: string | null;
    cancelado: boolean;
}

export default function PublicarDaiPage() {
    const [filas, setFilas] = useState<FilaDai[]>([]);
    const [totalDisponible, setTotalDisponible] = useState<number | null>(null);
    const [page, setPage] = useState(1);
    const [hasMore, setHasMore] = useState(false);
    const [busqueda, setBusqueda] = useState('');
    const [soloSinFicha, setSoloSinFicha] = useState(false);
    const [minCosto, setMinCosto] = useState('');
    const [conEan, setConEan] = useState(false);
    const [conSat, setConSat] = useState(false);

    const [loading, setLoading] = useState(false);
    const [preparando, setPreparando] = useState<string | null>(null);
    const [resultado, setResultado] = useState<Record<string, any>>({});
    const [error, setError] = useState<string | null>(null);
    const [proveedor, setProveedor] = useState('DAI Autopartes');

    const [seleccionados, setSeleccionados] = useState<Set<string>>(new Set());
    const [incluir360, setIncluir360] = useState(true);
    const [lote, setLote] = useState<LoteProgress>({
        running: false,
        total: 0,
        procesados: 0,
        exitosos: 0,
        errores: 0,
        actual: null,
        cancelado: false,
    });
    const cancelRef = useRef(false);

    useEffect(() => {
        const sp = new URLSearchParams(window.location.search);
        const p = sp.get('proveedor') || 'DAI Autopartes';
        setProveedor(p);
        cargar('', p, undefined, 1);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    async function cargar(
        term: string,
        prov: string = proveedor,
        overrides?: { soloSinFicha?: boolean; minCosto?: string; conEan?: boolean; conSat?: boolean },
        targetPage: number = 1,
    ) {
        setLoading(true); setError(null);
        const effSoloSin = overrides?.soloSinFicha ?? soloSinFicha;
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
            // Mantener solo selecciones presentes en la lista visible actual
            const visibles = new Set(list.map((f) => f.sku_proveedor));
            setSeleccionados((prev) => new Set(Array.from(prev).filter((s) => visibles.has(s))));
        } catch (e: any) {
            setError(e.message);
        } finally {
            setLoading(false);
        }
    }

    async function preparar(sku: string) {
        setPreparando(sku); setError(null);
        try {
            const r = await fetch('/api/dai/preparar', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ sku, proveedor }),
            });
            const d = await r.json();
            setResultado((prev) => ({ ...prev, [sku]: d }));
            if (d.ok && d.articulo_id) {
                setFilas((prev) => prev.map((x) => x.sku_proveedor === sku ? { ...x, ficha_articulo_id: d.articulo_id } : x));
            }
            if (d.alias_error) setError(`Error al vincular el alias: ${d.alias_error}`);
        } catch (e: any) {
            setError(e.message);
        } finally {
            setPreparando(null);
        }
    }

    async function prepararLote() {
        const skus = filas.map((f) => f.sku_proveedor).filter((s) => seleccionados.has(s));
        if (skus.length === 0 || lote.running) return;
        cancelRef.current = false;
        setError(null);
        setLote({ running: true, total: skus.length, procesados: 0, exitosos: 0, errores: 0, actual: skus[0], cancelado: false });

        let okCount = 0;
        let errCount = 0;
        let doneCount = 0;

        for (const sku of skus) {
            if (cancelRef.current) break;
            setLote({ running: true, total: skus.length, procesados: doneCount, exitosos: okCount, errores: errCount, actual: sku, cancelado: false });
            try {
                const rp = await fetch('/api/dai/preparar', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ sku, proveedor }),
                });
                const dp = await rp.json();
                let merged = dp;
                if (dp.ok && dp.articulo_id && !dp.alias_error) {
                    setFilas((prev) => prev.map((x) => x.sku_proveedor === sku ? { ...x, ficha_articulo_id: dp.articulo_id } : x));
                    if (incluir360 && proveedor === 'DAI Autopartes' && dp.w360) {
                        try {
                            const r360 = await fetch('/api/dai/capturar-360', {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ codigo: sku, articulo_id: dp.articulo_id }),
                            });
                            const d360 = await r360.json();
                            merged = { ...dp, capturadas360: d360.capturadas, frames360: d360.frames_disponibles };
                        } catch { /* no abortar lote si falla 360 opcional */ }
                    }
                    okCount++;
                } else {
                    if (dp.ok && dp.articulo_id) {
                        setFilas((prev) => prev.map((x) => x.sku_proveedor === sku ? { ...x, ficha_articulo_id: dp.articulo_id } : x));
                        merged = { ...dp, ok: false, error: `Error al vincular alias: ${dp.alias_error}` };
                    }
                    errCount++;
                }
                setResultado((prev) => ({ ...prev, [sku]: merged }));
            } catch (e: any) {
                errCount++;
                setResultado((prev) => ({ ...prev, [sku]: { ok: false, error: e?.message || 'Error de red' } }));
            }
            doneCount++;
        }

        setLote({
            running: false,
            total: skus.length,
            procesados: doneCount,
            exitosos: okCount,
            errores: errCount,
            actual: null,
            cancelado: cancelRef.current,
        });
    }

    function artIdDe(sku: string): string | null {
        return resultado[sku]?.articulo_id || filas.find((x) => x.sku_proveedor === sku)?.ficha_articulo_id || null;
    }

    function toggleSku(sku: string) {
        setSeleccionados((prev) => {
            const next = new Set(prev);
            if (next.has(sku)) next.delete(sku);
            else next.add(sku);
            return next;
        });
    }

    const todosVisiblesSeleccionados = filas.length > 0 && filas.every((f) => seleccionados.has(f.sku_proveedor));
    function toggleTodosVisibles() {
        if (todosVisiblesSeleccionados) {
            setSeleccionados(new Set());
        } else {
            setSeleccionados(new Set(filas.map((f) => f.sku_proveedor)));
        }
    }

    async function borrar(sku: string) {
        const artId = artIdDe(sku);
        if (!artId) return;
        if (!confirm(`¿Borrar la ficha del código ${sku} del catálogo? Podrás prepararlo de nuevo desde cero.`)) return;
        setPreparando(sku); setError(null);
        try {
            const r = await fetch(`/api/catalog/${artId}`, { method: 'DELETE' });
            const d = await r.json();
            if (!d.ok) { setError(d.error || 'No se pudo borrar'); return; }
            setResultado((prev) => { const n = { ...prev }; delete n[sku]; return n; });
            setFilas((prev) => prev.map((x) => x.sku_proveedor === sku ? { ...x, ficha_articulo_id: null } : x));
        } catch (e: any) {
            setError(e.message);
        } finally {
            setPreparando(null);
        }
    }

    async function capturar360(sku: string) {
        setPreparando(sku); setError(null);
        try {
            let artId = artIdDe(sku);
            if (!artId) {
                const rp = await fetch('/api/dai/preparar', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sku, proveedor }) });
                const dp = await rp.json();
                if (!dp.ok) throw new Error(dp.error);
                artId = dp.articulo_id;
                setResultado((prev) => ({ ...prev, [sku]: dp }));
                setFilas((prev) => prev.map((x) => x.sku_proveedor === sku ? { ...x, ficha_articulo_id: dp.articulo_id } : x));
            }
            const r = await fetch('/api/dai/capturar-360', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ codigo: sku, articulo_id: artId }) });
            const d = await r.json();
            if (!d.ok) { setError(d.error || 'Error al capturar 360'); return; }
            if (d.capturadas === 0) setError(`No se capturó ningún frame (${d.frames_disponibles ?? 0} disponibles). Verifica que el código tenga vista 360 en DAI.`);
            setResultado((prev) => ({ ...prev, [sku]: { ...(prev[sku] || {}), capturadas360: d.capturadas, frames360: d.frames_disponibles } }));
        } catch (e: any) {
            setError(e.message);
        } finally {
            setPreparando(null);
        }
    }

    const marcaLote = proveedor === 'DAI Autopartes' ? 'DAI' : proveedor;

    return (
        <div className="flex-1 overflow-auto bg-[var(--bg)] min-h-screen">
            <Page>
                <PageHeader
                    title="Publicar desde lista de precios"
                    description={`Proveedor: ${proveedor} · Prepara fichas individuales o por lote antes de enviar a publicación masiva.`}
                    actions={
                        <Link href={`/catalog/publicar-lote?marca=${encodeURIComponent(marcaLote)}`}>
                            <Btn size="sm" variant="ghost">
                                Ir a Publicar en Lote <ArrowRight className="w-3.5 h-3.5 ml-1" />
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
                            placeholder="Buscar por código o descripción…"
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
                                    checked={soloSinFicha}
                                    onChange={(e) => { setSoloSinFicha(e.target.checked); cargar(busqueda, proveedor, { soloSinFicha: e.target.checked }); }}
                                    className="rounded text-[var(--accent)]"
                                />
                                <span>Solo sin ficha</span>
                            </label>
                            <label className="inline-flex items-center gap-1.5 cursor-pointer">
                                <input
                                    type="checkbox"
                                    checked={conEan}
                                    onChange={(e) => { setConEan(e.target.checked); cargar(busqueda, proveedor, { conEan: e.target.checked }); }}
                                    className="rounded text-[var(--accent)]"
                                />
                                <span>Con EAN</span>
                            </label>
                            <label className="inline-flex items-center gap-1.5 cursor-pointer">
                                <input
                                    type="checkbox"
                                    checked={conSat}
                                    onChange={(e) => { setConSat(e.target.checked); cargar(busqueda, proveedor, { conSat: e.target.checked }); }}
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

                    {/* Barra de preparación en lote */}
                    <div className="flex flex-wrap items-center justify-between gap-3 p-3 rounded-lg border border-[var(--border)] bg-[var(--bg)]/60">
                        <div className="flex flex-wrap items-center gap-3 text-xs">
                            <span className="font-semibold flex items-center gap-1.5">
                                <Layers className="w-4 h-4 text-[var(--accent)]" />
                                Seleccionados: {seleccionados.size}
                            </span>
                            {proveedor === 'DAI Autopartes' && (
                                <label className="inline-flex items-center gap-1.5 cursor-pointer text-[var(--text-muted)]">
                                    <input
                                        type="checkbox"
                                        checked={incluir360}
                                        disabled={lote.running}
                                        onChange={(e) => setIncluir360(e.target.checked)}
                                        className="rounded text-[var(--accent)]"
                                    />
                                    <span>Incluir 360 si está disponible</span>
                                </label>
                            )}
                        </div>
                        <div className="flex items-center gap-2">
                            {lote.running ? (
                                <Btn size="sm" variant="ghost" onClick={() => { cancelRef.current = true; }}>
                                    <Square className="w-3.5 h-3.5 mr-1 text-[var(--err)]" /> Detener
                                </Btn>
                            ) : (
                                <Btn size="sm" onClick={prepararLote} disabled={seleccionados.size === 0 || loading}>
                                    Preparar seleccionados ({seleccionados.size})
                                </Btn>
                            )}
                        </div>
                    </div>

                    {(lote.running || lote.total > 0) && (
                        <div className="p-3 rounded-lg border border-[var(--border)] bg-[var(--surface)] space-y-1.5 text-xs">
                            <div className="flex items-center justify-between">
                                <span className="font-semibold">
                                    {lote.running
                                        ? `Preparando SKU ${lote.actual || ''} (${lote.procesados}/${lote.total})…`
                                        : lote.cancelado
                                            ? `Lote detenido por usuario (${lote.procesados}/${lote.total})`
                                            : `Lote completado (${lote.procesados}/${lote.total})`}
                                </span>
                                <span className="font-mono">
                                    <span className="text-[var(--ok)]">{lote.exitosos} OK</span>
                                    {lote.errores > 0 && <span className="text-[var(--err)] ml-2">{lote.errores} errores</span>}
                                </span>
                            </div>
                            <div className="w-full h-2 bg-[var(--bg)] rounded overflow-hidden">
                                <div
                                    className="h-full bg-[var(--accent)] transition-all"
                                    style={{ width: `${lote.total > 0 ? Math.round((lote.procesados / lote.total) * 100) : 0}%` }}
                                />
                            </div>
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
                                            title="Seleccionar todos los visibles"
                                            className="rounded text-[var(--accent)]"
                                        />
                                    </th>
                                    <th className="px-3 py-2 text-xs uppercase">Código</th>
                                    <th className="px-3 py-2 text-xs uppercase">Descripción</th>
                                    <th className="px-3 py-2 text-xs uppercase">EAN</th>
                                    <th className="px-3 py-2 text-xs uppercase">SAT</th>
                                    <th className="px-3 py-2 text-xs uppercase">Costo</th>
                                    <th className="px-3 py-2 text-xs uppercase">Ficha</th>
                                    <th className="px-3 py-2 text-xs uppercase text-right">Acción</th>
                                </tr>
                            </thead>
                            <tbody className="divide-y divide-[var(--border)]">
                                {loading ? (
                                    <tr><td colSpan={8} className="px-4 py-8 text-center text-[var(--text-faint)]">Cargando…</td></tr>
                                ) : filas.length === 0 ? (
                                    <tr><td colSpan={8} className="px-4 py-8 text-center text-[var(--text-faint)]">Sin resultados.</td></tr>
                                ) : (
                                    filas.map((f) => {
                                        const r = resultado[f.sku_proveedor];
                                        const artId = artIdDe(f.sku_proveedor);
                                        const checked = seleccionados.has(f.sku_proveedor);
                                        return (
                                            <tr key={f.sku_proveedor} className="hover:bg-[var(--bg)]/60">
                                                <td className="px-3 py-2">
                                                    <input
                                                        type="checkbox"
                                                        checked={checked}
                                                        disabled={lote.running}
                                                        onChange={() => toggleSku(f.sku_proveedor)}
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
                                                <td className="px-3 py-2 whitespace-nowrap">
                                                    {artId ? (
                                                        <Link href={`/catalog/${artId}`} className="inline-flex items-center gap-1 text-xs font-semibold text-[var(--ok)] hover:underline">
                                                            <CheckCircle2 className="w-3.5 h-3.5" /> Generada <ExternalLink className="w-3 h-3" />
                                                        </Link>
                                                    ) : (
                                                        <span className="text-[var(--text-faint)]">—</span>
                                                    )}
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
                                                        {artId ? (
                                                            <Btn size="sm" variant="ghost" disabled={lote.running} onClick={() => preparar(f.sku_proveedor)} loading={preparando === f.sku_proveedor} title="Regenerar la ficha desde la web del proveedor">
                                                                Rehacer
                                                            </Btn>
                                                        ) : (
                                                            <Btn size="sm" disabled={lote.running} onClick={() => preparar(f.sku_proveedor)} loading={preparando === f.sku_proveedor}>
                                                                Preparar
                                                            </Btn>
                                                        )}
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
            </Page>
        </div>
    );
}
