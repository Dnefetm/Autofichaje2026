"use client";

import React, { useState, useEffect, useMemo } from 'react';
import { supabase } from '@/lib/supabase';
import { PageHeader } from '@/components/ui/PageHeader';
import { Card } from '@/components/ui/Card';
import { Btn } from '@/components/ui/Btn';
import { Page } from '@/components/ui/Page';
import { resolvePublishableImageUrls } from '@/lib/image-utils';
import { Search, Package, CheckCircle2, RefreshCw, AlertCircle, Image as ImageIcon } from 'lucide-react';

interface Articulo {
    articulo_id: string;
    nombre: string;
    marca: string | null;
    modelo: string | null;
    codigo_universal: string | null;
    codigo_sat?: string | null;
    url_imagen?: string | null;
    imagenes?: string[] | null;
    atributos_especificos?: Record<string, any> | null;
}

interface PublishJob {
    id: string;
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

const PAGE_SIZE = 50;

export default function PublicarLotePage() {
    const [accounts, setAccounts] = useState<{ id: string; account_name: string }[]>([]);
    const [accountId, setAccountId] = useState<string>('');
    const [articulos, setArticulos] = useState<Articulo[]>([]);
    const [page, setPage] = useState(1);
    const [totalArticulos, setTotalArticulos] = useState(0);
    const [busqueda, setBusqueda] = useState('');
    const [soloSinPublicar, setSoloSinPublicar] = useState(false);
    const [loading, setLoading] = useState(false);
    const [enviando, setEnviando] = useState(false);
    const [resultado, setResultado] = useState<any>(null);
    const [error, setError] = useState<string | null>(null);
    // articulo_id -> stock (string editable)
    const [seleccion, setSeleccion] = useState<Record<string, string>>({});

    // Estado de publicaciones existentes y cola de jobs
    const [publicados, setPublicados] = useState<Record<string, string[]>>({});
    const [queueJobs, setQueueJobs] = useState<PublishJob[]>([]);
    const [queueCounts, setQueueCounts] = useState<QueueCounts>({ pending: 0, processing: 0, completed: 0, failed: 0 });
    const [loadingQueue, setLoadingQueue] = useState(false);

    useEffect(() => {
        const sp = new URLSearchParams(window.location.search);
        const initialMarca = (sp.get('marca') || '').trim();
        if (initialMarca) setBusqueda(initialMarca);

        supabase
            .from('marketplace_configs')
            .select('id, account_name')
            .eq('is_active', true)
            .then(({ data }) => {
                if (data?.length) {
                    setAccounts(data);
                    setAccountId(data[0].id);
                }
            });
        cargar(initialMarca, 1);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    async function cargarCola(acct: string = accountId, list: Articulo[] = articulos) {
        if (!acct) return;
        setLoadingQueue(true);
        try {
            const qs = new URLSearchParams({ account_id: acct });
            if (list.length > 0) {
                qs.set('articulo_ids', list.map((a) => a.articulo_id).slice(0, PAGE_SIZE).join(','));
            }
            const res = await fetch(`/api/publish/batch?${qs.toString()}`);
            const d = await res.json();
            if (d.ok) {
                setQueueJobs(d.jobs || []);
                if (d.counts) setQueueCounts(d.counts);
                if (d.publicados) setPublicados(d.publicados);
            }
        } catch {
            // No bloquear la página si falla el refresco de cola
        } finally {
            setLoadingQueue(false);
        }
    }

    useEffect(() => {
        if (!accountId) return;
        cargarCola(accountId, articulos);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [accountId, articulos]);

    async function cargar(term: string, targetPage: number = 1) {
        setLoading(true);
        setError(null);
        const cleanPage = Math.max(1, targetPage);
        const from = (cleanPage - 1) * PAGE_SIZE;
        const to = from + PAGE_SIZE - 1;
        let q = supabase
            .from('articulos')
            .select('articulo_id, nombre, marca, modelo, codigo_universal, codigo_sat, url_imagen, imagenes, atributos_especificos', { count: 'exact' })
            .order('nombre', { ascending: true })
            .range(from, to);
        if (term.trim()) {
            const t = term.trim();
            q = q.or(`nombre.ilike.%${t}%,marca.ilike.%${t}%,modelo.ilike.%${t}%,codigo_universal.ilike.%${t}%`);
        }
        const { data, count, error: err } = await q;
        if (err) {
            setError(err.message);
        } else {
            setArticulos((data as Articulo[]) || []);
            setPage(cleanPage);
            setTotalArticulos(typeof count === 'number' ? count : ((data as Articulo[]) || []).length);
        }
        setLoading(false);
    }

    const hasMore = page * PAGE_SIZE < totalArticulos;

    const visibles = useMemo(() => {
        if (!soloSinPublicar) return articulos;
        return articulos.filter((a) => !(publicados[a.articulo_id]?.length > 0));
    }, [articulos, soloSinPublicar, publicados]);

    function toggle(articuloId: string) {
        setSeleccion((prev) => {
            const next = { ...prev };
            if (next[articuloId] !== undefined) delete next[articuloId];
            else next[articuloId] = '';
            return next;
        });
    }

    const todosVisiblesSeleccionados = visibles.length > 0 && visibles.every((a) => seleccion[a.articulo_id] !== undefined);
    function toggleTodosVisibles() {
        setSeleccion((prev) => {
            const next = { ...prev };
            if (todosVisiblesSeleccionados) {
                for (const a of visibles) delete next[a.articulo_id];
            } else {
                for (const a of visibles) {
                    if (next[a.articulo_id] === undefined) next[a.articulo_id] = '';
                }
            }
            return next;
        });
    }

    function setStock(articuloId: string, valor: string) {
        setSeleccion((prev) => ({ ...prev, [articuloId]: valor }));
    }

    function seleccionados() {
        return Object.entries(seleccion).filter(([, stock]) => stock.trim() === '' || (!isNaN(Number(stock)) && Number(stock) >= 0));
    }

    async function publicarLote() {
        if (!accountId) { setError('Selecciona una cuenta MeLi'); return; }
        const items = seleccionados().map(([articulo_id, stock]) => ({
            articulo_id,
            marketplace_id: accountId,
            ...(stock.trim() !== '' ? { stock_override: Number(stock) } : {}),
            listing_type_id: 'gold_special',
        }));
        if (items.length === 0) { setError('Selecciona al menos un artículo'); return; }

        setEnviando(true);
        setError(null);
        setResultado(null);
        try {
            const res = await fetch('/api/publish/batch', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ items }),
            });
            const data = await res.json();
            setResultado({ status: res.status, ...data });
            if (res.ok) {
                setSeleccion({});
                await cargarCola(accountId, articulos);
            }
        } catch (e: any) {
            setError(e.message);
        } finally {
            setEnviando(false);
        }
    }

    return (
        <div className="flex-1 overflow-auto bg-[var(--bg)] min-h-screen">
            <Page>
                <PageHeader
                    title="Publicar en lote"
                    description="Selecciona artículos y deja el stock en Auto (usa política del proveedor o inventario físico) o fija un valor manual. Se encolan y el worker los publica uno por uno."
                    actions={<></>}
                />

                <Card className="p-4 space-y-4">
                    {/* Cuenta destino */}
                    <div className="flex flex-wrap items-end gap-3">
                        <div>
                            <label className="text-[10px] font-bold uppercase text-[var(--text-faint)] tracking-wider block mb-1.5">Cuenta de destino</label>
                            <select
                                value={accountId}
                                onChange={(e) => setAccountId(e.target.value)}
                                className="px-3 py-2 text-sm border border-[var(--border)] rounded-lg bg-[var(--surface)] focus:ring-2 focus:ring-[var(--accent)]"
                            >
                                {accounts.map((a) => (
                                    <option key={a.id} value={a.id}>{a.account_name}</option>
                                ))}
                            </select>
                        </div>

                        {/* Buscador */}
                        <div className="relative flex-1 min-w-[220px]">
                            <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-[var(--text-faint)]" />
                            <input
                                type="text"
                                placeholder="Buscar por nombre, marca, modelo o GTIN…"
                                value={busqueda}
                                onChange={(e) => setBusqueda(e.target.value)}
                                onKeyDown={(e) => e.key === 'Enter' && cargar(busqueda, 1)}
                                className="w-full pl-9 pr-3 py-2.5 text-sm border border-[var(--border)] rounded-lg bg-[var(--surface)] focus:ring-2 focus:ring-[var(--accent)]"
                            />
                        </div>
                        <Btn variant="ghost" onClick={() => cargar(busqueda, 1)} disabled={loading}>Buscar</Btn>
                        <Btn onClick={publicarLote} disabled={enviando || seleccionados().length === 0} loading={enviando}>
                            Publicar lote ({seleccionados().length})
                        </Btn>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--text-muted)]">
                        <label className="inline-flex items-center gap-1.5 cursor-pointer">
                            <input
                                type="checkbox"
                                checked={soloSinPublicar}
                                onChange={(e) => setSoloSinPublicar(e.target.checked)}
                                className="rounded text-[var(--accent)]"
                            />
                            <span>Solo sin publicar en esta cuenta</span>
                        </label>
                        <span className="text-[var(--text-faint)]">
                            Página {page} · Mostrando {visibles.length} de {articulos.length} en página (total catálogo: {totalArticulos})
                        </span>
                    </div>

                    {error && <p className="text-sm text-[var(--err)]">{error}</p>}
                    {resultado && (
                        <div className="p-3 bg-[var(--ok)]/10 border border-[var(--ok)]/30 rounded-lg">
                            <p className="text-sm text-[var(--ok)] font-semibold flex items-center gap-1.5">
                                <CheckCircle2 className="w-4 h-4" /> {resultado.enqueued ?? 0} publicación(es) encolada(s) y worker activado.
                            </p>
                        </div>
                    )}

                    {/* Tabla */}
                    <div className="overflow-x-auto border border-[var(--border)] rounded-lg">
                        <table className="w-full text-left text-sm">
                            <thead className="bg-[var(--bg)] text-[var(--text-muted)] border-b border-[var(--border)]">
                                <tr>
                                    <th className="px-3 py-2 text-xs uppercase w-8">
                                        <input
                                            type="checkbox"
                                            checked={todosVisiblesSeleccionados}
                                            disabled={visibles.length === 0}
                                            onChange={toggleTodosVisibles}
                                            title="Seleccionar todos los visibles"
                                            className="w-4 h-4 rounded text-[var(--accent)]"
                                        />
                                    </th>
                                    <th className="px-3 py-2 text-xs uppercase">Artículo</th>
                                    <th className="px-3 py-2 text-xs uppercase">Marca / Modelo</th>
                                    <th className="px-3 py-2 text-xs uppercase">GTIN</th>
                                    <th className="px-3 py-2 text-xs uppercase">Listo</th>
                                    <th className="px-3 py-2 text-xs uppercase w-28">Stock inicial</th>
                                </tr>
                            </thead>
                            <tbody className="divide-y divide-[var(--border)]">
                                {loading ? (
                                    <tr><td colSpan={6} className="px-4 py-8 text-center text-[var(--text-faint)]">Cargando…</td></tr>
                                ) : visibles.length === 0 ? (
                                    <tr>
                                        <td colSpan={6} className="px-4 py-8 text-center text-[var(--text-faint)]">
                                            {soloSinPublicar && articulos.length > 0 && hasMore
                                                ? 'Todos los artículos de esta página ya están publicados — avanza a la siguiente página.'
                                                : 'Sin resultados.'}
                                        </td>
                                    </tr>
                                ) : (
                                    visibles.map((a) => {
                                        const selected = seleccion[a.articulo_id] !== undefined;
                                        const imgs = resolvePublishableImageUrls([
                                            a.url_imagen,
                                            ...(Array.isArray(a.imagenes) ? a.imagenes : []),
                                        ]);
                                        const compatsCount = Array.isArray(a.atributos_especificos?.compatibilidades)
                                            ? a.atributos_especificos!.compatibilidades.length
                                            : 0;
                                        const pubIds = publicados[a.articulo_id] || [];
                                        return (
                                            <tr key={a.articulo_id} className="hover:bg-[var(--bg)]/60">
                                                <td className="px-3 py-2">
                                                    <input type="checkbox" checked={selected} onChange={() => toggle(a.articulo_id)} className="w-4 h-4 rounded text-[var(--accent)]" />
                                                </td>
                                                <td className="px-3 py-2 max-w-xs">
                                                    <div className="flex items-start gap-2">
                                                        <Package className="w-4 h-4 text-[var(--text-faint)] mt-0.5 shrink-0" />
                                                        <span className="line-clamp-2 leading-tight">{a.nombre}</span>
                                                    </div>
                                                </td>
                                                <td className="px-3 py-2 text-xs text-[var(--text-muted)]">
                                                    {[a.marca, a.modelo].filter(Boolean).join(' · ') || '—'}
                                                </td>
                                                <td className="px-3 py-2 text-xs font-mono text-[var(--text-faint)]">{a.codigo_universal || '—'}</td>
                                                <td className="px-3 py-2">
                                                    <div className="flex flex-wrap items-center gap-1 text-[10px] font-semibold">
                                                        {imgs.length > 0 ? (
                                                            <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-[var(--ok)]/10 text-[var(--ok)]">
                                                                <ImageIcon className="w-2.5 h-2.5" /> {imgs.length}
                                                            </span>
                                                        ) : (
                                                            <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-[var(--err)]/10 text-[var(--err)]">
                                                                Sin img
                                                            </span>
                                                        )}
                                                        {compatsCount > 0 && (
                                                            <span className="px-1.5 py-0.5 rounded bg-[var(--accent)]/10 text-[var(--accent)]">
                                                                {compatsCount} compats
                                                            </span>
                                                        )}
                                                        {a.codigo_sat && (
                                                            <span className="px-1.5 py-0.5 rounded bg-[var(--bg)] border border-[var(--border)] text-[var(--text-muted)]">
                                                                SAT
                                                            </span>
                                                        )}
                                                        {pubIds.length > 0 && (
                                                            <span className="px-1.5 py-0.5 rounded bg-blue-500/10 text-blue-600 font-mono">
                                                                {pubIds[0]}
                                                            </span>
                                                        )}
                                                    </div>
                                                </td>
                                                <td className="px-3 py-2">
                                                    <input
                                                        type="number"
                                                        min="0"
                                                        disabled={!selected}
                                                        placeholder="Auto"
                                                        value={selected ? seleccion[a.articulo_id] : ''}
                                                        onChange={(e) => setStock(a.articulo_id, e.target.value)}
                                                        className="w-full px-2 py-1.5 text-sm border border-[var(--border)] rounded-md bg-[var(--surface)] font-mono disabled:opacity-40"
                                                    />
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
                                disabled={loading || page <= 1}
                                onClick={() => cargar(busqueda, page - 1)}
                            >
                                ← Anterior
                            </Btn>
                            <Btn
                                size="sm"
                                variant="ghost"
                                disabled={loading || !hasMore}
                                onClick={() => cargar(busqueda, page + 1)}
                            >
                                Siguiente →
                            </Btn>
                        </div>
                    </div>
                </Card>

                {/* Monitor compacto de cola publish_item */}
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
                        <Btn size="sm" variant="ghost" onClick={() => cargarCola()} loading={loadingQueue}>
                            <RefreshCw className="w-3.5 h-3.5 mr-1" /> Actualizar cola
                        </Btn>
                    </div>

                    {queueJobs.length === 0 ? (
                        <p className="text-xs text-[var(--text-faint)]">No hay jobs recientes en la cola `publish_item`.</p>
                    ) : (
                        <div className="overflow-x-auto border border-[var(--border)] rounded-lg">
                            <table className="w-full text-left text-xs">
                                <thead className="bg-[var(--bg)] text-[var(--text-muted)] border-b border-[var(--border)]">
                                    <tr>
                                        <th className="px-3 py-1.5 uppercase">Artículo / Fuente</th>
                                        <th className="px-3 py-1.5 uppercase">Estado</th>
                                        <th className="px-3 py-1.5 uppercase">Intentos</th>
                                        <th className="px-3 py-1.5 uppercase">Detalle</th>
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-[var(--border)]">
                                    {queueJobs.slice(0, 15).map((j) => (
                                        <tr key={j.id}>
                                            <td className="px-3 py-1.5 font-mono">{j.payload?.articulo_id || j.payload?.source_item_id || j.id.slice(0, 8)}</td>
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
                                            <td className="px-3 py-1.5 max-w-md truncate text-[var(--text-muted)]">
                                                {j.error_log ? (
                                                    <span className="inline-flex items-center gap-1 text-[var(--err)]" title={j.error_log}>
                                                        <AlertCircle className="w-3 h-3 shrink-0" /> {j.error_log}
                                                    </span>
                                                ) : j.processed_at ? new Date(j.processed_at).toLocaleString() : 'En espera'}
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    )}
                </Card>
            </Page>
        </div>
    );
}
