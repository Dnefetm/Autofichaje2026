"use client";

/**
 * PublishPanel — Panel de publicación en MeLi (3 etapas)
 *
 * Etapa 1 — Configuración: cuenta, categoría, tipo de listado, imágenes
 * Etapa 2 — Preview (dry_run: true): trace del endpoint sin publicar
 * Etapa 3 — Resultado: éxito (MLM ID + permalink) o error (409/422/500)
 *
 * NO expone force_duplicate. Si hay 409, muestra el item existente.
 */

import { useState, useEffect, useRef } from 'react';
import {
    Send, Eye, ChevronDown, ChevronUp, Plus, Trash2,
    ArrowUp, ArrowDown, Loader2, CheckCircle2, AlertCircle,
    ExternalLink, ImageIcon, Store, Tag, RefreshCw, XCircle, Search, Package
} from 'lucide-react';
import { supabase } from '@/lib/supabase';
import { cn } from '@/lib/utils';
import { toHighResMeliUrl, meetsMeliSize, resolvePublishableImageUrl } from '@/lib/image-utils';
import { AccountDuplicateStatus, CategoryGtinCaps, MatchReason, normalizeGtins } from '@/lib/publish-duplicates';
import { MeliFiscalAttributes, SAT_MEASURE_PRESETS, IEPS_RATES, isValidSatKey } from '@/lib/meli-fiscal';
import { toast } from 'sonner';
import { CatalogComparePanel } from '@/components/catalog-compare-panel';

const DEFAULT_EMPTY_GTIN_REASONS = [
    { id: '17055159', name: 'El producto es un kit o un pack' },
    { id: '17055160', name: 'El producto no tiene código registrado' },
    { id: '17055158', name: 'El producto es una pieza artesanal' },
    { id: '17055161', name: 'Otra razón' },
];

function formatMatchReasonLabel(reason: MatchReason): string {
    switch (reason) {
        case 'exact_articulo': return 'Mismo artículo y piezas en esta cuenta';
        case 'exact_sku': return 'Mismo SKU y tipo de listado en esta cuenta';
        case 'exact_gtin_no_sku': return 'Mismo GTIN en esta cuenta';
        case 'different_listing_type': return 'Ya existe en otro tipo de listado (Clásica / Premium)';
        case 'different_pack': return 'Ya existe en otra presentación / piezas';
        case 'shared_gtin': return 'GTIN compartido con otro SKU — posible error de datos en kit';
    }
}

// -- Tipos --------------------------------------------------------------------
interface Account { id: string; account_name: string; }

type Stage = 'config' | 'preview' | 'result';

/** Datos de una vidriera origen para pre-rellenar la copia entre cuentas. */
export interface SourcePublicacion {
    marketplace_id: string;
    external_item_id: string;
    precio_venta?: number | null;
    stock_publicado?: number | null;
    listing_type_id?: string | null;
    category_id?: string | null;
    free_shipping?: boolean;
    logistic_type?: string | null;
    id_producto_catalogo?: string | null;
    tipo_publicacion?: string | null;
    marca?: string | null;
    modelo?: string | null;
    sku?: string | null;
    gtin?: string | null;
    cantidad_requerida?: number | null;
    initialFiscal?: Partial<MeliFiscalAttributes> | null;
}

export interface PublishResultItem {
    account_name: string;
    status: number;
    ok: boolean;
    item_id?: string | null;
    permalink?: string | null;
    error?: string | null;
}

interface PublishPanelProps {
    articulo_id?: string;
    nombreArticulo?: string;
    /** UUID de fichas_tecnicas — si viene, el backend usa la ficha como fuente principal */
    ficha_id?: string;
    /** URLs de imágenes base para pre-cargar como sugerencias */
    imagenesBase?: string[];
    /** Modo modal: si true, el panel arranca abierto sin el toggle header */
    modalMode?: boolean;
    /** Código universal (EAN/UPC/GTIN) para búsqueda en catálogo MeLi */
    codigoUniversal?: string;
    /** Vidriera origen a copiar/adaptar hacia otra cuenta */
    sourcePublicacion?: SourcePublicacion;
    /** Modo standalone: publicar desde 0 sin artículo del catálogo maestro */
    standaloneMode?: boolean;
    /** Cuentas MeLi preseleccionadas desde el flujo padre (se filtran contra cuentas activas al cargar) */
    initialSelectedAccounts?: string[];
    /** Tipo de publicación inicial heredado del flujo padre */
    initialListingType?: 'gold_special' | 'gold_pro';
    /** Estado inicial pausado heredado del flujo padre */
    initialCreatePaused?: boolean;
    /** Auto-búsqueda en Catálogo MeLi inicial heredada del flujo padre */
    initialAutoSearchCatalog?: boolean;
    /** Garantía inicial heredada del flujo padre ('' = sin override, respeta origen o default backend) */
    initialWarrantyTime?: '1 mes' | '3 meses' | '6 meses' | '12 meses' | 'Sin garantía' | '';
    /** Callback disparado UNA vez al finalizar handlePublish con el resultado por cuenta */
    onPublished?: (results: PublishResultItem[]) => void;
    /** Notifica al contenedor padre si hay una operación en curso (evita desmontar/navegar a media publicación) */
    onBusyChange?: (busy: boolean) => void;
}

// -- Helpers ------------------------------------------------------------------
function PhotoBadge({ url, onUpscale }: { url: string; onUpscale?: (url: string) => void }) {
    const [size, setSize] = useState<{ w: number; h: number } | null>(null);
    const [failed, setFailed] = useState(false);
    const highResUrl = toHighResMeliUrl(url);
    if (failed) return <span className="text-[9px] font-bold text-[var(--err)]">✗ no carga</span>;
    if (!size) {
        return <img src={highResUrl} alt="" className="hidden" onLoad={e => setSize({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })} onError={() => setFailed(true)} />;
    }
    const ok = meetsMeliSize(size);
    if (ok) return <span className="text-[9px] font-bold text-[var(--ok)]">✓ {size.w}×{size.h}</span>;
    return (
        <span className="inline-flex items-center gap-1">
            <span className="text-[9px] font-bold text-[var(--err)]">✗ {size.w}×{size.h}</span>
            {onUpscale && (
                <button onClick={() => onUpscale(url)} className="text-[9px] font-bold text-[var(--accent)] underline" title="Adaptar a dimensiones mínimas de MeLi (preserva nitidez original)">Agrandar</button>
            )}
        </span>
    );
}

function TraceBlock({ trace }: { trace: Record<string, any> }) {
    const [open, setOpen] = useState(false);
    return (
        <div className="mt-3 border border-[var(--border)] rounded-lg overflow-hidden">
            <button
                onClick={() => setOpen(o => !o)}
                className="w-full flex items-center justify-between px-3 py-2 text-xs font-bold text-[var(--text-muted)] bg-[var(--bg)] hover:bg-[var(--surface-2)] transition-colors"
            >
                <span>Ver trace técnico</span>
                {open ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
            </button>
            {open && (
                <pre className="text-[10px] leading-relaxed text-[var(--text-muted)] bg-[var(--bg)] p-3 overflow-auto max-h-80 whitespace-pre-wrap break-all">
                    {JSON.stringify(trace, null, 2)}
                </pre>
            )}
        </div>
    );
}

// -- Stepper transparente: convierte el trace en pasos legibles ---------------
function PublishStepper({ trace }: { trace: Record<string, any> }) {
    const fmtMXN = (n: any) => n != null && !isNaN(Number(n))
        ? `$${Number(n).toLocaleString('es-MX', { minimumFractionDigits: 2 })}`
        : '—';

    const steps: Array<{ label: string; detail: string; tone: 'ok' | 'warn' | 'neutral' }> = [
        {
            label: 'Artículo',
            detail: trace?.paso_1_articulo
                ? (`${trace.paso_1_articulo.marca || ''} ${trace.paso_1_articulo.nombre || ''}`.trim() || trace.paso_1_articulo.articulo_id)
                : '—',
            tone: 'ok',
        },
        {
            label: 'Cuenta',
            detail: trace?.paso_2_seller_model
                ? `${trace.paso_2_seller_model.nickname || 'cuenta'} · ${trace.paso_2_seller_model.model === 'up' ? 'User Products' : 'Legacy'}`
                : '—',
            tone: 'neutral',
        },
        {
            label: 'Stock / Preparación',
            detail: (() => {
                const st = trace?.paso_4_stock;
                if (!st) return '—';
                const qty = st.available_quantity ?? '—';
                const orig = st.origen === 'fisico_bodega' ? 'bodega' : (st.origen || 'auto');
                const dias = Number(st.dias_preparacion ?? 0);
                return `${qty} u. (${orig}) · ${dias > 0 ? `${dias} días prep.` : 'inmediato (0 días)'}`;
            })(),
            tone: trace?.paso_4_stock?.stock_failed ? 'warn' : 'ok',
        },
        {
            label: 'Precio',
            detail: trace?.paso_9_titulo?.price_final != null
                ? `${fmtMXN(trace.paso_9_titulo.price_final)} · ${trace.paso_9_titulo.price_source || '—'}`
                : (trace?.paso_3_precio?.sale_price != null ? fmtMXN(trace.paso_3_precio.sale_price) : '—'),
            tone: (Number(trace?.paso_9_titulo?.price_final ?? trace?.paso_3_precio?.sale_price ?? 0) > 0) ? 'ok' : 'warn',
        },
        {
            label: 'Categoría',
            detail: trace?.paso_5_categoria?.category_path || trace?.paso_5_categoria?.category_name || '—',
            tone: trace?.paso_5_categoria?.category_id ? 'ok' : 'warn',
        },
        {
            label: 'Atributos',
            detail: (() => {
                const total = trace?.paso_6_atributos?.total;
                const faltan = trace?.paso_8_atributos_aun_faltantes?.length ?? 0;
                return total != null ? `${total} de categoría · ${faltan} faltantes` : '—';
            })(),
            tone: (trace?.paso_8_atributos_aun_faltantes?.length ?? 0) === 0 ? 'ok' : 'warn',
        },
        {
            label: 'Título',
            detail: trace?.paso_9_titulo?.title_legacy || trace?.paso_9_titulo?.family_name_up || '—',
            tone: 'neutral',
        },
        {
            label: 'Compatibilidades',
            detail: trace?.paso_12_5_compatibilidades?.ok
                ? `${trace.paso_12_5_compatibilidades.enviadas ?? trace.paso_12_5_compatibilidades.created_compatibilities_count ?? '—'} enviada(s)`
                : (trace?.paso_12_5_compatibilidades?.error ? `Error: ${trace.paso_12_5_compatibilidades.error}` : (trace?.paso_12_5_compatibilidades?.omitido ?? '—')),
            tone: trace?.paso_12_5_compatibilidades?.ok ? 'ok' : (trace?.paso_12_5_compatibilidades?.error ? 'warn' : 'neutral'),
        },
    ];

    if (trace?.paso_12_meli_create) {
        steps.push({
            label: 'Publicación',
            detail: `${trace.paso_12_meli_create.item_id} · ${trace.paso_12_meli_create.status}`,
            tone: 'ok',
        });
    }

    return (
        <ol className="mt-3 space-y-1.5 border-t border-[var(--border)] pt-3">
            {steps.map((s, i) => (
                <li key={s.label} className="flex items-start gap-2.5 text-xs">
                    <span className="w-5 h-5 shrink-0 rounded-full bg-[var(--surface-2)] flex items-center justify-center text-[10px] font-bold text-[var(--text-faint)] tabular-nums">
                        {i + 1}
                    </span>
                    <span className="flex-1 min-w-0">
                        <span className="font-semibold text-[var(--text)]">{s.label}:</span>{' '}
                        <span className={s.tone === 'ok' ? 'text-[var(--ok)]' : s.tone === 'warn' ? 'text-[var(--warn)]' : 'text-[var(--text-muted)]'}>
                            {s.detail}
                        </span>
                    </span>
                </li>
            ))}
        </ol>
    );
}

// -- Componente principal ------------------------------------------------------
export function PublishPanel({
    articulo_id,
    nombreArticulo = '',
    ficha_id,
    imagenesBase = [],
    modalMode = false,
    codigoUniversal = '',
    sourcePublicacion,
    standaloneMode = false,
    initialSelectedAccounts,
    initialListingType,
    initialCreatePaused,
    initialAutoSearchCatalog,
    initialWarrantyTime,
    onPublished,
    onBusyChange,
}: PublishPanelProps) {
    // Cuentas
    const [accounts, setAccounts] = useState<Account[]>([]);
    const [selectedAccounts, setSelectedAccounts] = useState<string[]>([]);
    const primaryAccount = selectedAccounts[0] || '';

    // Config
    const [categoryId, setCategoryId] = useState('');
    const [listingType, setListingType] = useState<string>(initialListingType || 'gold_special');
    // '' = sin override (respeta garantía de publicación origen o default del backend)
    const [warrantyTime, setWarrantyTime] = useState<string>(initialWarrantyTime ?? '');

    // Imágenes
    const [images, setImages] = useState<string[]>([]);
    const [newImageUrl, setNewImageUrl] = useState('');
    const [extractUrl, setExtractUrl] = useState('');
    const [extracting, setExtracting] = useState(false);
    const [imgInputError, setImgInputError] = useState<string | null>(null);
    const [preloadedSuggestions, setPreloadedSuggestions] = useState<string[]>([]);

    // Estado
    const [stage, setStage] = useState<Stage>('config');
    const [loading, setLoading] = useState(false);
    const [previewResult, setPreviewResult] = useState<any>(null);
    const [publishResult, setPublishResult] = useState<any>(null);
    const [errorMsg, setErrorMsg] = useState<string | null>(null);
    // Overrides del preview editable
    const [attrOverrides, setAttrOverrides] = useState<Record<string, { value_name?: string; value_id?: string }>>({});
    const [categoryOverride, setCategoryOverride] = useState<string>('');
    const [familyNameOverride, setFamilyNameOverride] = useState<string>('');
    const [priceOverride, setPriceOverride] = useState<string>('');
    const [forceRuleId, setForceRuleId] = useState<string>('');
    const [pricingRules, setPricingRules] = useState<any[]>([]);
    const [stockOverride, setStockOverride] = useState<string>('');
    const [autoStockInfo, setAutoStockInfo] = useState<{
        stock: number;
        modo: string;
        bodega: number;
        dias_preparacion: number;
    } | null>(null);
    const [descriptionOverride, setDescriptionOverride] = useState<string>('');
    const [descriptionTouched, setDescriptionTouched] = useState(false);
    const [aiTitleCandidates, setAiTitleCandidates] = useState<string[]>([]);
    // Identificación editable (marca/modelo/SKU/GTIN). Vacío = usar el valor resuelto por el backend.
    const [marcaOverride, setMarcaOverride] = useState<string>('');
    const [modeloOverride, setModeloOverride] = useState<string>('');
    const [skuOverride, setSkuOverride] = useState<string>('');
    const [gtinOverride, setGtinOverride] = useState<string>('');
    // Perfil(es) activo(s) de "voz de marca" para mostrar transparencia.
    const [activeProfiles, setActiveProfiles] = useState<{ title?: string; description?: string }>({});
    const [freeShipping, setFreeShipping] = useState(false);
    const [shippingMode, setShippingMode] = useState('me2');
    const [packQuantity, setPackQuantity] = useState<string>(sourcePublicacion?.cantidad_requerida ? String(sourcePublicacion.cantidad_requerida) : '1');
    const packQtyNum = Math.max(1, parseInt(packQuantity) || 1);
    const [manufacturingDays, setManufacturingDays] = useState<string>('');
    const [manufacturingDaysTouched, setManufacturingDaysTouched] = useState(false);
    const [catalogResults, setCatalogResults] = useState<any[]>([]);
    const [catalogProductId, setCatalogProductId] = useState<string | null>(null);
    const [catalogListing, setCatalogListing] = useState(false);
    const [autoSearchCatalog, setAutoSearchCatalog] = useState<boolean>(initialAutoSearchCatalog ?? true);
    const [catalogExplicitlyOmitted, setCatalogExplicitlyOmitted] = useState(false);
    const [searchingCatalog, setSearchingCatalog] = useState(false);
    const [forceDuplicate, setForceDuplicate] = useState(false);
    // Atributos dinámicos al cambiar de categoría
    const [dynamicReqAttrs, setDynamicReqAttrs] = useState<any[] | null>(null);
    const [dynamicOptAttrs, setDynamicOptAttrs] = useState<any[] | null>(null);
    const [loadingAttrs, setLoadingAttrs] = useState(false);
    const [currentAttrValues, setCurrentAttrValues] = useState<Map<string, { value_id?: string; value_name?: string }>>(new Map());

    // Buscador live de categorías MeLi
    const [catSearch, setCatSearch] = useState('');
    const [catSearchResults, setCatSearchResults] = useState<any[]>([]);
    const [catSearchLoading, setCatSearchLoading] = useState(false);
    const [catSelectedPath, setCatSelectedPath] = useState('');   // ruta de la cat elegida manualmente
    const catSearchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
    const fileInputRef = useRef<HTMLInputElement>(null);

    // Dimensiones del paquete editables
    const [dimOverrides, setDimOverrides] = useState<Record<string, string>>({});

    // Cotización de envío pre-publicación (list_cost de MeLi por dimensiones)
    const [cotizacionEnvio, setCotizacionEnvio] = useState<{ list_cost: number; status: number } | null>(null);
    const [cotizando, setCotizando] = useState(false);
    const [cotizacionError, setCotizacionError] = useState<string | null>(null);

    // Panel abierto/cerrado
    const [panelOpen, setPanelOpen] = useState(false);

    // Datos propios del artículo (para la comparativa catálogo vs propio)
    const [articleData, setArticleData] = useState<any>(null);

    // Datos fiscales (SAT / CFDI) — valores sugeridos precargados y 100% editables
    const [includeFiscalData, setIncludeFiscalData] = useState(true);
    const [satKey, setSatKey] = useState('');
    const [satKeyTouched, setSatKeyTouched] = useState(false);
    const [measureUnitKey, setMeasureUnitKey] = useState('H87');
    const [measureUnitDesc, setMeasureUnitDesc] = useState('Pieza');
    const [measureUnitTouched, setMeasureUnitTouched] = useState(false);
    const [invoiceProductName, setInvoiceProductName] = useState(nombreArticulo || '');
    const [invoiceNameTouched, setInvoiceNameTouched] = useState(false);
    const [ivaForResale, setIvaForResale] = useState('16%');
    const [ieps, setIeps] = useState('0%');
    const [importDeclaration, setImportDeclaration] = useState('');
    const [sourceFiscalStatus, setSourceFiscalStatus] = useState<'idle' | 'loading' | 'loaded_sat' | 'loaded_empty' | 'error'>('idle');
    const [sourceSatKey, setSourceSatKey] = useState<string | null>(null);
    const fiscalTouchedRef = useRef({
        sat: false,
        unit: false,
        invoiceName: false,
        iva: false,
        ieps: false,
        pedimento: false,
    });

    function applySourceFiscal(fiscal: Partial<MeliFiscalAttributes> | null | undefined) {
        if (!fiscal) return;
        const srcSat = fiscal.sat_key ? String(fiscal.sat_key).trim() : '';
        if (srcSat) {
            setSourceSatKey(srcSat);
            setSourceFiscalStatus('loaded_sat');
            if (!fiscalTouchedRef.current.sat) setSatKey(srcSat);
        } else {
            setSourceSatKey(null);
            setSourceFiscalStatus('loaded_empty');
        }
        if (fiscal.measure_unit_key && !fiscalTouchedRef.current.unit) {
            setMeasureUnitKey(String(fiscal.measure_unit_key).trim().toUpperCase());
            setMeasureUnitTouched(true);
        }
        if (fiscal.measure_unit_description && !fiscalTouchedRef.current.unit) {
            setMeasureUnitDesc(String(fiscal.measure_unit_description).trim());
            setMeasureUnitTouched(true);
        }
        if (fiscal.invoice_product_name && !fiscalTouchedRef.current.invoiceName) {
            setInvoiceProductName(String(fiscal.invoice_product_name).trim());
        }
        if (fiscal.iva_for_resale && !fiscalTouchedRef.current.iva) {
            setIvaForResale(String(fiscal.iva_for_resale).trim());
        }
        if (fiscal.ieps && !fiscalTouchedRef.current.ieps) {
            setIeps(String(fiscal.ieps).trim());
        }
        if (fiscal.import_declaration_number && !fiscalTouchedRef.current.pedimento) {
            setImportDeclaration(String(fiscal.import_declaration_number).trim());
        }
    }

    // Modo standalone (publicar desde 0 sin catálogo)
    const [manualNombre, setManualNombre] = useState('');
    const [manualVariante, setManualVariante] = useState('');
    const [manualDescripcion, setManualDescripcion] = useState('');
    const [registerInCatalog, setRegisterInCatalog] = useState(false);
    const [createPaused, setCreatePaused] = useState<boolean>(initialCreatePaused ?? false);

    // Semáforo 3 niveles por cuenta + soporte GTIN múltiple / Sin GTIN (Kit)
    const [accountDupMap, setAccountDupMap] = useState<Record<string, AccountDuplicateStatus>>({});
    const [checkingDups, setCheckingDups] = useState(false);
    const [confirmedDupAccounts, setConfirmedDupAccounts] = useState<Record<string, boolean>>({});
    const [gtinMode, setGtinMode] = useState<'gtin' | 'empty'>('gtin');
    const [emptyGtinReason, setEmptyGtinReason] = useState('17055159');
    const [isKit, setIsKit] = useState(false);
    const [dynamicGtinCaps, setDynamicGtinCaps] = useState<CategoryGtinCaps | null>(null);

    const isStandalone = Boolean(standaloneMode || (!articulo_id && !sourcePublicacion));
    const effectiveGtin = gtinMode === 'empty' ? '' : (gtinOverride.trim() || codigoUniversal || sourcePublicacion?.gtin || '');
    const parsedEffectiveGtins = normalizeGtins(effectiveGtin);
    const effectiveBrand = (marcaOverride.trim() || sourcePublicacion?.marca || articleData?.marca || '').trim();
    const activeGtinCaps: CategoryGtinCaps | null = dynamicGtinCaps ?? previewResult?.data?.trace?.paso_6_atributos?.gtin_caps ?? null;
    const allowsEmptyGtin = activeGtinCaps ? (activeGtinCaps.allows_empty_gtin ?? activeGtinCaps.has_empty_reason) : true;

    // Notificar estado busy al contenedor padre (carrusel 1..N)
    useEffect(() => {
        onBusyChange?.(loading);
    }, [loading, onBusyChange]);

    useEffect(() => {
        return () => {
            onBusyChange?.(false);
        };
    }, [onBusyChange]);

    // -- Cargar cuentas ------------------------------------------------------
    useEffect(() => {
        supabase
            .from('marketplace_configs')
            .select('id, account_name')
            .eq('is_active', true)
            .then(({ data }) => {
                const activeList = data || [];
                setAccounts(activeList);
                if (activeList.length > 0) {
                    const activeIds = new Set(activeList.map(a => a.id));
                    const validInitial = (initialSelectedAccounts || []).filter(id => activeIds.has(id));
                    if (validInitial.length > 0) {
                        setSelectedAccounts(validInitial);
                    } else {
                        setSelectedAccounts([activeList[0].id]);
                    }
                }
            });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Reglas de precio disponibles (para forzar una distinta a la automática)
    useEffect(() => {
        fetch('/api/settings/pricing')
            .then(r => r.json())
            .then(d => setPricingRules(d.rules || []))
            .catch(() => {});
    }, []);

    // Perfiles de "voz de marca" activos (transparencia).
    useEffect(() => {
        fetch('/api/prompt-profiles')
            .then(r => r.json())
            .then(data => {
                if (!data?.ok) return;
                const def = (scope: string) => (data.profiles || []).find((p: any) => p.scope === scope && p.is_default)?.name;
                setActiveProfiles({ title: def('title'), description: def('description') });
            })
            .catch(() => { /* silencioso */ });
    }, []);

    // Pre-cargar stock y días de preparación sugeridos por el motor (bodega > 0 => stock real + 0 días;
    // bodega = 0 => política del proveedor + dias_preparacion configurado).
    useEffect(() => {
        if (!articulo_id || !primaryAccount || sourcePublicacion) return;
        let cancelled = false;
        fetch('/api/publish/preflight', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                items: [{ articulo_id }],
                marketplace_ids: [primaryAccount],
                listing_type_id: listingType,
            }),
        })
            .then(r => r.json())
            .then(d => {
                if (cancelled || !d?.ok || !Array.isArray(d.rows) || !d.rows[0]) return;
                const row = d.rows[0];
                if (row.error) return;
                const dias = Number(row.dias_preparacion ?? 0);
                setAutoStockInfo({
                    stock: Number(row.stock_calculado ?? 0),
                    modo: String(row.stock_modo || 'fisico'),
                    bodega: Number(row.stock_bodega ?? 0),
                    dias_preparacion: dias,
                });
                if (!manufacturingDaysTouched) {
                    setManufacturingDays(dias > 0 ? String(dias) : '');
                }
            })
            .catch(() => { /* silencioso */ });
        return () => { cancelled = true; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [articulo_id, primaryAccount, sourcePublicacion]);

    // Pre-rellenar con datos de la vidriera origen (copia entre cuentas).
    // Precio, stock, tipo de publicación, categoría y envío quedan copiados y editables.
    useEffect(() => {
        if (!sourcePublicacion) return;
        if (sourcePublicacion.listing_type_id) setListingType(sourcePublicacion.listing_type_id);
        if (sourcePublicacion.category_id) setCategoryId(sourcePublicacion.category_id);
        setFreeShipping(!!sourcePublicacion.free_shipping);
        if (sourcePublicacion.precio_venta != null && Number(sourcePublicacion.precio_venta) > 0) {
            setPriceOverride(String(sourcePublicacion.precio_venta));
        }
        // Guardia anti-sobreventa Full: nunca copiar stock de bodega Full de otra cuenta.
        if (sourcePublicacion.logistic_type === 'fulfillment') {
            setStockOverride('0');
            setCreatePaused(true);
        } else if (sourcePublicacion.stock_publicado != null && Number(sourcePublicacion.stock_publicado) >= 0) {
            setStockOverride(String(sourcePublicacion.stock_publicado));
        }
        if (sourcePublicacion.cantidad_requerida != null && Number(sourcePublicacion.cantidad_requerida) >= 1) {
            setPackQuantity(String(sourcePublicacion.cantidad_requerida));
        }
        setCatalogExplicitlyOmitted(false);
        // Detectar el catálogo vinculado tanto si la fuente es catálogo como si es
        // una tradicional con id_producto_catalogo (copia multi-cuenta conserva el vínculo).
        if (sourcePublicacion.id_producto_catalogo) {
            setCatalogProductId(sourcePublicacion.id_producto_catalogo);
            setCatalogListing(true);
        }
        // Identificación editable (pre-rellenada con lo extraído de la vidriera origen).
        if (sourcePublicacion.marca) setMarcaOverride(sourcePublicacion.marca);
        if (sourcePublicacion.modelo) setModeloOverride(sourcePublicacion.modelo);
        if (sourcePublicacion.sku) setSkuOverride(sourcePublicacion.sku);
        if (sourcePublicacion.gtin) setGtinOverride(sourcePublicacion.gtin);
        if (sourcePublicacion.initialFiscal) {
            applySourceFiscal(sourcePublicacion.initialFiscal);
        } else {
            setSourceFiscalStatus('loading');
        }
        // Cargar las fotos completas y datos fiscales de la vidriera origen bajo demanda.
        let cancelled = false;
        fetch(`/api/meli/item-pictures?accountId=${encodeURIComponent(sourcePublicacion.marketplace_id)}&itemId=${encodeURIComponent(sourcePublicacion.external_item_id)}`)
            .then(r => r.json())
            .then(data => {
                if (cancelled) return;
                if (data?.ok && Array.isArray(data.pictures) && data.pictures.length > 0) {
                    setImages(data.pictures.map(toHighResMeliUrl));
                }
                if (data?.ok && data?.fiscal) {
                    applySourceFiscal(data.fiscal);
                } else if (!sourcePublicacion.initialFiscal) {
                    setSourceFiscalStatus('error');
                }
            })
            .catch(() => {
                if (!cancelled && !sourcePublicacion.initialFiscal) {
                    setSourceFiscalStatus('error');
                }
            });
        return () => { cancelled = true; };
    }, [sourcePublicacion]);

    // Pre-cargar y AUTO-AGREGAR las fotos del artículo (url_imagen + ficha + 360).
    // Antes quedaban solo como "sugerencias" y la publicación salía sin fotografías.
    useEffect(() => {
        const validUrls = imagenesBase
            .map((p) => resolvePublishableImageUrl(p))
            .filter((u): u is string => !!u);
        setPreloadedSuggestions(validUrls);
        setImages(prev => {
            const next = [...prev];
            for (const u of validUrls) if (!next.includes(u)) next.push(u);
            return next;
        });
    }, [imagenesBase]);

    // Si viene ficha_id, cargar también las imágenes propias de la ficha (ficha_imagenes)
    useEffect(() => {
        if (!ficha_id) return;
        fetch(`/api/fichas/${ficha_id}/imagenes`)
            .then(r => r.json())
            .then(data => {
                if (!data.ok) return;
                const fichaUrls: string[] = (data.imagenes ?? []).map((img: any) => img.url).filter(Boolean);
                if (fichaUrls.length > 0) {
                    setPreloadedSuggestions(prev => {
                        // Merge: fichaUrls primero (tienen prioridad), sin duplicar
                        const merged = [...fichaUrls, ...prev.filter(u => !fichaUrls.includes(u))];
                        return merged;
                    });
                }
            })
            .catch(() => { /* silencioso */ });
    }, [ficha_id]);

    // Datos propios del artículo: para la comparativa catálogo vs propio
    useEffect(() => {
        if (!articulo_id) return;
        let cancelled = false;
        supabase
            .from('articulos')
            .select('nombre, marca, modelo, variante, categoria, codigo_universal, codigo_sat, peso_kg, largo_cm, ancho_cm, alto_cm, descripcion, atributos_especificos')
            .eq('articulo_id', articulo_id)
            .single()
            .then(({ data }) => { if (!cancelled && data) setArticleData(data); });
        return () => { cancelled = true; };
    }, [articulo_id]);

    // Precargar sugerencias fiscales editables (prioridad: MeLi origen > articulos.codigo_sat)
    useEffect(() => {
        if (!satKeyTouched && !fiscalTouchedRef.current.sat && !sourceSatKey && articleData?.codigo_sat) {
            setSatKey(String(articleData.codigo_sat));
        }
    }, [articleData?.codigo_sat, satKeyTouched, sourceSatKey]);

    useEffect(() => {
        const baseName = nombreArticulo || manualNombre.trim();
        if (!invoiceNameTouched && baseName && !invoiceProductName) {
            setInvoiceProductName(baseName);
        }
    }, [nombreArticulo, manualNombre, invoiceNameTouched, invoiceProductName]);

    useEffect(() => {
        if (measureUnitTouched) return;
        if (packQtyNum > 1) {
            setMeasureUnitKey('KT');
            setMeasureUnitDesc('Kit');
        } else {
            setMeasureUnitKey('H87');
            setMeasureUnitDesc('Pieza');
        }
    }, [packQtyNum, measureUnitTouched]);

    // Resetear confirmaciones explícitas si cambian identificadores o tipo/piezas
    useEffect(() => {
        setConfirmedDupAccounts({});
    }, [listingType, packQtyNum, skuOverride, gtinOverride, gtinMode, articulo_id]);

    // Chequeo live del semáforo de duplicados (3 niveles) en todas las cuentas
    useEffect(() => {
        if (accounts.length === 0) return;
        const skuCheck = (skuOverride || sourcePublicacion?.sku || articleData?.modelo || '').trim();
        const gtinCheck = gtinMode === 'empty' ? '' : effectiveGtin;
        if (!articulo_id && !skuCheck && !gtinCheck) {
            setAccountDupMap({});
            return;
        }
        let cancelled = false;
        const timer = setTimeout(async () => {
            setCheckingDups(true);
            try {
                const res = await fetch('/api/publish/check-duplicates', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        marketplace_ids: accounts.map(a => a.id),
                        articulo_id: articulo_id || null,
                        seller_sku: skuCheck || null,
                        gtin: gtinCheck || null,
                        listing_type_id: listingType,
                        cantidad_requerida: packQtyNum,
                    }),
                });
                const data = await res.json();
                if (!cancelled && data?.ok && data.by_account) {
                    setAccountDupMap(data.by_account);
                }
            } catch {
                // silencioso: el backend igual valida en dry_run y publish
            } finally {
                if (!cancelled) setCheckingDups(false);
            }
        }, 350);
        return () => {
            cancelled = true;
            clearTimeout(timer);
        };
    }, [accounts, articulo_id, skuOverride, sourcePublicacion?.sku, articleData?.modelo, effectiveGtin, gtinMode, listingType, packQtyNum]);

    // Validación en vivo de capacidades GTIN + regla condicional por (categoría + marca) en Etapa 1
    useEffect(() => {
        if (stage !== 'config') return;
        if (!categoryId.trim() || !primaryAccount) {
            setDynamicGtinCaps(null);
            return;
        }
        let cancelled = false;
        const timer = setTimeout(() => {
            const qs = new URLSearchParams({
                category_id: categoryId.trim(),
                marketplace_id: primaryAccount,
                ...(effectiveBrand ? { brand: effectiveBrand } : {}),
                ...(listingType ? { listing_type_id: listingType } : {}),
                ...(emptyGtinReason ? { empty_gtin_reason: emptyGtinReason } : {}),
            });
            fetch(`/api/publish/attributes?${qs.toString()}`)
                .then(r => r.json())
                .then(data => {
                    if (!cancelled && data?.ok) {
                        setDynamicGtinCaps(data.gtin_caps || null);
                    }
                })
                .catch(() => { /* no bloquear UI si falla consulta auxiliar */ });
        }, 350);
        return () => {
            cancelled = true;
            clearTimeout(timer);
        };
    }, [stage, categoryId, primaryAccount, effectiveBrand, listingType, emptyGtinReason]);

    // Re-fetch atributos requeridos cuando el usuario cambia la categoría en el preview
    useEffect(() => {
        if (!categoryOverride || !primaryAccount || stage !== 'preview') {
            setDynamicReqAttrs(null);
            setDynamicOptAttrs(null);
            if (stage === 'preview') setDynamicGtinCaps(null);
            setCurrentAttrValues(new Map());
            return;
        }
        const originalCat = previewResult?.data?.trace?.paso_5_categoria?.category_id;
        if (categoryOverride === originalCat) {
            setDynamicReqAttrs(null);
            setDynamicOptAttrs(null);
            setDynamicGtinCaps(null);
            setCurrentAttrValues(new Map());
            return;
        }
        // Categoría diferente: limpiar estado anterior y recargar
        setDynamicReqAttrs(null);
        setDynamicOptAttrs(null);
        setDynamicGtinCaps(null);
        setAttrOverrides({});
        setCurrentAttrValues(new Map());
        setLoadingAttrs(true);
        const originalAttrs: any[] = previewResult?.data?.trace?.paso_8_attributes_final || [];
        const qs = new URLSearchParams({
            category_id: categoryOverride,
            marketplace_id: primaryAccount,
            ...(effectiveBrand ? { brand: effectiveBrand } : {}),
            ...(listingType ? { listing_type_id: listingType } : {}),
            ...(emptyGtinReason ? { empty_gtin_reason: emptyGtinReason } : {}),
        });
        fetch(`/api/publish/attributes?${qs.toString()}`)
            .then(r => r.json())
            .then(data => {
                if (data.ok) {
                    setDynamicReqAttrs(data.required);
                    setDynamicOptAttrs(data.optional || []);
                    setDynamicGtinCaps(data.gtin_caps || null);
                    // Reconciliar valores: portar solo los compatibles con la nueva categoría
                    const reconciled = new Map<string, { value_id?: string; value_name?: string }>();
                    for (const attr of data.required) {
                        const fromOriginal = originalAttrs.find((a: any) => a.id === attr.id);
                        if (!fromOriginal) continue;
                        if (attr.values?.length > 0) {
                            // Lista cerrada: solo portar si el value_id sigue siendo válido
                            const validIds = new Set(attr.values.map((v: any) => String(v.id)));
                            if (fromOriginal.value_id && validIds.has(String(fromOriginal.value_id))) {
                                reconciled.set(attr.id, { value_id: String(fromOriginal.value_id), value_name: fromOriginal.value_name });
                            }
                        } else {
                            // Texto libre: portar siempre (BRAND, MODEL, GTIN son cross-categoría)
                            if (fromOriginal.value_name) {
                                reconciled.set(attr.id, { value_name: fromOriginal.value_name });
                            }
                        }
                    }
                    setCurrentAttrValues(reconciled);
                }
            })
            .catch(() => {})
            .finally(() => setLoadingAttrs(false));
    }, [categoryOverride, primaryAccount, stage, effectiveBrand, listingType, emptyGtinReason]);

    // -- Gestión de imágenes --------------------------------------------------
    function addImage() {
        const url = newImageUrl.trim();
        if (!url) return;
        if (!url.startsWith('http://') && !url.startsWith('https://')) {
            setImgInputError('La URL debe empezar con http:// o https://');
            return;
        }
        if (images.includes(url)) {
            setImgInputError('Esta URL ya está en la lista');
            return;
        }
        setImages(prev => [...prev, url]);
        setNewImageUrl('');
        setImgInputError(null);
    }

    function removeImage(idx: number) {
        setImages(prev => prev.filter((_, i) => i !== idx));
    }

    // Subir imágenes desde archivo (multipart).
    async function handleUploadFiles(files: FileList | null) {
        if (!files || files.length === 0) return;
        setImgInputError(null);
        try {
            for (const file of Array.from(files)) {
                const form = new FormData();
                form.append('file', file);
                const res = await fetch('/api/upload-imagen', { method: 'POST', body: form });
                const data = await res.json();
                if (!res.ok || !data.ok) throw new Error(data.error || 'Error al subir');
                setImages(prev => (prev.includes(data.url) ? prev : [...prev, data.url]));
            }
        } catch (e: any) {
            setImgInputError(e?.message || 'Error al subir archivo');
        }
    }

    // Agrandar (en servidor, sharp) una imagen que no cumple el mínimo de MeLi.
    async function handleUpscaleImage(url: string) {
        setImgInputError(null);
        try {
            const resp = await fetch(url, { mode: 'cors' });
            const blob = await resp.blob();
            const form = new FormData();
            form.append('file', blob, 'imagen.jpg');
            const res = await fetch('/api/upscale-imagen', { method: 'POST', body: form });
            const data = await res.json();
            if (!res.ok || !data.ok) throw new Error(data.error || 'Error al agrandar');
            setImages(prev => prev.map(u => (u === url ? data.url : u)));
        } catch (e: any) {
            setImgInputError(e?.message || 'Error al agrandar imagen');
        }
    }

    function moveImage(idx: number, dir: -1 | 1) {
        setImages(prev => {
            const next = [...prev];
            const target = idx + dir;
            if (target < 0 || target >= next.length) return prev;
            [next[idx], next[target]] = [next[target], next[idx]];
            return next;
        });
    }

    function addSuggestion(url: string) {
        if (!images.includes(url)) setImages(prev => [...prev, url]);
    }

    // Extraer imágenes de una página de producto (galería del fabricante / web)
    async function extractImagesFromUrl() {
        const url = extractUrl.trim();
        if (!url.startsWith('http')) { setImgInputError('Pega una URL válida (http...)'); return; }
        setExtracting(true);
        setImgInputError(null);
        try {
            const res = await fetch('/api/publish/extract-images', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ url }),
            });
            const data = await res.json();
            if (data.ok && data.imagenes?.length) {
                setImages(prev => {
                    const existing = new Set(prev);
                    const added = data.imagenes.map((i: any) => i.url).filter((u: string) => !existing.has(u));
                    return [...prev, ...added];
                });
                setExtractUrl('');
            } else {
                setImgInputError(data.advertencia || data.error || 'No se encontraron imágenes');
            }
        } catch (e: any) {
            setImgInputError(e.message || 'Error extrayendo imágenes');
        } finally {
            setExtracting(false);
        }
    }

    // Completar título + descripción + características secundarias con IA/datos reales
    async function completeWithAI() {
        setLoading(true);
        setErrorMsg(null);
        try {
            const catId = categoryOverride || previewResult?.data?.trace?.paso_5_categoria?.category_id || '';
            const manualPayload = buildManualProductPayload();
            const res = await fetch('/api/publish/ai-complete', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    ...(articulo_id ? { articulo_id } : {}),
                    ...(sourcePublicacion ? { source_marketplace_id: sourcePublicacion.marketplace_id, source_item_id: sourcePublicacion.external_item_id } : {}),
                    ...(manualPayload ? { manual_product: manualPayload } : {}),
                    ...(primaryAccount ? { marketplace_id: primaryAccount } : {}),
                    ...(catId ? { category_id: catId } : {}),
                }),
            });
            const data = await res.json();
            if (data.ok) {
                const cands: string[] = Array.isArray(data.title_candidates) ? data.title_candidates.filter(Boolean) : [];
                if (cands.length > 0) setAiTitleCandidates(cands);
                if (data.title || data.family_name) setFamilyNameOverride(data.family_name || data.title);
                if (data.description) {
                    setDescriptionOverride(data.description);
                    setDescriptionTouched(true);
                }
                if (Array.isArray(data.attributes) && data.attributes.length > 0) {
                    setAttrOverrides(prev => {
                        const next = { ...prev };
                        for (const a of data.attributes) {
                            next[a.id] = { value_id: a.value_id, value_name: a.value_name };
                        }
                        return next;
                    });
                }
            } else {
                setErrorMsg(data.error || 'Error generando contenido con IA');
            }
        } catch (e: any) {
            setErrorMsg(e.message || 'Error de red al llamar a la IA');
        } finally {
            setLoading(false);
        }
    }

    // Enriquecer descripción + imagen desde la web oficial del proveedor (dai/tuk/urrea)
    async function enrichFromWeb() {
        setLoading(true);
        setErrorMsg(null);
        try {
            const res = await fetch('/api/enriquecer-web', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ articulo_id }),
            });
            const data = await res.json();
            if (data.ok && data.enriquecimiento) {
                const e = data.enriquecimiento;
                if (e.descripcionLarga) setDescriptionOverride(e.descripcionLarga);
                const imgs = Array.from(new Set([e.imagen, ...(e.imagenes || [])].filter(Boolean) as string[]));
                imgs.forEach((u) => addSuggestion(u));
                if (imgs.length > 0 || e.descripcionLarga) {
                    toast.success(`Enriquecido desde la web: ${imgs.length} imagen(es)${e.descripcionLarga ? ' + descripción' : ''}.`);
                } else {
                    toast.info('La web del proveedor no devolvió datos para este producto.');
                }
            } else {
                setErrorMsg(data.error || 'Error enriqueciendo desde la web');
            }
        } catch (e: any) {
            setErrorMsg(e.message || 'Error de red al enriquecer desde la web');
        } finally {
            setLoading(false);
        }
    }

    // Buscar producto en el catálogo de MeLi por GTIN/EAN
    async function searchCatalogByGtin() {
        if (!primaryAccount) { setErrorMsg('Selecciona una cuenta MeLi primero'); return; }
        if (gtinMode === 'empty') { setErrorMsg('La búsqueda por catálogo requiere un GTIN (no aplica en modo Sin GTIN).'); return; }
        if (parsedEffectiveGtins.list.length !== 1) {
            setErrorMsg('Captura exactamente 1 GTIN válido (8–14 dígitos) para buscar coincidencia en catálogo MeLi.');
            return;
        }
        setSearchingCatalog(true);
        setErrorMsg(null);
        try {
            const res = await fetch('/api/publish/catalog-search', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ gtin: parsedEffectiveGtins.list[0], marketplace_id: primaryAccount }),
            });
            const data = await res.json();
            if (data.ok && data.encontrado) {
                setCatalogResults(data.resultados);
            } else if (data.ok && !data.encontrado) {
                setCatalogResults([]);
                setErrorMsg('No se encontró producto en el catálogo para este GTIN. Publica como tradicional.');
            } else {
                setErrorMsg(data.error || 'Error buscando en el catálogo');
            }
        } catch (e: any) {
            setErrorMsg(e.message || 'Error de red al buscar en catálogo');
        } finally {
            setSearchingCatalog(false);
        }
    }

    function usarCatalog(r: any) {
        setCatalogProductId(r.catalog_product_id);
        setCatalogListing(true);
        setCatalogExplicitlyOmitted(false);
        setCatalogResults([]);
    }

    function omitirCatalog() {
        setCatalogProductId(null);
        setCatalogListing(false);
        setCatalogExplicitlyOmitted(true);
        setCatalogResults([]);
    }

    // Overrides de identificación (BRAND/MODEL/SELLER_SKU/GTIN) como attribute_overrides.
    function buildIdentOverrides(): Array<{ id: string; value_name: string }> {
        // En catálogo, marca/modelo/GTIN los aporta el catálogo (no se sobrescriben).
        const locked = !!catalogProductId;
        const normGtin = gtinMode === 'gtin' && gtinOverride.trim()
            ? (normalizeGtins(gtinOverride).joined || gtinOverride.trim())
            : '';
        return [
            ...(!locked && marcaOverride.trim() ? [{ id: 'BRAND', value_name: marcaOverride.trim() }] : []),
            ...(!locked && modeloOverride.trim() ? [{ id: 'MODEL', value_name: modeloOverride.trim() }] : []),
            ...(skuOverride.trim() ? [{ id: 'SELLER_SKU', value_name: skuOverride.trim() }] : []),
            ...(!locked && normGtin ? [{ id: 'GTIN', value_name: normGtin }] : []),
        ];
    }

    function buildFiscalDataPayload() {
        if (!includeFiscalData) return { enabled: false };
        return {
            enabled: true,
            sat_key: satKey.trim() || null,
            measure_unit_key: measureUnitKey.trim().toUpperCase() || null,
            measure_unit_description: measureUnitDesc.trim() || null,
            invoice_product_name: invoiceProductName.trim() || null,
            iva_for_resale: ivaForResale || null,
            ieps: ieps || null,
            import_declaration_number: importDeclaration.replace(/\D/g, '') || null,
            save_sat_to_articulo: true,
        };
    }

    function buildWarrantyPayload(): { warranty_type?: string; warranty_time?: string } {
        if (!warrantyTime) return {};
        if (warrantyTime === 'Sin garantía') {
            return { warranty_type: 'Sin garantía' };
        }
        return { warranty_type: 'Garantía del vendedor', warranty_time: warrantyTime };
    }

    function buildManualProductPayload() {
        if (articulo_id) return undefined;
        const w = parseDimNum(dimOverrides.SELLER_PACKAGE_WEIGHT);
        const l = parseDimNum(dimOverrides.SELLER_PACKAGE_LENGTH);
        const a = parseDimNum(dimOverrides.SELLER_PACKAGE_WIDTH);
        const h = parseDimNum(dimOverrides.SELLER_PACKAGE_HEIGHT);
        const nombre = (manualNombre.trim() || nombreArticulo.trim() || sourcePublicacion?.modelo || '').trim();
        if (!nombre && !sourcePublicacion) return undefined;
        return {
            ...(nombre ? { nombre } : {}),
            ...(marcaOverride.trim() ? { marca: marcaOverride.trim() } : {}),
            ...(modeloOverride.trim() ? { modelo: modeloOverride.trim() } : {}),
            ...(manualVariante.trim() ? { variante: manualVariante.trim() } : {}),
            ...(skuOverride.trim() ? { sku: skuOverride.trim() } : {}),
            ...(gtinMode === 'gtin' && gtinOverride.trim() ? { codigo_universal: normalizeGtins(gtinOverride).joined || gtinOverride.trim() } : {}),
            ...(manualDescripcion.trim() ? { descripcion: manualDescripcion.trim() } : {}),
            ...(w != null && w > 0 ? { peso_kg: w / 1000 } : {}),
            ...(l != null && l > 0 ? { largo_cm: l } : {}),
            ...(a != null && a > 0 ? { ancho_cm: a } : {}),
            ...(h != null && h > 0 ? { alto_cm: h } : {}),
        };
    }

    // -- Preview (dry_run) ----------------------------------------------------
    async function handlePreview(overrideForceDuplicate?: boolean | unknown) {
        if (!primaryAccount) { setErrorMsg('Selecciona una cuenta MeLi'); return; }
        if (!articulo_id && !sourcePublicacion && !manualNombre.trim()) {
            setErrorMsg('Ingresa el nombre del producto antes de generar el preview');
            return;
        }
        if (!articulo_id && registerInCatalog && (manualNombre.trim().length < 5 || !marcaOverride.trim() || !modeloOverride.trim())) {
            setErrorMsg('Para dar de alta en Catálogo Maestro se requieren Nombre (mín. 5 caracteres), Marca y Modelo.');
            return;
        }
        setErrorMsg(null);
        setLoading(true);
        setPreviewResult(null);
        const identOverrides = buildIdentOverrides();
        const manualPayload = buildManualProductPayload();
        const effectiveForce = typeof overrideForceDuplicate === 'boolean' ? overrideForceDuplicate : forceDuplicate;
        try {
            const res = await fetch('/api/publish', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    ...(articulo_id ? { articulo_id } : {}),
                    ...(manualPayload ? { manual_product: manualPayload } : {}),
                    ...(registerInCatalog && !articulo_id ? { register_in_catalog: true } : {}),
                    marketplace_id: primaryAccount,
                    ...(selectedAccounts.length > 0 ? { check_marketplace_ids: selectedAccounts } : {}),
                    pictures: images,
                    ...(ficha_id ? { ficha_id } : {}),
                    category_id: categoryId || undefined,
                    listing_type_id: listingType,
                    ...(forceRuleId ? { force_rule_id: forceRuleId } : {}),
                    dry_run: true,
                    free_shipping: freeShipping,
                    shipping_mode: shippingMode,
                    cantidad_requerida: packQtyNum,
                    manufacturing_time_days: manufacturingDays !== '' ? Number(manufacturingDays) : null,
                    ...buildWarrantyPayload(),
                    ...(effectiveForce ? { force_duplicate: true } : {}),
                    ...(priceOverride && Number(priceOverride) > 0 ? { price_override: Number(priceOverride) } : {}),
                    ...(stockOverride !== '' && Number(stockOverride) >= 0 ? { stock_override: Number(stockOverride) } : {}),
                    ...(createPaused ? { create_paused: true } : {}),
                    ...(descriptionOverride.trim() ? { description_override: descriptionOverride.trim() } : {}),
                    ...(identOverrides.length ? { attribute_overrides: identOverrides } : {}),
                    ...(familyNameOverride.trim() ? { family_name_override: familyNameOverride.trim() } : {}),
                    ...(sourcePublicacion ? { source_marketplace_id: sourcePublicacion.marketplace_id, source_item_id: sourcePublicacion.external_item_id } : {}),
                    ...(catalogListing && catalogProductId
                        ? { catalog_product_id: catalogProductId, catalog_listing: true }
                        : (!catalogExplicitlyOmitted && autoSearchCatalog && gtinMode === 'gtin' && parsedEffectiveGtins.list.length === 1)
                            ? { auto_search_catalog: true }
                            : (sourcePublicacion ? { catalog_listing: false } : {})),
                    ...(gtinMode === 'empty' ? { empty_gtin_reason: emptyGtinReason } : {}),
                    ...(isKit || (gtinMode === 'empty' && emptyGtinReason === '17055159') ? { is_kit: true } : {}),
                    fiscal_data: buildFiscalDataPayload(),
                }),
            });
            const data = await res.json();
            const foundCatalogId = data?.trace?.paso_5_4_auto_catalog_search?.catalog_product_id;
            if (foundCatalogId && !catalogExplicitlyOmitted) {
                setCatalogProductId(foundCatalogId);
                setCatalogListing(true);
            }
            const aiCands: string[] = Array.isArray(data?.trace?.paso_9_titulo?.candidatos?.ia_alternativas)
                ? data.trace.paso_9_titulo.candidatos.ia_alternativas
                : [];
            if (aiCands.length > 0) {
                setAiTitleCandidates(aiCands);
            }
            if (data?.trace?.paso_7_fiscal?.source_fiscal) {
                applySourceFiscal(data.trace.paso_7_fiscal.source_fiscal);
            }
            if (
                data?.trace?.paso_7_fiscal?.articulo_codigo_sat &&
                !satKeyTouched &&
                !fiscalTouchedRef.current.sat &&
                !data?.trace?.paso_7_fiscal?.source_fiscal?.sat_key
            ) {
                setSatKey(prev => prev || String(data.trace.paso_7_fiscal.articulo_codigo_sat));
            }
            if (data?.trace?.paso_1_5_duplicado?.by_account) {
                setAccountDupMap(prev => ({ ...prev, ...data.trace.paso_1_5_duplicado.by_account }));
            }
            if (!manufacturingDaysTouched && data?.trace?.paso_4_stock?.dias_preparacion != null) {
                const dias = Number(data.trace.paso_4_stock.dias_preparacion);
                setManufacturingDays(dias > 0 ? String(dias) : '');
            }
            setPreviewResult({ status: res.status, data });
            setStage('preview');
        } catch (e: any) {
            setErrorMsg(e.message);
        } finally {
            setLoading(false);
        }
    }

    // -- Re-preview con categoría forzada ---------------------------------------
    // Relanza el dry_run completo con category_id forzado. Reemplaza el trace entero.
    async function handleRePreview(forcedCategoryId: string) {
        if (!primaryAccount || !forcedCategoryId) return;
        setLoading(true);
        setErrorMsg(null);
        const identOverrides = buildIdentOverrides();
        const manualPayload = buildManualProductPayload();
        try {
            const res = await fetch('/api/publish', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    ...(articulo_id ? { articulo_id } : {}),
                    ...(manualPayload ? { manual_product: manualPayload } : {}),
                    ...(registerInCatalog && !articulo_id ? { register_in_catalog: true } : {}),
                    marketplace_id: primaryAccount,
                    ...(selectedAccounts.length > 0 ? { check_marketplace_ids: selectedAccounts } : {}),
                    pictures: images,
                    ...(ficha_id ? { ficha_id } : {}),
                    category_id: forcedCategoryId,
                    listing_type_id: listingType,
                    ...(forceRuleId ? { force_rule_id: forceRuleId } : {}),
                    dry_run: true,
                    free_shipping: freeShipping,
                    shipping_mode: shippingMode,
                    cantidad_requerida: packQtyNum,
                    manufacturing_time_days: manufacturingDays !== '' ? Number(manufacturingDays) : null,
                    ...buildWarrantyPayload(),
                    ...(priceOverride && Number(priceOverride) > 0 ? { price_override: Number(priceOverride) } : {}),
                    ...(stockOverride !== '' && Number(stockOverride) >= 0 ? { stock_override: Number(stockOverride) } : {}),
                    ...(createPaused ? { create_paused: true } : {}),
                    ...(descriptionOverride.trim() ? { description_override: descriptionOverride.trim() } : {}),
                    ...(identOverrides.length ? { attribute_overrides: identOverrides } : {}),
                    ...(familyNameOverride.trim() ? { family_name_override: familyNameOverride.trim() } : {}),
                    ...(sourcePublicacion ? { source_marketplace_id: sourcePublicacion.marketplace_id, source_item_id: sourcePublicacion.external_item_id } : {}),
                    ...(catalogListing && catalogProductId
                        ? { catalog_product_id: catalogProductId, catalog_listing: true }
                        : (!catalogExplicitlyOmitted && autoSearchCatalog && gtinMode === 'gtin' && parsedEffectiveGtins.list.length === 1)
                            ? { auto_search_catalog: true }
                            : (sourcePublicacion ? { catalog_listing: false } : {})),
                    ...(gtinMode === 'empty' ? { empty_gtin_reason: emptyGtinReason } : {}),
                    ...(isKit || (gtinMode === 'empty' && emptyGtinReason === '17055159') ? { is_kit: true } : {}),
                    fiscal_data: buildFiscalDataPayload(),
                }),
            });
            const data = await res.json();
            const foundCatalogId = data?.trace?.paso_5_4_auto_catalog_search?.catalog_product_id;
            if (foundCatalogId && !catalogExplicitlyOmitted) {
                setCatalogProductId(foundCatalogId);
                setCatalogListing(true);
            }
            const aiCands: string[] = Array.isArray(data?.trace?.paso_9_titulo?.candidatos?.ia_alternativas)
                ? data.trace.paso_9_titulo.candidatos.ia_alternativas
                : [];
            if (aiCands.length > 0) {
                setAiTitleCandidates(aiCands);
            }
            if (data?.trace?.paso_1_5_duplicado?.by_account) {
                setAccountDupMap(prev => ({ ...prev, ...data.trace.paso_1_5_duplicado.by_account }));
            }
            if (!manufacturingDaysTouched && data?.trace?.paso_4_stock?.dias_preparacion != null) {
                const dias = Number(data.trace.paso_4_stock.dias_preparacion);
                setManufacturingDays(dias > 0 ? String(dias) : '');
            }
            setPreviewResult({ status: res.status, data });
            setCategoryOverride(forcedCategoryId);
            setAttrOverrides({});
            setCurrentAttrValues(new Map());
        } catch (e: any) {
            setErrorMsg(e.message);
        } finally {
            setLoading(false);
        }
    }

    // -- Publicar real (a todas las cuentas seleccionadas) ------------------
    async function handlePublish() {
        if (selectedAccounts.length === 0) { setErrorMsg('Selecciona al menos una cuenta'); return; }
        const dupMap = {
            ...accountDupMap,
            ...(previewResult?.data?.trace?.paso_1_5_duplicado?.by_account || {}),
        } as Record<string, AccountDuplicateStatus>;
        const unconfirmedExact = selectedAccounts.filter(
            id => dupMap[id]?.level === 'exact' && !confirmedDupAccounts[id] && !sourcePublicacion,
        );
        if (unconfirmedExact.length > 0) {
            const names = unconfirmedExact.map(id => accounts.find(a => a.id === id)?.account_name || id).join(', ');
            setErrorMsg(`Confirma el duplicado exacto o quita la(s) cuenta(s): ${names}`);
            return;
        }
        setLoading(true);
        setErrorMsg(null);
        try {
            const attrOvList = Object.entries(attrOverrides).map(([id, v]) => ({ id, ...v }));
            const DIM_UNITS: Record<string, string> = {
                SELLER_PACKAGE_HEIGHT: 'cm',
                SELLER_PACKAGE_WIDTH: 'cm',
                SELLER_PACKAGE_LENGTH: 'cm',
                SELLER_PACKAGE_WEIGHT: 'g',
            };
            const dimOvList = Object.entries(dimOverrides)
                .filter(([, v]) => v.trim() !== '')
                .map(([id, v]) => {
                    const raw = v.trim();
                    const unit = DIM_UNITS[id];
                    const tieneUnidad = /[a-z\u00b5µ"']/i.test(raw);
                    return { id, value_name: unit && !tieneUnidad ? `${raw} ${unit}` : raw };
                });
            const identOvList = buildIdentOverrides();
            // Preservar atributos requeridos ya resueltos en Preview para que un re-intento de GPT no los pierda (evita 422 al publicar)
            const MANAGED_ATTR_IDS = new Set([
                'BRAND', 'MODEL', 'SELLER_SKU', 'GTIN', 'EAN', 'UPC', 'EMPTY_GTIN_REASON', 'ITEM_CONDITION',
                'SELLER_PACKAGE_HEIGHT', 'SELLER_PACKAGE_WIDTH', 'SELLER_PACKAGE_LENGTH', 'SELLER_PACKAGE_WEIGHT', 'SELLER_PACKAGE_TYPE',
            ]);
            const previewReqIds = new Set<string>(
                Array.isArray(previewResult?.data?.trace?.paso_6_atributos?.required_attrs)
                    ? previewResult.data.trace.paso_6_atributos.required_attrs.map((a: any) => String(a.id))
                    : [],
            );
            const userOvIds = new Set(Object.keys(attrOverrides));
            const previewReqBaseline = (
                Array.isArray(previewResult?.data?.trace?.paso_8_attributes_final)
                    ? previewResult.data.trace.paso_8_attributes_final
                    : []
            )
                .filter((a: any) =>
                    a?.id &&
                    previewReqIds.has(String(a.id)) &&
                    !userOvIds.has(String(a.id)) &&
                    !MANAGED_ATTR_IDS.has(String(a.id)) &&
                    (a.value_id != null || (a.value_name != null && String(a.value_name).trim() !== '')),
                )
                .map((a: any) => ({
                    id: String(a.id),
                    ...(a.value_id != null ? { value_id: String(a.value_id) } : {}),
                    ...(a.value_name != null ? { value_name: String(a.value_name) } : {}),
                }));
            const allOverrides = [...previewReqBaseline, ...attrOvList, ...dimOvList, ...identOvList];
            const manualPayload = buildManualProductPayload();

            // Enviar título y descripción aprobados en Preview (si el usuario no los editó) para evitar llamadas redundantes a OpenAI
            const effectiveTitleToSend =
                familyNameOverride.trim() ||
                String(previewResult?.data?.trace?.paso_9_titulo?.family_name_up || previewResult?.data?.trace?.paso_9_titulo?.title_legacy || '').trim();
            const effectiveDescToSend =
                descriptionOverride.trim() ||
                String(previewResult?.data?.trace?.paso_9_descripcion?.preview_text || '').trim();

            const results: any[] = [];
            // Secuencial intencionalmente (anti-429 en MeLi)
            for (const accountId of selectedAccounts) {
                const nombreCuenta = accounts.find(a => a.id === accountId)?.account_name || accountId;
                try {
                    const res = await fetch('/api/publish', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            ...(articulo_id ? { articulo_id } : {}),
                            ...(manualPayload ? { manual_product: manualPayload } : {}),
                            ...(registerInCatalog && !articulo_id ? { register_in_catalog: true } : {}),
                            marketplace_id: accountId,
                            pictures: images,
                            ...(ficha_id ? { ficha_id } : {}),
                            category_id: categoryOverride || categoryId || undefined,
                            listing_type_id: listingType,
                            ...(forceRuleId ? { force_rule_id: forceRuleId } : {}),
                            dry_run: false,
                            ...(sourcePublicacion ? { source_marketplace_id: sourcePublicacion.marketplace_id, source_item_id: sourcePublicacion.external_item_id } : {}),
                            ...(allOverrides.length > 0 ? { attribute_overrides: allOverrides } : {}),
                            ...(effectiveTitleToSend ? { family_name_override: effectiveTitleToSend } : {}),
                            ...(priceOverride && Number(priceOverride) > 0 ? { price_override: Number(priceOverride) } : {}),
                            ...(stockOverride !== '' && Number(stockOverride) >= 0 ? { stock_override: Number(stockOverride) } : {}),
                            ...(createPaused ? { create_paused: true } : {}),
                            ...(effectiveDescToSend ? { description_override: effectiveDescToSend } : {}),
                            free_shipping: freeShipping,
                            shipping_mode: shippingMode,
                            cantidad_requerida: packQtyNum,
                            manufacturing_time_days: manufacturingDays !== '' ? Number(manufacturingDays) : null,
                            ...buildWarrantyPayload(),
                            ...(catalogListing && catalogProductId
                                ? { catalog_product_id: catalogProductId, catalog_listing: true }
                                : (!catalogExplicitlyOmitted && autoSearchCatalog && gtinMode === 'gtin' && parsedEffectiveGtins.list.length === 1)
                                    ? { auto_search_catalog: true }
                                    : (sourcePublicacion ? { catalog_listing: false } : {})),
                            ...(gtinMode === 'empty' ? { empty_gtin_reason: emptyGtinReason } : {}),
                            ...(isKit || (gtinMode === 'empty' && emptyGtinReason === '17055159') ? { is_kit: true } : {}),
                            ...(confirmedDupAccounts[accountId] || Boolean(sourcePublicacion) ? { force_duplicate: true } : {}),
                            fiscal_data: buildFiscalDataPayload(),
                        }),
                    });
                    const data = await res.json();
                    results.push({ account_name: nombreCuenta, status: res.status, ok: !!data.ok, item_id: data.item_id, permalink: data.permalink, articulo_id_creado: data.articulo_id_creado ?? null, articulo_id_vinculado: data.articulo_id_vinculado ?? null, error: data.error, errores: data.errores, meli_error: data.meli_error, meli_message: data.meli_message, trace: data.trace ?? null });
                } catch (e: any) {
                    results.push({ account_name: nombreCuenta, status: 0, ok: false, error: e.message });
                }
            }
            setPublishResult({ status: 'multi', data: { results } });
            setStage('result');
            onPublished?.(results);
        } catch (e: any) {
            setErrorMsg(e.message);
        } finally {
            setLoading(false);
        }
    }

    // -- Cotizar envío antes de publicar (dimensiones -> list_cost MeLi) ------
    function parseDimNum(v: string | null | undefined): number | null {
        if (v == null) return null;
        const m = String(v).match(/-?\d+(\.\d+)?/);
        return m ? parseFloat(m[0]) : null;
    }

    async function handleCotizarEnvio() {
        if (!primaryAccount) { setCotizacionError('Selecciona una cuenta MeLi primero'); return; }
        setCotizando(true);
        setCotizacionError(null);
        setCotizacionEnvio(null);
        try {
            // Re-leer peso y dimensiones frescos (el artículo pudo editarse después de montar el panel).
            let fresh = articleData;
            if (articulo_id) {
                try {
                    const { data: art } = await supabase
                        .from('articulos')
                        .select('peso_kg, largo_cm, ancho_cm, alto_cm')
                        .eq('articulo_id', articulo_id)
                        .single();
                    if (art) fresh = art;
                } catch { /* conserva articleData */ }
            }

            const trace = previewResult?.data?.trace || {};
            const dims = trace.paso_7_package_dimensions || {};
            const largo = parseDimNum(dimOverrides.SELLER_PACKAGE_LENGTH ?? dims.SELLER_PACKAGE_LENGTH) ?? fresh?.largo_cm ?? 0;
            const ancho = parseDimNum(dimOverrides.SELLER_PACKAGE_WIDTH ?? dims.SELLER_PACKAGE_WIDTH) ?? fresh?.ancho_cm ?? 0;
            const alto = parseDimNum(dimOverrides.SELLER_PACKAGE_HEIGHT ?? dims.SELLER_PACKAGE_HEIGHT) ?? fresh?.alto_cm ?? 0;
            const pesoG = parseDimNum(dimOverrides.SELLER_PACKAGE_WEIGHT ?? dims.SELLER_PACKAGE_WEIGHT)
                ?? (fresh?.peso_kg != null ? Math.round(Number(fresh.peso_kg) * 1000) : 0);
            if (pesoG <= 0) {
                setCotizacionError(articulo_id
                    ? 'El artículo no tiene peso configurado. Ponle peso (kg) y dimensiones en "Datos del artículo" y vuelve a cotizar el envío.'
                    : 'Captura el peso (g) y dimensiones del paquete para poder cotizar el envío.');
                return;
            }
            const precio = Number(priceOverride || (trace.paso_9_titulo?.price_final ?? trace.paso_3_precio?.sale_price ?? 0));

            const res = await fetch('/api/cotizar-envio', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    marketplace_id: primaryAccount,
                    largo_cm: largo,
                    ancho_cm: ancho,
                    alto_cm: alto,
                    peso_gramos: pesoG,
                    item_price: precio,
                    listing_type_id: listingType,
                    mode: shippingMode,
                    free_shipping: freeShipping,
                }),
            });
            const data = await res.json();
            if (data.ok && data.list_cost != null) {
                const listCost = Number(data.list_cost);
                setCotizacionEnvio({ list_cost: listCost, status: data.status });
                // Recalcular el precio final incluyendo el envío cotizado.
                const rpc = trace.paso_5_1_precio_prepublicacion;
                const base = Number(rpc?.base_price);
                const margen = Number(rpc?.margen_pct ?? 0);
                const comision = Number(rpc?.comision_pct ?? 0);
                const retenciones = Number(rpc?.retenciones_pct ?? 0);
                const denom = 1 - (comision + retenciones) / 100;
                const precioActual = Number(priceOverride || (trace.paso_9_titulo?.price_final ?? trace.paso_3_precio?.sale_price ?? 0));
                if (denom > 0) {
                    if (base > 0) {
                        const final = (base * (1 + margen / 100) + listCost) / denom;
                        setPriceOverride(String(Math.round(final * 100) / 100));
                    } else if (precioActual > 0) {
                        const final = precioActual + listCost / denom;
                        setPriceOverride(String(Math.round(final * 100) / 100));
                    }
                }
            } else {
                setCotizacionError(data.error || 'MeLi no devolvió costo de envío (verifica dimensiones y precio)');
            }
        } catch (e: any) {
            setCotizacionError(e.message || 'Error de red al cotizar envío');
        } finally {
            setCotizando(false);
        }
    }

    function resetPanel() {
        setStage('config');
        setPreviewResult(null);
        setPublishResult(null);
        setErrorMsg(null);
        setAttrOverrides({});
        setCategoryOverride('');
        setFamilyNameOverride('');
        if (!isStandalone) setPriceOverride('');
        setStockOverride('1');
        setDescriptionOverride('');
        setDescriptionTouched(false);
        setAiTitleCandidates([]);
        setExtractUrl('');
        setCatalogResults([]);
        setCatalogProductId(null);
        setCatalogListing(false);
        setCatalogExplicitlyOmitted(false);
        setForceDuplicate(false);
        setConfirmedDupAccounts({});
        setDynamicGtinCaps(null);
        setCurrentAttrValues(new Map());
        setDimOverrides({});
        setCatSearch('');
        setCatSearchResults([]);
        setCatSelectedPath('');
        setCotizacionEnvio(null);
        setCotizacionError(null);
    }

    const accountName = selectedAccounts
        .map(id => accounts.find(a => a.id === id)?.account_name || id)
        .join(', ');

    function toggleAccount(id: string) {
        setSelectedAccounts(prev =>
            prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]
        );
    }

    function renderFiscalSection() {
        return (
            <div className="p-3 bg-[var(--surface-2)] rounded-lg border border-[var(--border)] space-y-2.5">
                <div className="flex items-start justify-between gap-2">
                    <div>
                        <label className="inline-flex items-center gap-2 cursor-pointer">
                            <input
                                type="checkbox"
                                checked={includeFiscalData}
                                onChange={e => setIncludeFiscalData(e.target.checked)}
                                className="w-4 h-4 rounded text-[var(--accent)] focus:ring-[var(--accent)]"
                            />
                            <span className="text-[10px] font-bold uppercase text-[var(--text-faint)] tracking-wider">
                                Datos Fiscales (SAT / CFDI)
                            </span>
                        </label>
                        <p className="text-[10px] text-[var(--text-faint)] mt-0.5 ml-6">
                            Valores precargados sugeridos — revísalos o edítalos antes de publicar.
                        </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                        {sourceFiscalStatus === 'loading' && (
                            <span className="inline-flex items-center gap-1 text-[9px] px-1.5 py-0.5 rounded bg-[var(--surface)] text-[var(--text-faint)] border border-[var(--border)]">
                                <Loader2 className="w-2.5 h-2.5 animate-spin" /> Leyendo SAT origen…
                            </span>
                        )}
                        {sourceSatKey && (
                            <span className="text-[9px] px-1.5 py-0.5 rounded bg-[var(--info)]/10 text-[var(--info)] font-mono font-bold">
                                SAT origen: {sourceSatKey}
                            </span>
                        )}
                        {articleData?.codigo_sat && (
                            <span className="text-[9px] px-1.5 py-0.5 rounded bg-[var(--ok)]/10 text-[var(--ok)] font-mono font-bold">
                                SAT BD: {articleData.codigo_sat}
                            </span>
                        )}
                    </div>
                </div>

                {includeFiscalData ? (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1">
                        <label className="block">
                            <span className="text-[10px] font-semibold text-[var(--text-muted)]">
                                Clave SAT ProdServ (8 dígitos)
                            </span>
                            <input
                                type="text"
                                value={satKey}
                                onChange={e => { fiscalTouchedRef.current.sat = true; setSatKey(e.target.value); setSatKeyTouched(true); }}
                                placeholder="ej. 25172500"
                                maxLength={20}
                                className="mt-0.5 w-full px-2.5 py-1.5 text-sm border border-[var(--border)] rounded-lg bg-[var(--surface)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)] font-mono"
                            />
                            {satKey.trim() && !isValidSatKey(satKey.trim()) ? (
                                <span className="text-[9px] text-[var(--err)]">
                                    Debe tener exactamente 8 dígitos numéricos.
                                </span>
                            ) : !satKey.trim() && sourcePublicacion && sourceFiscalStatus === 'loaded_empty' ? (
                                <span className="text-[9px] text-[var(--warn)]">
                                    La publicación origen no devolvió SAT_KEY en MeLi — puedes capturarlo aquí.
                                </span>
                            ) : !satKey.trim() && sourcePublicacion && sourceFiscalStatus === 'error' ? (
                                <span className="text-[9px] text-[var(--warn)]">
                                    No se pudo leer el SAT de MeLi origen — captúralo manualmente si aplica.
                                </span>
                            ) : !satKey.trim() ? (
                                <span className="text-[9px] text-[var(--warn)]">
                                    Sin clave SAT capturada (opcional aquí, recomendada para facturación).
                                </span>
                            ) : null}
                        </label>

                        <div className="grid grid-cols-2 gap-2">
                            <label className="block">
                                <span className="text-[10px] font-semibold text-[var(--text-muted)]">IVA</span>
                                <select
                                    value={ivaForResale}
                                    onChange={e => { fiscalTouchedRef.current.iva = true; setIvaForResale(e.target.value); }}
                                    className="mt-0.5 w-full px-2 py-1.5 text-sm border border-[var(--border)] rounded-lg bg-[var(--surface)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)]"
                                >
                                    <option value="16%">16%</option>
                                    <option value="0%">0%</option>
                                    <option value="Exento">Exento</option>
                                    <option value="">No enviar</option>
                                </select>
                            </label>
                            <label className="block">
                                <span className="text-[10px] font-semibold text-[var(--text-muted)]">IEPS</span>
                                <select
                                    value={ieps}
                                    onChange={e => { fiscalTouchedRef.current.ieps = true; setIeps(e.target.value); }}
                                    className="mt-0.5 w-full px-2 py-1.5 text-sm border border-[var(--border)] rounded-lg bg-[var(--surface)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)]"
                                >
                                    <option value="">No enviar</option>
                                    {IEPS_RATES.map(rate => (
                                        <option key={rate} value={rate}>{rate}</option>
                                    ))}
                                </select>
                            </label>
                        </div>

                        <label className="block">
                            <span className="text-[10px] font-semibold text-[var(--text-muted)]">Unidad de medida SAT</span>
                            <select
                                value={SAT_MEASURE_PRESETS.some(p => p.key === measureUnitKey && p.desc === measureUnitDesc) ? `${measureUnitKey}|${measureUnitDesc}` : 'CUSTOM'}
                                onChange={e => {
                                    fiscalTouchedRef.current.unit = true;
                                    setMeasureUnitTouched(true);
                                    if (e.target.value === 'CUSTOM') return;
                                    const [k, d] = e.target.value.split('|');
                                    setMeasureUnitKey(k);
                                    setMeasureUnitDesc(d);
                                }}
                                className="mt-0.5 w-full px-2.5 py-1.5 text-sm border border-[var(--border)] rounded-lg bg-[var(--surface)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)]"
                            >
                                {SAT_MEASURE_PRESETS.map(p => (
                                    <option key={p.key} value={`${p.key}|${p.desc}`}>{p.key} — {p.desc}</option>
                                ))}
                                <option value="CUSTOM">Personalizada…</option>
                            </select>
                        </label>

                        <div className="grid grid-cols-2 gap-2">
                            <label className="block">
                                <span className="text-[10px] font-semibold text-[var(--text-muted)]">Clave unidad</span>
                                <input
                                    type="text"
                                    value={measureUnitKey}
                                    onChange={e => { fiscalTouchedRef.current.unit = true; setMeasureUnitKey(e.target.value); setMeasureUnitTouched(true); }}
                                    placeholder="H87"
                                    className="mt-0.5 w-full px-2.5 py-1.5 text-sm border border-[var(--border)] rounded-lg bg-[var(--surface)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)] font-mono uppercase"
                                />
                            </label>
                            <label className="block">
                                <span className="text-[10px] font-semibold text-[var(--text-muted)]">Descripción unidad</span>
                                <input
                                    type="text"
                                    value={measureUnitDesc}
                                    onChange={e => { fiscalTouchedRef.current.unit = true; setMeasureUnitDesc(e.target.value); setMeasureUnitTouched(true); }}
                                    placeholder="Pieza"
                                    className="mt-0.5 w-full px-2.5 py-1.5 text-sm border border-[var(--border)] rounded-lg bg-[var(--surface)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)]"
                                />
                            </label>
                        </div>

                        <label className="block sm:col-span-2">
                            <span className="text-[10px] font-semibold text-[var(--text-muted)]">Nombre fiscal en factura (CFDI)</span>
                            <input
                                type="text"
                                value={invoiceProductName}
                                onChange={e => { fiscalTouchedRef.current.invoiceName = true; setInvoiceProductName(e.target.value); setInvoiceNameTouched(true); }}
                                placeholder={nombreArticulo || 'Descripción fiscal para factura'}
                                maxLength={255}
                                className="mt-0.5 w-full px-2.5 py-1.5 text-sm border border-[var(--border)] rounded-lg bg-[var(--surface)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)]"
                            />
                        </label>

                        <label className="block sm:col-span-2">
                            <span className="text-[10px] font-semibold text-[var(--text-muted)]">Número de pedimento de importación (opcional, 15 dígitos)</span>
                            <input
                                type="text"
                                value={importDeclaration}
                                onChange={e => { fiscalTouchedRef.current.pedimento = true; setImportDeclaration(e.target.value); }}
                                placeholder="Solo si eres importador de primera mano"
                                maxLength={20}
                                className="mt-0.5 w-full px-2.5 py-1.5 text-sm border border-[var(--border)] rounded-lg bg-[var(--surface)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)] font-mono"
                            />
                        </label>
                    </div>
                ) : (
                    <p className="text-[10px] text-[var(--text-faint)]">
                        Bloque fiscal desactivado — no se enviarán atributos SAT/CFDI en esta publicación.
                    </p>
                )}
            </div>
        );
    }

    // -- Render -------------------------------------------------------
    // En modalMode (desde fichas), el panel arranca abierto directamente
    const isOpen = modalMode ? true : panelOpen;

    return (
        <div className="bg-[var(--surface)] rounded-xl border border-[var(--border)] shadow-sm overflow-hidden">
            {/* Header — toggle del panel (se oculta en modalMode) */}
            {!modalMode && (
                <button
                    id="publish-panel-toggle"
                    onClick={() => setPanelOpen(o => !o)}
                    className="w-full flex items-center justify-between px-6 py-4 hover:bg-[var(--bg)] transition-colors"
                >
                    <div className="flex items-center gap-3">
                        <div className="p-2 bg-[var(--warn)]/10 rounded-lg">
                            <Send className="w-4 h-4 text-[var(--warn)]" />
                        </div>
                        <div className="text-left">
                            <h2 className="text-base font-bold text-[var(--text)]">Publicar en MeLi</h2>
                            <p className="text-xs text-[var(--text-faint)] mt-0.5">
                                Modelo User Products · Aprobación manual requerida
                                {ficha_id && <span className="ml-2 px-1.5 py-0.5 bg-[var(--accent)]/20 text-[var(--accent)] rounded text-[9px] font-bold">Datos desde ficha técnica</span>}
                            </p>
                        </div>
                    </div>
                    {panelOpen
                        ? <ChevronUp className="w-5 h-5 text-[var(--text-faint)]" />
                        : <ChevronDown className="w-5 h-5 text-[var(--text-faint)]" />
                    }
                </button>
            )}

            {isOpen && (
                <div className={`${!modalMode ? 'border-t border-[var(--border)]' : ''} px-6 py-5 space-y-5`}>
                    <input type="file" accept="image/*" multiple ref={fileInputRef} className="hidden" onChange={(e) => { handleUploadFiles(e.target.files); e.target.value = ''; }} />
                    {/* Badge de ficha en modal mode */}
                    {modalMode && ficha_id && (
                        <div className="flex items-center gap-2 p-2.5 bg-[var(--accent)]/10 border border-[var(--accent)]/30 rounded-xl">
                            <span className="text-xs font-bold text-[var(--accent)]">📄 Publicando con datos de la ficha técnica</span>
                            <span className="text-[10px] text-[var(--accent)] font-mono">{ficha_id.slice(0, 8)}…</span>
                        </div>
                    )}

                    {/* -- CONFIGURACIÓN (siempre visible: cuentas, tipo, identificación) -- */}
                    {(stage === 'config' || stage === 'preview') && (
                        <>
                            {/* Datos iniciales desde 0 (cuando no viene artículo vinculado) */}
                            {isStandalone && (
                                <div className="p-3 bg-[var(--surface-2)] rounded-lg border border-[var(--border)] space-y-3">
                                    <div className="flex items-center justify-between gap-2">
                                        <p className="text-[10px] font-bold uppercase text-[var(--text-faint)] tracking-wider">
                                            Producto desde 0 (sin catálogo)
                                        </p>
                                        <span className="text-[9px] px-1.5 py-0.5 rounded bg-[var(--accent)]/10 text-[var(--accent)] font-bold">
                                            Creación libre
                                        </span>
                                    </div>

                                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                                        <label className="block sm:col-span-2">
                                            <span className="text-[10px] font-semibold text-[var(--text-muted)]">
                                                Nombre del producto <span className="text-[var(--err)]">*</span>
                                            </span>
                                            <input
                                                type="text"
                                                value={manualNombre}
                                                onChange={e => setManualNombre(e.target.value)}
                                                placeholder="ej. Bomba de Agua Chevrolet Aveo 1.6L 2009-2017"
                                                maxLength={200}
                                                className="mt-0.5 w-full px-2.5 py-1.5 text-sm border border-[var(--border)] rounded-lg bg-[var(--surface)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)]"
                                            />
                                        </label>
                                        <label className="block">
                                            <span className="text-[10px] font-semibold text-[var(--text-muted)]">Variante / Color</span>
                                            <input
                                                type="text"
                                                value={manualVariante}
                                                onChange={e => setManualVariante(e.target.value)}
                                                placeholder="ej. Negro / Delantero"
                                                className="mt-0.5 w-full px-2.5 py-1.5 text-sm border border-[var(--border)] rounded-lg bg-[var(--surface)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)]"
                                            />
                                        </label>
                                        <label className="block">
                                            <span className="text-[10px] font-semibold text-[var(--text-muted)]">Precio de venta (MXN)</span>
                                            <input
                                                type="number"
                                                step="0.01"
                                                min="0"
                                                value={priceOverride}
                                                onChange={e => setPriceOverride(e.target.value)}
                                                placeholder="ej. 599.00"
                                                className="mt-0.5 w-full px-2.5 py-1.5 text-sm border border-[var(--border)] rounded-lg bg-[var(--surface)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)] font-mono"
                                            />
                                        </label>
                                        <label className="block sm:col-span-2">
                                            <span className="text-[10px] font-semibold text-[var(--text-muted)]">Descripción inicial</span>
                                            <textarea
                                                value={manualDescripcion}
                                                onChange={e => setManualDescripcion(e.target.value)}
                                                rows={3}
                                                placeholder="Detalles, compatibilidades, contenido del paquete..."
                                                className="mt-0.5 w-full px-2.5 py-1.5 text-sm border border-[var(--border)] rounded-lg bg-[var(--surface)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)]"
                                            />
                                        </label>
                                    </div>

                                    <div>
                                        <span className="text-[10px] font-semibold text-[var(--text-muted)] block mb-1">
                                            Dimensiones y peso del paquete (opcional para envíos ME2)
                                        </span>
                                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                                            {[
                                                { id: 'SELLER_PACKAGE_LENGTH', label: 'Largo', unit: 'cm' },
                                                { id: 'SELLER_PACKAGE_WIDTH',  label: 'Ancho', unit: 'cm' },
                                                { id: 'SELLER_PACKAGE_HEIGHT', label: 'Alto',  unit: 'cm' },
                                                { id: 'SELLER_PACKAGE_WEIGHT', label: 'Peso',  unit: 'g' },
                                            ].map(({ id, label, unit }) => (
                                                <div key={id}>
                                                    <label className="text-[9px] uppercase text-[var(--text-faint)] font-bold">{label} ({unit})</label>
                                                    <input
                                                        type="number"
                                                        min="1"
                                                        value={dimOverrides[id] ?? ''}
                                                        onChange={e => setDimOverrides(prev => ({ ...prev, [id]: e.target.value }))}
                                                        placeholder={unit === 'g' ? '500' : '15'}
                                                        className="mt-0.5 w-full px-2 py-1 text-xs font-mono border border-[var(--border)] rounded-lg bg-[var(--surface)] focus:outline-none focus:ring-1 focus:ring-[var(--accent)]"
                                                    />
                                                </div>
                                            ))}
                                        </div>
                                    </div>

                                    {/* Toggle explícito Opción A vs Opción B */}
                                    <div className="p-2.5 rounded-lg border border-[var(--border)] bg-[var(--surface)] space-y-1">
                                        <label className="flex items-center gap-2 text-xs font-semibold text-[var(--text)] cursor-pointer">
                                            <input
                                                type="checkbox"
                                                checked={registerInCatalog}
                                                onChange={e => setRegisterInCatalog(e.target.checked)}
                                                className="w-4 h-4 rounded text-[var(--accent)] focus:ring-[var(--accent)]"
                                            />
                                            También dar de alta este producto en Catálogo Maestro (<code className="font-mono text-[11px]">articulos</code>)
                                        </label>
                                        <p className="text-[10px] text-[var(--text-faint)] ml-6">
                                            {registerInCatalog
                                                ? 'Opción B: Se dará de alta en Catálogo Maestro (origin = "web", baja a Google Sheets vía outbox). Requiere Nombre (≥5 chars), Marca y Modelo.'
                                                : 'Opción A (recomendada): Solo se publica en Mercado Libre y se registra en Vitrinas MeLi. No crea registros en Catálogo Maestro ni toca Google Sheets.'}
                                        </p>
                                    </div>
                                </div>
                            )}

                            {/* Fotos iniciales en Etapa 1 para publicar desde 0 */}
                            {isStandalone && stage === 'config' && (
                                <div className="p-3 bg-[var(--surface-2)] rounded-lg border border-[var(--border)] space-y-2">
                                    <p className="text-[10px] font-bold uppercase text-[var(--text-faint)] tracking-wider">Fotos iniciales</p>
                                    {images.length > 0 && (
                                        <div className="space-y-1.5">
                                            {images.map((url, i) => (
                                                <div key={i} className="flex items-center gap-2 p-2 bg-[var(--bg)] rounded-lg border border-[var(--border)] group">
                                                    <div className="w-10 h-10 rounded-md overflow-hidden shrink-0 border border-[var(--border)] bg-[var(--surface)]">
                                                        <img src={url} alt="" className="w-full h-full object-cover" onError={e => (e.currentTarget.style.display = 'none')} />
                                                    </div>
                                                    <span className="text-xs font-black text-[var(--text-faint)] w-5 shrink-0">#{i + 1}</span>
                                                    <span className="flex-1 text-xs text-[var(--text-muted)] truncate font-mono">{url}</span>
                                                    <PhotoBadge url={url} onUpscale={handleUpscaleImage} />
                                                    <div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
                                                        <button type="button" onClick={() => moveImage(i, -1)} disabled={i === 0} className="p-1 rounded hover:bg-[var(--surface-2)] disabled:opacity-30" title="Subir"><ArrowUp className="w-3 h-3" /></button>
                                                        <button type="button" onClick={() => moveImage(i, 1)} disabled={i === images.length - 1} className="p-1 rounded hover:bg-[var(--surface-2)] disabled:opacity-30" title="Bajar"><ArrowDown className="w-3 h-3" /></button>
                                                        <button type="button" onClick={() => removeImage(i)} className="p-1 rounded hover:bg-[var(--err)]/10 text-[var(--err)]" title="Eliminar"><Trash2 className="w-3 h-3" /></button>
                                                    </div>
                                                </div>
                                            ))}
                                        </div>
                                    )}
                                    <div className="flex gap-2">
                                        <button type="button" onClick={() => fileInputRef.current?.click()} className="px-3 py-2 bg-[var(--surface)] text-[var(--accent-ink)] rounded-lg text-sm font-bold flex items-center gap-1 border border-[var(--border)]"><ImageIcon className="w-4 h-4" /> Subir archivo</button>
                                    </div>
                                    <div className="flex gap-2">
                                        <input type="url" value={newImageUrl} onChange={e => { setNewImageUrl(e.target.value); setImgInputError(null); }} onKeyDown={e => e.key === 'Enter' && addImage()} placeholder="https://... URL de imagen" className="flex-1 px-3 py-2 text-sm border border-[var(--border)] rounded-lg bg-[var(--surface)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)]" />
                                        <button type="button" onClick={addImage} className="px-3 py-2 bg-[var(--surface)] text-[var(--accent-ink)] rounded-lg text-sm font-bold flex items-center gap-1 border border-[var(--border)]"><Plus className="w-4 h-4" /> Agregar</button>
                                    </div>
                                    <div className="flex gap-2">
                                        <input type="url" value={extractUrl} onChange={e => { setExtractUrl(e.target.value); setImgInputError(null); }} onKeyDown={e => e.key === 'Enter' && extractImagesFromUrl()} placeholder="https://... página (extrae sus fotos)" className="flex-1 px-3 py-2 text-sm border border-[var(--border)] rounded-lg bg-[var(--surface)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)]" />
                                        <button type="button" onClick={extractImagesFromUrl} disabled={extracting} className="px-3 py-2 bg-[var(--surface)] text-[var(--accent-ink)] rounded-lg text-sm font-bold flex items-center gap-1 border border-[var(--border)] disabled:opacity-50">{extracting ? <Loader2 className="w-4 h-4 animate-spin" /> : <ImageIcon className="w-4 h-4" />} Extraer</button>
                                    </div>
                                    {imgInputError && <p className="text-xs text-[var(--err)]">{imgInputError}</p>}
                                </div>
                            )}
                            {/* Identificación del producto — editable (en catálogo se bloquean marca/modelo/GTIN) */}
                            <div className="p-3 bg-[var(--surface-2)] rounded-lg border border-[var(--border)] space-y-2">
                                <div className="flex items-center justify-between gap-2">
                                    <p className="text-[10px] font-bold uppercase text-[var(--text-faint)] tracking-wider">Identificación del producto</p>
                                    {catalogProductId && (
                                        <span className="text-[10px] text-[var(--warn)]">Catálogo: {catalogProductId}</span>
                                    )}
                                </div>
                                {catalogProductId && (
                                    <p className="text-[10px] text-[var(--warn)] bg-[var(--warn)]/10 border border-[var(--warn)]/30 rounded px-2 py-1">
                                        Marca, modelo y GTIN los aporta el catálogo (bloqueados). El resto es editable.
                                    </p>
                                )}
                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                                    <label className="block">
                                        <span className="text-[10px] font-semibold text-[var(--text-muted)]">SKU</span>
                                        <input
                                            type="text"
                                            value={skuOverride}
                                            onChange={e => setSkuOverride(e.target.value)}
                                            placeholder={sourcePublicacion?.sku || articleData?.modelo || ''}
                                            className="mt-0.5 w-full px-2.5 py-1.5 text-sm border border-[var(--border)] rounded-lg bg-[var(--surface)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)] font-mono"
                                        />
                                        {packQtyNum > 1 && (
                                            <button
                                                type="button"
                                                onClick={() => setSkuOverride(() => {
                                                    const base = (skuOverride || sourcePublicacion?.sku || articleData?.modelo || '').replace(/\s*-\s*\d+X\s*$/i, '').trim();
                                                    return base ? `${base}-${packQtyNum}X` : `${packQtyNum}X`;
                                                })}
                                                className="text-[10px] font-bold text-[var(--accent)] hover:underline mt-1"
                                            >
                                                Sugerir sufijo de pack: {`${(skuOverride || sourcePublicacion?.sku || articleData?.modelo || '').replace(/\s*-\s*\d+X\s*$/i, '').trim()}-${packQtyNum}X`}
                                            </button>
                                        )}
                                    </label>
                                    <label className="block">
                                        <span className="text-[10px] font-semibold text-[var(--text-muted)]">
                                            Marca {isStandalone && registerInCatalog && <span className="text-[var(--err)]">*</span>}
                                        </span>
                                        <input
                                            type="text"
                                            value={marcaOverride}
                                            onChange={e => setMarcaOverride(e.target.value)}
                                            disabled={!!catalogProductId}
                                            placeholder={sourcePublicacion?.marca || articleData?.marca || ''}
                                            className="mt-0.5 w-full px-2.5 py-1.5 text-sm border border-[var(--border)] rounded-lg bg-[var(--surface)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)] disabled:opacity-50 disabled:cursor-not-allowed"
                                        />
                                    </label>
                                    <label className="block">
                                        <span className="text-[10px] font-semibold text-[var(--text-muted)]">
                                            Modelo {isStandalone && registerInCatalog && <span className="text-[var(--err)]">*</span>}
                                        </span>
                                        <input
                                            type="text"
                                            value={modeloOverride}
                                            onChange={e => setModeloOverride(e.target.value)}
                                            disabled={!!catalogProductId}
                                            placeholder={sourcePublicacion?.modelo || articleData?.modelo || ''}
                                            className="mt-0.5 w-full px-2.5 py-1.5 text-sm border border-[var(--border)] rounded-lg bg-[var(--surface)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)] disabled:opacity-50 disabled:cursor-not-allowed font-mono"
                                        />
                                    </label>
                                    <div className="sm:col-span-2 space-y-2 pt-1">
                                        <div className="flex flex-wrap items-center justify-between gap-2">
                                            <span className="text-[10px] font-semibold text-[var(--text-muted)]">
                                                Código universal (GTIN / EAN / UPC)
                                            </span>
                                            <div className="inline-flex rounded-lg border border-[var(--border)] bg-[var(--surface)] p-0.5 text-[10px] font-bold">
                                                <button
                                                    type="button"
                                                    disabled={!!catalogProductId}
                                                    onClick={() => setGtinMode('gtin')}
                                                    className={cn(
                                                        'px-2 py-0.5 rounded-md transition-colors disabled:opacity-50',
                                                        gtinMode === 'gtin'
                                                            ? 'bg-[var(--accent)] text-[var(--accent-ink)]'
                                                            : 'text-[var(--text-muted)] hover:text-[var(--text)]',
                                                    )}
                                                >
                                                    Con GTIN
                                                </button>
                                                <button
                                                    type="button"
                                                    disabled={!!catalogProductId}
                                                    onClick={() => setGtinMode('empty')}
                                                    className={cn(
                                                        'px-2 py-0.5 rounded-md transition-colors disabled:opacity-50',
                                                        gtinMode === 'empty'
                                                            ? 'bg-[var(--accent)] text-[var(--accent-ink)]'
                                                            : 'text-[var(--text-muted)] hover:text-[var(--text)]',
                                                    )}
                                                >
                                                    Sin GTIN (Kit / sin código)
                                                </button>
                                            </div>
                                        </div>

                                        {/* Capacidades reales de la categoría en MeLi */}
                                        {activeGtinCaps && (
                                            <div className="flex flex-wrap gap-1.5 text-[10px]">
                                                <span className={cn(
                                                    'px-1.5 py-0.5 rounded font-semibold border',
                                                    activeGtinCaps.multivalued
                                                        ? 'bg-[var(--ok)]/10 text-[var(--ok)] border-[var(--ok)]/30'
                                                        : 'bg-[var(--warn)]/10 text-[var(--warn)] border-[var(--warn)]/30',
                                                )}>
                                                    {activeGtinCaps.multivalued
                                                        ? '✓ Acepta varios GTIN (coma)'
                                                        : '✕ Solo 1 GTIN'}
                                                </span>
                                                <span className={cn(
                                                    'px-1.5 py-0.5 rounded font-semibold border',
                                                    allowsEmptyGtin
                                                        ? 'bg-[var(--ok)]/10 text-[var(--ok)] border-[var(--ok)]/30'
                                                        : 'bg-[var(--err)]/10 text-[var(--err)] border-[var(--err)]/30',
                                                )}>
                                                    {allowsEmptyGtin
                                                        ? '✓ Permite Sin GTIN (kit/pack)'
                                                        : activeGtinCaps.gtin_required_for_brand
                                                            ? `✕ Exige GTIN para marca "${activeGtinCaps.conditional_brand || effectiveBrand}" (aun siendo kit)`
                                                            : '✕ Exige GTIN (no permite Sin GTIN)'}
                                                </span>
                                            </div>
                                        )}

                                        {gtinMode === 'gtin' ? (
                                            <div>
                                                <input
                                                    type="text"
                                                    value={gtinOverride}
                                                    onChange={e => setGtinOverride(e.target.value)}
                                                    disabled={!!catalogProductId}
                                                    placeholder={codigoUniversal || sourcePublicacion?.gtin || '1 o varios separados por coma (ej. 660731623444,660731623451)'}
                                                    className="w-full px-2.5 py-1.5 text-sm border border-[var(--border)] rounded-lg bg-[var(--surface)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)] disabled:opacity-50 disabled:cursor-not-allowed font-mono"
                                                />
                                                {parsedEffectiveGtins.list.length > 1 && (
                                                    <p className="text-[10px] text-[var(--info)] mt-1">
                                                        Detectados {parsedEffectiveGtins.list.length} GTINs válidos: se enviarán como{' '}
                                                        <code className="font-mono">{parsedEffectiveGtins.joined}</code>
                                                    </p>
                                                )}
                                                {parsedEffectiveGtins.invalid.length > 0 && (
                                                    <p className="text-[10px] text-[var(--err)] mt-1">
                                                        GTIN inválido ({parsedEffectiveGtins.invalid.join(', ')}): cada código debe tener entre 8 y 14 dígitos.
                                                    </p>
                                                )}
                                                {parsedEffectiveGtins.list.length > 1 && activeGtinCaps && !activeGtinCaps.multivalued && (
                                                    <p className="text-[10px] text-[var(--err)] mt-1">
                                                        Esta categoría no admite múltiples GTINs. Deja solo 1 o cambia a &quot;Sin GTIN&quot;.
                                                    </p>
                                                )}
                                            </div>
                                        ) : (
                                            <div className="space-y-1.5">
                                                <select
                                                    value={emptyGtinReason}
                                                    onChange={e => setEmptyGtinReason(e.target.value)}
                                                    disabled={!!catalogProductId || Boolean(activeGtinCaps && !allowsEmptyGtin)}
                                                    className="w-full px-2.5 py-1.5 text-sm border border-[var(--border)] rounded-lg bg-[var(--surface)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)] disabled:opacity-50"
                                                >
                                                    {(activeGtinCaps?.empty_reasons?.length ? activeGtinCaps.empty_reasons : DEFAULT_EMPTY_GTIN_REASONS).map(r => (
                                                        <option key={r.id} value={r.id}>{r.name}</option>
                                                    ))}
                                                </select>
                                                {activeGtinCaps && !allowsEmptyGtin && (
                                                    <p className="text-[10px] text-[var(--err)] bg-[var(--err)]/10 border border-[var(--err)]/30 rounded px-2 py-1">
                                                        {activeGtinCaps.gtin_required_for_brand
                                                            ? `MeLi exige GTIN obligatorio para la marca "${activeGtinCaps.conditional_brand || effectiveBrand}" en esta categoría aun marcando kit. Cambia arriba a "Con GTIN"${activeGtinCaps.multivalued ? ' y captura 1 o varios GTINs separados por coma' : ''}.`
                                                            : 'Esta categoría no acepta publicación sin GTIN en MeLi; cambia a "Con GTIN" y captura 1 o varios GTINs separados por coma.'}
                                                    </p>
                                                )}
                                            </div>
                                        )}

                                        <label className="inline-flex items-center gap-2 text-[11px] text-[var(--text-muted)] cursor-pointer">
                                            <input
                                                type="checkbox"
                                                checked={isKit || (gtinMode === 'empty' && emptyGtinReason === '17055159') || parsedEffectiveGtins.list.length > 1}
                                                disabled={(gtinMode === 'empty' && emptyGtinReason === '17055159') || parsedEffectiveGtins.list.length > 1}
                                                onChange={e => setIsKit(e.target.checked)}
                                                className="w-3.5 h-3.5 rounded text-[var(--accent)] focus:ring-[var(--accent)]"
                                            />
                                            <span>Marcar como kit (<code className="font-mono">IS_KIT = Sí</code> si la categoría lo soporta)</span>
                                        </label>
                                    </div>
                                </div>
                            </div>

                            {/* Datos Fiscales (SAT / CFDI) */}
                            {renderFiscalSection()}

                            {/* Voz de marca activa (transparencia) */}
                            <div className="flex items-center justify-between gap-2 text-[11px] px-1">
                                <span className="text-[var(--text-faint)]">
                                    Redacción IA: <span className="font-semibold text-[var(--text)]">Título {activeProfiles.title ? `"${activeProfiles.title}"` : 'default'}</span>
                                    {' · '}
                                    <span className="font-semibold text-[var(--text)]">Descripción {activeProfiles.description ? `"${activeProfiles.description}"` : 'default'}</span>
                                </span>
                                <a href="/prompt-profiles" target="_blank" rel="noreferrer" className="text-[var(--accent)] hover:underline shrink-0 font-semibold">Ajustar</a>
                            </div>

                            {/* Cuentas (multi-selección con semáforo 3 niveles en vivo) */}
                            <div>
                                <div className="flex items-center justify-between gap-2 mb-1.5">
                                    <label className="text-[10px] font-bold uppercase text-[var(--text-faint)] tracking-wider block">
                                        <Store className="w-3 h-3 inline mr-1" />Cuentas de destino <span className="text-[var(--err)]">*</span>
                                        <span className="ml-1 font-normal normal-case text-[var(--text-faint)]">puedes publicar en varias a la vez</span>
                                    </label>
                                    {checkingDups && (
                                        <span className="inline-flex items-center gap-1 text-[10px] text-[var(--text-faint)]">
                                            <Loader2 className="w-3 h-3 animate-spin" /> Revisando duplicados…
                                        </span>
                                    )}
                                </div>
                                <div className="space-y-1.5">
                                    {accounts.map(a => {
                                        const st = accountDupMap[a.id];
                                        const level = st?.level || 'free';
                                        const top = st?.matches?.[0];
                                        return (
                                            <div
                                                key={a.id}
                                                className={cn(
                                                    'p-2.5 rounded-lg border transition-colors',
                                                    level === 'exact'
                                                        ? 'border-[var(--err)]/40 bg-[var(--err)]/5'
                                                        : level === 'warning'
                                                            ? 'border-[var(--warn)]/40 bg-[var(--warn)]/5'
                                                            : 'border-[var(--border)] bg-[var(--surface)] hover:border-[var(--accent)]/50',
                                                )}
                                            >
                                                <label className="flex items-center justify-between gap-2 cursor-pointer">
                                                    <span className="flex items-center gap-2 min-w-0">
                                                        <input
                                                            type="checkbox"
                                                            checked={selectedAccounts.includes(a.id)}
                                                            onChange={() => toggleAccount(a.id)}
                                                            className="w-4 h-4 rounded text-[var(--accent)] focus:ring-[var(--accent)] shrink-0"
                                                        />
                                                        <span className="text-sm font-medium text-[var(--text)] truncate">{a.account_name}</span>
                                                    </span>
                                                    {st && (
                                                        <span
                                                            className={cn(
                                                                'text-[10px] px-2 py-0.5 rounded-full font-bold shrink-0',
                                                                level === 'exact'
                                                                    ? 'bg-[var(--err)]/15 text-[var(--err)]'
                                                                    : level === 'warning'
                                                                        ? 'bg-[var(--warn)]/15 text-[var(--warn)]'
                                                                        : 'bg-[var(--ok)]/15 text-[var(--ok)]',
                                                            )}
                                                        >
                                                            {level === 'exact' ? '🔴 Ya publicado' : level === 'warning' ? '🟡 Aviso' : '🟢 Libre'}
                                                        </span>
                                                    )}
                                                </label>
                                                {top && level !== 'free' && (
                                                    <div className="mt-1.5 ml-6 text-[11px] space-y-0.5">
                                                        <div className="flex items-center gap-1.5 flex-wrap">
                                                            <a
                                                                href={top.permalink || `https://articulo.mercadolibre.com.mx/${top.external_item_id.replace(/^(MLM)(\d+)$/, '$1-$2')}`}
                                                                target="_blank"
                                                                rel="noopener noreferrer"
                                                                className="inline-flex items-center gap-0.5 font-mono font-bold underline text-[var(--text)] hover:opacity-80"
                                                            >
                                                                <ExternalLink className="w-3 h-3" />
                                                                {top.external_item_id}
                                                            </a>
                                                            {top.listing_type_id && (
                                                                <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--surface-2)] border border-[var(--border)] font-mono">
                                                                    {top.listing_type_id === 'gold_special' ? 'Clásica' : top.listing_type_id === 'gold_pro' ? 'Premium' : top.listing_type_id}
                                                                </span>
                                                            )}
                                                            {top.seller_sku && <span className="font-mono text-[10px] text-[var(--text-muted)]">SKU: {top.seller_sku}</span>}
                                                            {top.cantidad_requerida != null && <span className="text-[10px] text-[var(--text-muted)]">{top.cantidad_requerida} pzas</span>}
                                                            <span className="text-[10px] text-[var(--text-faint)]">({top.status_externo})</span>
                                                        </div>
                                                        {top.titulo && <p className="text-[10px] text-[var(--text-muted)] truncate">{top.titulo}</p>}
                                                        <p className={cn('text-[10px] font-medium', level === 'exact' ? 'text-[var(--err)]' : 'text-[var(--warn)]')}>
                                                            {formatMatchReasonLabel(top.match_reason)}
                                                        </p>
                                                    </div>
                                                )}
                                            </div>
                                        );
                                    })}
                                </div>
                            </div>

                            {/* Tipo de listado */}
                            <div>
                                <label className="text-[10px] font-bold uppercase text-[var(--text-faint)] tracking-wider block mb-1.5">
                                    Tipo de listado
                                </label>
                                <select
                                    id="publish-listing-type"
                                    value={listingType}
                                    onChange={e => setListingType(e.target.value)}
                                    className="w-full px-3 py-2 text-sm border border-[var(--border)] rounded-lg focus:outline-none focus:ring-2 focus:ring-[var(--accent)] bg-[var(--surface)]"
                                >
                                    <option value="gold_special">Gold Special (recomendado)</option>
                                    <option value="gold_pro">Gold Pro</option>
                                    <option value="silver">Silver</option>
                                    <option value="free">Free</option>
                                </select>
                            </div>

                            {/* Regla de precio (opcional: forzar una distinta a la automática) */}
                            <div>
                                <label className="text-[10px] font-bold uppercase text-[var(--text-faint)] tracking-wider block mb-1.5">Regla de precio</label>
                                <select value={forceRuleId} onChange={e => setForceRuleId(e.target.value)} className="w-full px-3 py-2 text-sm border border-[var(--border)] rounded-lg focus:outline-none focus:ring-2 focus:ring-[var(--accent)] bg-[var(--surface)]">
                                    <option value="">Automática (por proveedor)</option>
                                    {pricingRules.map((r: any) => (
                                        <option key={r.id} value={r.id}>{r.name}{r.proveedor ? ` · ${r.proveedor}` : ''} · {r.cost_basis} · {r.margen_objetivo}%</option>
                                    ))}
                                </select>
                            </div>

                            {/* Compatibilidades vehiculares (autopartes) */}
                            {(() => {
                                const comps = articleData?.atributos_especificos?.compatibilidades;
                                if (!Array.isArray(comps) || comps.length === 0) return null;
                                const marcas = [...new Set(comps.map((c: any) => String(c?.marca ?? '').trim()).filter(Boolean))];
                                return (
                                    <div className="p-2 rounded bg-[var(--info)]/10 border border-[var(--info)]/30 text-[11px] text-[var(--info)]">
                                        Compatibilidades vehiculares: <strong>{comps.length}</strong> aplicación(es) · {marcas.join(', ') || 'sin marca'} — se enviarán a MeLi al publicar.
                                    </div>
                                );
                            })()}

                                {/* Auto-búsqueda en Catálogo al copiar publicación tradicional */}
                                {sourcePublicacion && !sourcePublicacion.id_producto_catalogo && gtinMode === 'gtin' && (
                                    <div className="p-2.5 rounded-lg border border-[var(--info)]/30 bg-[var(--info)]/10 text-xs space-y-1">
                                        <label className="inline-flex items-center gap-2 font-semibold text-[var(--info)] cursor-pointer">
                                            <input
                                                type="checkbox"
                                                checked={autoSearchCatalog}
                                                onChange={e => {
                                                    setAutoSearchCatalog(e.target.checked);
                                                    if (e.target.checked) setCatalogExplicitlyOmitted(false);
                                                }}
                                                className="w-3.5 h-3.5 rounded text-[var(--accent)] focus:ring-[var(--accent)]"
                                            />
                                            <span>Buscar coincidencia en Catálogo MeLi automáticamente por GTIN</span>
                                        </label>
                                        <p className="text-[10px] text-[var(--text-muted)] ml-5">
                                            Si el GTIN encuentra coincidencia en el Catálogo de MeLi, se mostrará en el Preview para vincularlo tras crear la tradicional.
                                        </p>
                                    </div>
                                )}

                                {/* Stock inicial y Piezas por venta */}
                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                    <div>
                                        {sourcePublicacion?.logistic_type === 'fulfillment' && (
                                            <div className="mb-2 p-2 rounded-lg border border-[var(--warn)]/40 bg-[var(--warn)]/10 text-[11px] text-[var(--warn)]">
                                                ⚠ Origen en Mercado Envíos Full: el stock de bodega de MeLi no se copia a otra cuenta (inicia en 0 / pausada para evitar sobreventa; ajústalo si tienes stock físico en tu bodega).
                                            </div>
                                        )}
                                        <label className="text-[10px] font-bold uppercase text-[var(--text-faint)] tracking-wider block mb-1.5" htmlFor="publish-stock">
                                            Stock inicial a publicar
                                        </label>
                                    <input
                                        id="publish-stock"
                                        type="number"
                                        min="0"
                                        value={stockOverride}
                                        onChange={e => setStockOverride(e.target.value)}
                                        placeholder={
                                            autoStockInfo
                                                ? `Auto: ${autoStockInfo.stock} (${autoStockInfo.modo === 'fisico_bodega' ? 'bodega' : autoStockInfo.modo})`
                                                : 'Auto (motor)'
                                        }
                                        className="w-full px-3 py-2 text-sm border border-[var(--border)] rounded-lg focus:outline-none focus:ring-2 focus:ring-[var(--accent)] bg-[var(--surface)] font-mono"
                                    />
                                    <p className="text-[10px] text-[var(--text-faint)] mt-1">
                                        {autoStockInfo
                                            ? `Sugerido por motor: ${autoStockInfo.stock} u. (${autoStockInfo.modo === 'fisico_bodega' ? 'bodega física' : autoStockInfo.modo}) · Bodega: ${autoStockInfo.bodega} · Preparación: ${autoStockInfo.dias_preparacion === 0 ? 'inmediato (0 días)' : `${autoStockInfo.dias_preparacion} días`}. Vacío = usar automático; 0 = pausar.`
                                            : 'Vacío = usar stock automático del motor (bodega o política). Si pones 0, se creará pausada con stock 0.'}
                                    </p>
                                    <label className="mt-2 inline-flex items-center gap-2 text-xs text-[var(--text)] cursor-pointer">
                                        <input
                                            type="checkbox"
                                            checked={createPaused || stockOverride === '0'}
                                            disabled={stockOverride === '0'}
                                            onChange={e => setCreatePaused(e.target.checked)}
                                            className="w-3.5 h-3.5 rounded text-[var(--accent)] focus:ring-[var(--accent)]"
                                        />
                                        <span>Crear pausada (sin activar ventas todavía)</span>
                                    </label>
                                </div>
                                <div>
                                    <label className="text-[10px] font-bold uppercase text-[var(--text-faint)] tracking-wider block mb-1.5" htmlFor="publish-pack-qty">
                                        Piezas por venta (a restar de catálogo)
                                    </label>
                                    <input
                                        id="publish-pack-qty"
                                        type="number"
                                        min="1"
                                        value={packQuantity}
                                        onChange={e => setPackQuantity(e.target.value)}
                                        onBlur={() => setPackQuantity(v => { const n = parseInt(v); return (n && n >= 1) ? String(n) : '1'; })}
                                        className="w-full px-3 py-2 text-sm border border-[var(--border)] rounded-lg focus:outline-none focus:ring-2 focus:ring-[var(--accent)] bg-[var(--surface)] font-mono font-bold text-[var(--accent)]"
                                    />
                                    <p className="text-[10px] text-[var(--text-faint)] mt-1">Piezas del artículo que descuenta cada venta (1 = unitario; 2, 4, 8, etc.).</p>
                                </div>
                            </div>

                            {/* Error general */}
                            {errorMsg && (
                                <div className="flex items-center gap-2 p-3 bg-[var(--err)]/10 rounded-lg border border-[var(--err)]/30">
                                    <AlertCircle className="w-4 h-4 text-[var(--err)] shrink-0" />
                                    <p className="text-xs text-[var(--err)] font-medium">{errorMsg}</p>
                                </div>
                            )}

                            {/* CTA — Preview (solo en etapa config) */}
                            {stage === 'config' && (
                                <button
                                    id="publish-preview-btn"
                                    onClick={() => handlePreview()}
                                    disabled={loading || selectedAccounts.length === 0}
                                    className="w-full flex items-center justify-center gap-2 py-3 bg-[var(--accent)] hover:brightness-110 disabled:opacity-50 disabled:cursor-not-allowed text-[var(--accent-ink)] font-bold rounded-xl transition-all shadow-sm"
                                >
                                    {loading
                                        ? <Loader2 className="w-4 h-4 animate-spin" />
                                        : <Eye className="w-4 h-4" />
                                    }
                                    {loading ? 'Procesando...' : 'Ver preview antes de publicar'}
                                </button>
                            )}
                        </>
                    )}

                    {/* -- ETAPA 2: PREVIEW (dry_run) ------------------------ */}
                    {stage === 'preview' && previewResult && (
                        <>
                            {/* 404 — artículo no encontrado */}
                            {previewResult.status === 404 && (
                                <div className="p-4 bg-[var(--err)]/10 border border-[var(--err)]/30 rounded-xl">
                                    <div className="flex items-center gap-2 mb-2">
                                        <XCircle className="w-5 h-5 text-[var(--err)]" />
                                        <h3 className="font-bold text-[var(--err)] text-sm">Artículo no encontrado en BD</h3>
                                    </div>
                                    <p className="text-xs text-[var(--err)] mb-2">{previewResult.data.error}</p>
                                    {previewResult.data.trace?.input && (
                                        <p className="text-xs font-mono bg-[var(--err)]/10 px-2 py-1 rounded text-[var(--err)]">
                                            articulo_id enviado: <strong>{previewResult.data.trace.input.articulo_id}</strong>
                                        </p>
                                    )}
                                    <p className="text-xs text-[var(--err)] mt-2">Verifica que el artículo siga existiendo en el catálogo.</p>
                                </div>
                            )}

                            {/* 409 — duplicado */}
                            {previewResult.status === 409 && (
                                <div className="p-4 bg-[var(--warn)]/10 border border-[var(--warn)]/30 rounded-xl">
                                    <div className="flex items-center gap-2 mb-2">
                                        <AlertCircle className="w-5 h-5 text-[var(--warn)]" />
                                        <h3 className="font-bold text-[var(--warn)] text-sm">Ya existe una publicación activa para esta cuenta</h3>
                                    </div>
                                    <p className="text-xs text-[var(--warn)] mb-2">{previewResult.data.error}</p>
                                    <p className="text-xs text-[var(--text-muted)] mb-3">
                                        Si estás creando o copiando una presentación en <strong>paquete (2, 4, 8, 12 piezas)</strong>, un bundle o una variante independiente, puedes continuar sin problema.
                                    </p>
                                    {previewResult.data.publicacion_existente && (
                                        <a
                                            href={`https://www.mercadolibre.com.mx/p/${previewResult.data.publicacion_existente}`}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            className="inline-flex items-center gap-1 text-xs font-bold text-[var(--warn)] hover:underline mb-4 block"
                                        >
                                            <ExternalLink className="w-3 h-3" />
                                            Ver {previewResult.data.publicacion_existente} existente en MeLi
                                        </a>
                                    )}
                                    <div className="pt-3 border-t border-[var(--warn)]/20 flex flex-col sm:flex-row gap-2">
                                        <button
                                            type="button"
                                            onClick={() => {
                                                setForceDuplicate(true);
                                                handlePreview(true);
                                            }}
                                            disabled={loading}
                                            className="flex-1 py-2 px-3 bg-[var(--warn)] text-[var(--bg)] font-bold rounded-lg text-xs hover:brightness-110 transition-colors flex items-center justify-center gap-1.5 shadow-sm"
                                        >
                                            <Send className="w-3.5 h-3.5" />
                                            Continuar (Paquete / Variante independiente)
                                        </button>
                                        <button
                                            type="button"
                                            onClick={resetPanel}
                                            className="py-2 px-3 border border-[var(--border)] text-[var(--text-muted)] hover:bg-[var(--bg)] font-bold rounded-lg text-xs transition-colors"
                                        >
                                            Volver
                                        </button>
                                    </div>
                                </div>
                            )}

                            {/* 422 — error de validación */}
                            {previewResult.status === 422 && (
                                <div className="p-4 bg-[var(--err)]/10 border border-[var(--err)]/30 rounded-xl">
                                    <div className="flex items-center gap-2 mb-2">
                                        <XCircle className="w-5 h-5 text-[var(--err)]" />
                                        <h3 className="font-bold text-[var(--err)] text-sm">Error de validación</h3>
                                    </div>
                                    <p className="text-xs text-[var(--err)] mb-2">{previewResult.data.error}</p>
                                    {previewResult.data.errores?.map((e: any, i: number) => {
                                        const txt = typeof e === 'string' ? e : `${e?.code ? `[${e.code}] ` : ''}${e?.message || JSON.stringify(e)}`;
                                        return (
                                            <p key={i} className="text-xs text-[var(--err)] font-mono bg-[var(--err)]/10 px-2 py-1 rounded mt-1">• {txt}</p>
                                        );
                                    })}
                                    {previewResult.data.meli_error && (
                                        <div className="mt-3 p-3 bg-[var(--err)]/10 rounded-lg border border-[var(--err)]/30">
                                            <p className="text-[10px] font-bold uppercase text-[var(--err)] mb-1.5">Detalle de MeLi</p>
                                            {previewResult.data.meli_error.message && (
                                                <p className="text-xs font-bold text-[var(--err)] mb-1">{previewResult.data.meli_error.message}</p>
                                            )}
                                            {previewResult.data.meli_error.cause?.map((c: any, i: number) => (
                                                <p key={i} className="text-xs text-[var(--err)] font-mono bg-[var(--surface)] px-2 py-1 rounded mt-1">[{c.code}] {c.message}</p>
                                            ))}
                                        </div>
                                    )}
                                </div>
                            )}

                            {/* OK — preview editable */}
                            {previewResult.status === 200 && previewResult.data.ok && (() => {
                                const t = previewResult.data.trace;
                                const candidates: any[] = t?.paso_5_categoria?.candidates || t?.paso_5_categoria?.alternativas || [];
                                const curCatId = categoryOverride || t?.paso_5_categoria?.category_id || '';
                                const primaryOpt = {
                                    category_id:   t?.paso_5_categoria?.category_id,
                                    category_name: t?.paso_5_categoria?.category_name,
                                    path:          t?.paso_5_categoria?.category_path || t?.paso_5_categoria?.category_name,
                                };
                                const allCatOptions = [
                                    primaryOpt,
                                    ...candidates.filter((a: any) => a.category_id !== t?.paso_5_categoria?.category_id),
                                ];
                                // Ruta a mostrar como display activo
                                const activePath = categoryOverride
                                    ? (catSelectedPath || categoryOverride)
                                    : (primaryOpt.path || primaryOpt.category_name || curCatId);
                                const reqAttrs: any[] = dynamicReqAttrs ?? (t?.paso_6_atributos?.required_detail || []);
                                const originalAttrs: any[] = t?.paso_8_attributes_final || [];
                                const previewDupByAcct: Record<string, AccountDuplicateStatus> = {
                                    ...accountDupMap,
                                    ...(t?.paso_1_5_duplicado?.by_account || {}),
                                };
                                const selectedExactAccounts = selectedAccounts.filter(
                                    id => previewDupByAcct[id]?.level === 'exact' && !sourcePublicacion,
                                );
                                const selectedWarningAccounts = selectedAccounts.filter(
                                    id => previewDupByAcct[id]?.level === 'warning',
                                );
                                const unconfirmedExactAccounts = selectedExactAccounts.filter(
                                    id => !confirmedDupAccounts[id],
                                );
                                const gtinBlockingError =
                                    gtinMode === 'empty' && activeGtinCaps && !allowsEmptyGtin
                                        ? (activeGtinCaps.gtin_required_for_brand
                                            ? `MeLi exige GTIN obligatorio para la marca "${activeGtinCaps.conditional_brand || effectiveBrand}" en ${curCatId} aun marcando kit. Vuelve y usa "Con GTIN"${activeGtinCaps.multivalued ? ' (acepta varios separados por coma)' : ''}.`
                                            : 'La categoría actual no acepta publicación sin GTIN (EMPTY_GTIN_REASON). Cambia arriba a "Con GTIN" y captura 1 o varios GTINs.')
                                        : gtinMode === 'gtin' && parsedEffectiveGtins.invalid.length > 0
                                            ? `GTIN inválido (${parsedEffectiveGtins.invalid.join(', ')}): cada código debe tener entre 8 y 14 dígitos.`
                                            : gtinMode === 'gtin' && parsedEffectiveGtins.list.length > 1 && activeGtinCaps && !activeGtinCaps.multivalued
                                                ? 'Esta categoría solo acepta 1 GTIN (no múltiples separados por coma). Deja 1 código o usa "Sin GTIN".'
                                                : null;
                                return (
                                    <div className="space-y-4">
                                        <div className="flex items-center gap-2 p-3 bg-[var(--ok)]/10 border border-[var(--ok)]/30 rounded-xl">
                                            <CheckCircle2 className="w-5 h-5 text-[var(--ok)] shrink-0" />
                                            <div>
                                                <p className="font-bold text-[var(--ok)] text-sm">Preview listo — revisa y confirma</p>
                                                <p className="text-xs text-[var(--ok)]">Cuenta: <strong>{accountName}</strong>{t?.paso_3_precio?.sale_price ? <span> · Precio: <strong>{new Intl.NumberFormat('es-MX',{style:'currency',currency:'MXN'}).format(t.paso_3_precio.sale_price)}</strong></span> : null}</p>
                                            </div>
                                        </div>

                                        {t?.paso_5_3_pausada && (
                                            <div className="flex items-start gap-2.5 p-3 bg-[var(--info)]/10 border border-[var(--info)]/30 rounded-xl text-xs text-[var(--info)]">
                                                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                                                <p>
                                                    Esta publicación nacerá <strong>pausada</strong> en Mercado Libre
                                                    {t.paso_5_3_pausada.stock_cero ? ' con stock 0.' : '.'}
                                                </p>
                                            </div>
                                        )}

                                        {t?.paso_12_5_advertencia && (
                                            <div className="flex items-start gap-2.5 p-3 bg-[var(--warn)]/10 border border-[var(--warn)]/30 rounded-xl text-xs text-[var(--warn)]">
                                                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                                                <p>{t.paso_12_5_advertencia}</p>
                                            </div>
                                        )}

                                        {(gtinBlockingError || t?.paso_6_gtin_advertencia) && (
                                            <div className="flex items-start gap-2.5 p-3 bg-[var(--err)]/10 border border-[var(--err)]/30 rounded-xl text-xs text-[var(--err)]">
                                                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                                                <p>{gtinBlockingError || t?.paso_6_gtin_advertencia}</p>
                                            </div>
                                        )}

                                        {t?.paso_0_5_catalogo && (
                                            <div className="p-2.5 rounded-lg border border-[var(--info)]/30 bg-[var(--info)]/10 text-xs text-[var(--info)]">
                                                {t.paso_0_5_catalogo.accion === 'vinculara_existente'
                                                    ? <>Se detectó un artículo coincidente en Catálogo Maestro (<strong>{t.paso_0_5_catalogo.articulo_id}</strong> · {t.paso_0_5_catalogo.nombre}) — se vinculará sin duplicarlo.</>
                                                    : <>Al publicar se dará de alta en <strong>Catálogo Maestro</strong> (<code className="font-mono">origin = &apos;web&apos;</code>) y se sincronizará con Google Sheets.</>}
                                            </div>
                                        )}

                                        {/* SKU — confirmación final editable (paquete) */}
                                        <div className="p-3 bg-[var(--surface-2)] rounded-lg border border-[var(--border)] space-y-2">
                                            <label className="block">
                                                <span className="text-[10px] font-bold uppercase text-[var(--text-faint)] tracking-wider">SKU en MeLi</span>
                                                <input
                                                    type="text"
                                                    value={skuOverride}
                                                    onChange={e => setSkuOverride(e.target.value)}
                                                    placeholder={sourcePublicacion?.sku || articleData?.modelo || ''}
                                                    className="mt-1 w-full px-2.5 py-1.5 text-sm border border-[var(--border)] rounded-lg bg-[var(--surface)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)] font-mono"
                                                />
                                            </label>
                                            {packQtyNum > 1 && (
                                                <button
                                                    type="button"
                                                    onClick={() => setSkuOverride(() => {
                                                        const base = (skuOverride || sourcePublicacion?.sku || articleData?.modelo || '').replace(/\s*-\s*\d+X\s*$/i, '').trim();
                                                        return base ? `${base}-${packQtyNum}X` : `${packQtyNum}X`;
                                                    })}
                                                    className="text-[10px] font-bold text-[var(--accent)] hover:underline"
                                                >
                                                    Sugerir sufijo de pack: {`${(skuOverride || sourcePublicacion?.sku || articleData?.modelo || '').replace(/\s*-\s*\d+X\s*$/i, '').trim()}-${packQtyNum}X`}
                                                </button>
                                            )}
                                        </div>

                                        {/* Semáforo de duplicados por cuenta seleccionada (🟢 libre / 🟡 aviso / 🔴 exacto) */}
                                        {selectedWarningAccounts.length > 0 && (
                                            <div className="flex items-start gap-2.5 p-3 bg-[var(--warn)]/10 border border-[var(--warn)]/30 rounded-xl text-xs">
                                                <AlertCircle className="w-4 h-4 text-[var(--warn)] shrink-0 mt-0.5" />
                                                <div className="flex-1 space-y-1.5">
                                                    <p className="font-bold text-[var(--warn)]">🟡 Aviso de coincidencia parcial (no bloquea):</p>
                                                    {selectedWarningAccounts.map(acctId => {
                                                        const ctaName = accounts.find(a => a.id === acctId)?.account_name || acctId;
                                                        const matches = previewDupByAcct[acctId]?.matches || [];
                                                        return matches.map(m => (
                                                            <div key={`${acctId}-${m.external_item_id}`} className="space-y-0.5 border-l-2 border-[var(--warn)]/40 pl-2">
                                                                <div className="flex items-center gap-1.5 flex-wrap">
                                                                    <span className="font-semibold text-[var(--text)]">{ctaName}:</span>
                                                                    <a
                                                                        href={m.permalink || `https://articulo.mercadolibre.com.mx/${m.external_item_id.replace(/^(MLM)(\d+)$/, '$1-$2')}`}
                                                                        target="_blank"
                                                                        rel="noopener noreferrer"
                                                                        className="inline-flex items-center gap-1 font-mono font-bold text-[var(--warn)] underline hover:opacity-80"
                                                                    >
                                                                        <ExternalLink className="w-3 h-3" />
                                                                        {m.external_item_id}
                                                                    </a>
                                                                    {m.listing_type_id && <span className="text-[10px] font-mono text-[var(--text-muted)]">{m.listing_type_id === 'gold_special' ? 'Clásica' : m.listing_type_id === 'gold_pro' ? 'Premium' : m.listing_type_id}</span>}
                                                                    {m.seller_sku && <span className="text-[10px] font-mono text-[var(--text-muted)]">SKU: {m.seller_sku}</span>}
                                                                    {m.cantidad_requerida != null && <span className="text-[10px] text-[var(--text-muted)]">({m.cantidad_requerida} pzas)</span>}
                                                                </div>
                                                                {m.titulo && <p className="text-[10px] text-[var(--text-muted)] truncate">{m.titulo}</p>}
                                                                <p className="text-[10px] text-[var(--warn)] font-medium">{formatMatchReasonLabel(m.match_reason)}</p>
                                                            </div>
                                                        ));
                                                    })}
                                                </div>
                                            </div>
                                        )}

                                        {selectedExactAccounts.length > 0 && (
                                            <div className="p-3 bg-[var(--err)]/10 border border-[var(--err)]/40 rounded-xl text-xs space-y-2.5">
                                                <div className="flex items-center gap-2">
                                                    <AlertCircle className="w-4 h-4 text-[var(--err)] shrink-0" />
                                                    <p className="font-bold text-[var(--err)]">
                                                        🔴 Ya existe publicación idéntica — confirma por cuenta o quítala antes de publicar
                                                    </p>
                                                </div>
                                                {selectedExactAccounts.map(acctId => {
                                                    const ctaName = accounts.find(a => a.id === acctId)?.account_name || acctId;
                                                    const m = previewDupByAcct[acctId]?.matches?.[0];
                                                    if (!m) return null;
                                                    return (
                                                        <div key={acctId} className="p-2.5 rounded-lg bg-[var(--surface)] border border-[var(--err)]/30 space-y-1.5">
                                                            <div className="flex items-center justify-between gap-2 flex-wrap">
                                                                <span className="font-bold text-[var(--text)]">{ctaName}</span>
                                                                <button
                                                                    type="button"
                                                                    onClick={() => toggleAccount(acctId)}
                                                                    className="px-2 py-0.5 text-[10px] font-bold text-[var(--err)] border border-[var(--err)]/40 rounded hover:bg-[var(--err)]/10"
                                                                >
                                                                    Quitar cuenta
                                                                </button>
                                                            </div>
                                                            <div className="flex items-center gap-1.5 flex-wrap text-[11px]">
                                                                <a
                                                                    href={m.permalink || `https://articulo.mercadolibre.com.mx/${m.external_item_id.replace(/^(MLM)(\d+)$/, '$1-$2')}`}
                                                                    target="_blank"
                                                                    rel="noopener noreferrer"
                                                                    className="inline-flex items-center gap-1 font-mono font-bold text-[var(--err)] underline hover:opacity-80"
                                                                >
                                                                    <ExternalLink className="w-3 h-3" />
                                                                    {m.external_item_id}
                                                                </a>
                                                                {m.listing_type_id && <span className="font-mono text-[10px] text-[var(--text-muted)]">{m.listing_type_id === 'gold_special' ? 'Clásica' : m.listing_type_id === 'gold_pro' ? 'Premium' : m.listing_type_id}</span>}
                                                                {m.seller_sku && <span className="font-mono text-[10px] text-[var(--text-muted)]">SKU: {m.seller_sku}</span>}
                                                                {m.cantidad_requerida != null && <span className="text-[10px] text-[var(--text-muted)]">{m.cantidad_requerida} pzas</span>}
                                                                {m.precio_venta != null && <span className="font-mono text-[10px] text-[var(--text-muted)]">${m.precio_venta}</span>}
                                                                <span className="text-[10px] text-[var(--text-faint)]">({m.status_externo})</span>
                                                            </div>
                                                            {m.titulo && <p className="text-[10px] text-[var(--text-muted)] truncate">{m.titulo}</p>}
                                                            <label className="flex items-center gap-2 pt-1 text-[11px] font-semibold text-[var(--text)] cursor-pointer">
                                                                <input
                                                                    type="checkbox"
                                                                    checked={!!confirmedDupAccounts[acctId]}
                                                                    onChange={e => setConfirmedDupAccounts(prev => ({ ...prev, [acctId]: e.target.checked }))}
                                                                    className="w-4 h-4 rounded text-[var(--err)] focus:ring-[var(--err)]"
                                                                />
                                                                <span>Confirmo publicar duplicado exacto en {ctaName}</span>
                                                            </label>
                                                        </div>
                                                    );
                                                })}
                                            </div>
                                        )}

                                        {/* Fotos — editar en el preview */}
                                        <div className="p-3 bg-[var(--surface-2)] rounded-lg border border-[var(--border)] space-y-2">
                                            <p className="text-[10px] font-bold uppercase text-[var(--text-faint)] tracking-wider">Fotos</p>
                                            {images.length > 0 && (
                                                <div className="space-y-1.5">
                                                    {images.map((url, i) => (
                                                        <div key={i} className="flex items-center gap-2 p-2 bg-[var(--bg)] rounded-lg border border-[var(--border)] group">
                                                            <div className="w-10 h-10 rounded-md overflow-hidden shrink-0 border border-[var(--border)] bg-[var(--surface)]">
                                                                <img src={url} alt="" className="w-full h-full object-cover" onError={e => (e.currentTarget.style.display = 'none')} />
                                                            </div>
                                                            <span className="text-xs font-black text-[var(--text-faint)] w-5 shrink-0">#{i + 1}</span>
                                                            <span className="flex-1 text-xs text-[var(--text-muted)] truncate font-mono">{url}</span>
                                                                <PhotoBadge url={url} onUpscale={handleUpscaleImage} />
                                                            <div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
                                                                <button onClick={() => moveImage(i, -1)} disabled={i === 0} className="p-1 rounded hover:bg-[var(--surface-2)] disabled:opacity-30" title="Subir"><ArrowUp className="w-3 h-3" /></button>
                                                                <button onClick={() => moveImage(i, 1)} disabled={i === images.length - 1} className="p-1 rounded hover:bg-[var(--surface-2)] disabled:opacity-30" title="Bajar"><ArrowDown className="w-3 h-3" /></button>
                                                                <button onClick={() => removeImage(i)} className="p-1 rounded hover:bg-[var(--err)]/10 text-[var(--err)]" title="Eliminar"><Trash2 className="w-3 h-3" /></button>
                                                            </div>
                                                        </div>
                                                    ))}
                                                </div>
                                            )}
                                            <div className="flex gap-2">
                                                <button onClick={() => fileInputRef.current?.click()} className="px-3 py-2 bg-[var(--surface)] text-[var(--accent-ink)] rounded-lg text-sm font-bold flex items-center gap-1"><ImageIcon className="w-4 h-4" /> Subir archivo</button>
                                            </div>
                                            <div className="flex gap-2">
                                                <input type="url" value={newImageUrl} onChange={e => { setNewImageUrl(e.target.value); setImgInputError(null); }} onKeyDown={e => e.key === 'Enter' && addImage()} placeholder="https://... URL de imagen" className="flex-1 px-3 py-2 text-sm border border-[var(--border)] rounded-lg bg-[var(--surface)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)]" />
                                                <button onClick={addImage} className="px-3 py-2 bg-[var(--surface)] text-[var(--accent-ink)] rounded-lg text-sm font-bold flex items-center gap-1"><Plus className="w-4 h-4" /> Agregar</button>
                                            </div>
                                            <div className="flex gap-2">
                                                <input type="url" value={extractUrl} onChange={e => { setExtractUrl(e.target.value); setImgInputError(null); }} onKeyDown={e => e.key === 'Enter' && extractImagesFromUrl()} placeholder="https://... página (extrae sus fotos)" className="flex-1 px-3 py-2 text-sm border border-[var(--border)] rounded-lg bg-[var(--surface)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)]" />
                                                <button onClick={extractImagesFromUrl} disabled={extracting} className="px-3 py-2 bg-[var(--surface)] text-[var(--accent-ink)] rounded-lg text-sm font-bold flex items-center gap-1 disabled:opacity-50">{extracting ? <Loader2 className="w-4 h-4 animate-spin" /> : <ImageIcon className="w-4 h-4" />} Extraer</button>
                                            </div>
                                            {imgInputError && <p className="text-xs text-[var(--err)]">{imgInputError}</p>}
                                        </div>

                                        {/* Catálogo — comparar con el producto */}
                                        <div className="p-3 bg-[var(--surface-2)] rounded-lg border border-[var(--border)] space-y-2">
                                            <div className="flex items-center justify-between gap-2">
                                                <div className="text-xs">
                                                    <p className="font-semibold text-[var(--text)]">Publicar en catálogo MeLi (opcional)</p>
                                                    <p className="text-[10px] text-[var(--text-faint)]">Compara tus datos con el catálogo antes de usarlo.</p>
                                                </div>
                                                <button type="button" onClick={searchCatalogByGtin} disabled={searchingCatalog || gtinMode === 'empty' || parsedEffectiveGtins.list.length !== 1} className="shrink-0 px-3 py-1.5 text-xs font-bold text-[var(--accent)] bg-[var(--accent)]/10 border border-[var(--accent)]/30 rounded-[var(--radius-sm)] hover:bg-[var(--accent)]/20 disabled:opacity-50">
                                                    {searchingCatalog ? <Loader2 className="w-3.5 h-3.5 animate-spin inline" /> : 'Buscar por GTIN'}
                                                </button>
                                            </div>
                                            {catalogListing && catalogProductId && (
                                                <div className="flex items-center justify-between gap-2 text-xs bg-[var(--ok)]/10 border border-[var(--ok)]/30 rounded p-2">
                                                    <span className="text-[var(--ok)] font-semibold">Publicando en catálogo: {catalogProductId}</span>
                                                    <button type="button" onClick={omitirCatalog} className="text-[var(--err)] font-bold hover:underline">Omitir</button>
                                                </div>
                                            )}
                                            {catalogResults.length > 0 && (
                                                <div className="space-y-2 max-h-[28rem] overflow-y-auto">
                                                    {catalogResults.map((r: any) => (
                                                        <div key={r.catalog_product_id} className="p-2.5 bg-[var(--surface)] rounded border border-[var(--border)]">
                                                            <CatalogComparePanel
                                                                compact
                                                                source={{
                                                                    titulo: articleData?.nombre || nombreArticulo || manualNombre,
                                                                    pictures: images.length ? images : preloadedSuggestions,
                                                                    brand: articleData?.marca || marcaOverride || null,
                                                                    model: articleData?.modelo || modeloOverride || null,
                                                                    gtin: articleData?.codigo_universal || codigoUniversal || gtinOverride || null,
                                                                    weight_g: articleData?.peso_kg != null ? Math.round(articleData.peso_kg * 1000) : null,
                                                                    length_cm: articleData?.largo_cm != null ? Number(articleData.largo_cm) : null,
                                                                    width_cm: articleData?.ancho_cm != null ? Number(articleData.ancho_cm) : null,
                                                                    height_cm: articleData?.alto_cm != null ? Number(articleData.alto_cm) : null,
                                                                }}
                                                                candidate={{
                                                                    id: r.catalog_product_id,
                                                                    name: r.titulo || '',
                                                                    domain_id: r.domain_id || null,
                                                                    picture: r.thumbnail || null,
                                                                    pictures: r.pictures || [],
                                                                    reference_price: r.precio_referencia ?? null,
                                                                    attributes: r.atributos || [],
                                                                }}
                                                                actions={
                                                                    <div className="flex items-center justify-end gap-2 pt-1 border-t border-[var(--border)]">
                                                                        <button type="button" onClick={() => omitirCatalog()} className="px-2 py-1 text-[10px] font-bold text-[var(--text-muted)] hover:text-[var(--text)]">No coincide</button>
                                                                        <button type="button" onClick={() => usarCatalog(r)} className="px-3 py-1 text-[10px] font-bold text-[var(--accent-ink)] bg-[var(--accent)] rounded hover:brightness-110">Coincide — usar catálogo</button>
                                                                    </div>
                                                                }
                                                            />
                                                        </div>
                                                    ))}
                                                </div>
                                            )}
                                        </div>

                                        {/* Categoría */}
                                        <div>
                                            <label className="text-[10px] font-bold uppercase text-[var(--text-faint)] tracking-wider block mb-1.5"><Tag className="w-3 h-3 inline mr-1" />Categoría MeLi</label>
                                            {/* Ruta activa (auto-predicha o seleccionada) */}
                                            <div className="w-full px-3 py-2 text-sm border border-[var(--border)] rounded-lg bg-[var(--bg)]">
                                                <span className="font-mono text-[10px] text-[var(--text-faint)] mr-2">{curCatId}</span>
                                                <span className="text-[var(--text-muted)]">{activePath}</span>
                                            </div>
                                            {/* Select multi-opción solo si hay varias del dry-run */}
                                            {allCatOptions.length > 1 && (
                                                <select
                                                    value={curCatId}
                                                    onChange={e => { setCategoryOverride(e.target.value); setCatSelectedPath(''); }}
                                                    className="mt-1 w-full px-3 py-2 text-sm border border-[var(--border)] rounded-lg focus:outline-none focus:ring-2 focus:ring-[var(--accent)] bg-[var(--surface)] font-mono"
                                                >
                                                    {allCatOptions.map((opt: any) => opt?.category_id && (
                                                        <option key={opt.category_id} value={opt.category_id}>
                                                            {opt.category_id}{opt.path ? ` — ${opt.path}` : (opt.category_name ? ` — ${opt.category_name}` : '')}
                                                        </option>
                                                    ))}
                                                </select>
                                            )}

                                            {/* Buscador live */}
                                            <div className="relative mt-2">
                                                <div className="flex items-center gap-1 px-3 py-2 border border-[var(--border)] rounded-lg bg-[var(--surface)] focus-within:ring-2 focus-within:ring-[var(--accent)]">
                                                    <Search className="w-3.5 h-3.5 text-[var(--text-faint)] shrink-0" />
                                                    <input
                                                        id="cat-search-input"
                                                        type="text"
                                                        value={catSearch}
                                                        onChange={e => {
                                                            const val = e.target.value;
                                                            setCatSearch(val);
                                                            if (catSearchTimer.current) clearTimeout(catSearchTimer.current);
                                                            if (val.trim().length < 2) { setCatSearchResults([]); return; }
                                                            catSearchTimer.current = setTimeout(async () => {
                                                                setCatSearchLoading(true);
                                                                try {
                                                                    const r = await fetch(`/api/publish/category-search?q=${encodeURIComponent(val.trim())}&marketplace_id=${encodeURIComponent(primaryAccount || '')}`);
                                                                    const d = await r.json();
                                                                    setCatSearchResults(d.ok ? d.candidates : []);
                                                                } catch { setCatSearchResults([]); }
                                                                finally { setCatSearchLoading(false); }
                                                            }, 400);
                                                        }}
                                                        placeholder="Buscar categoría en MeLi (ej. dado métrico)"
                                                        className="flex-1 text-sm bg-transparent outline-none placeholder:text-[var(--text-faint)]"
                                                    />
                                                    {catSearchLoading && <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--text-faint)] shrink-0" />}
                                                </div>
                                                {catSearchResults.length > 0 && (
                                                    <div className="absolute z-50 left-0 right-0 mt-1 bg-[var(--surface)] border border-[var(--border)] rounded-lg shadow-lg max-h-48 overflow-y-auto">
                                                        {catSearchResults.map((c: any) => (
                                                            <button
                                                                key={c.category_id}
                                                                type="button"
                                                                onClick={() => {
                                                                    setCategoryOverride(c.category_id);
                                                                    setCatSelectedPath(c.path || c.category_name || c.category_id);
                                                                    setCatSearch('');
                                                                    setCatSearchResults([]);
                                                                }}
                                                                className="w-full text-left px-3 py-2 text-xs hover:bg-[var(--warn)]/10 border-b border-[var(--border)] last:border-0"
                                                            >
                                                                <span className="font-mono font-bold text-[var(--text-muted)] text-[10px]">{c.category_id}</span>
                                                                <span className="text-[var(--text-muted)] ml-2">{c.path || c.category_name || ''}</span>
                                                            </button>
                                                        ))}
                                                    </div>
                                                )}
                                            </div>
                                            {/* Botón Re-ejecutar preview */}
                                            {categoryOverride && categoryOverride !== t?.paso_5_categoria?.category_id && (
                                                <button
                                                    id="re-preview-btn"
                                                    onClick={() => handleRePreview(categoryOverride)}
                                                    disabled={loading}
                                                    className="mt-2 w-full py-2 text-xs font-bold bg-[var(--info)]/10 border border-[var(--info)]/30 text-[var(--info)] rounded-lg hover:bg-[var(--info)]/20 disabled:opacity-50 transition-colors"
                                                >
                                                    {loading ? <Loader2 className="w-3 h-3 animate-spin inline mr-1" /> : '🔄'} Re-ejecutar preview con <span className="font-mono">{categoryOverride}</span>
                                                </button>
                                            )}
                                        </div>
                                        {(articulo_id || sourcePublicacion || manualNombre.trim()) && (
                                            <div className="flex flex-wrap gap-2">
                                                {/* Completar con IA */}
                                                <button
                                                    type="button"
                                                    onClick={completeWithAI}
                                                    disabled={loading}
                                                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold text-[var(--accent)] bg-[var(--accent)]/10 border border-[var(--accent)]/30 rounded-[var(--radius-sm)] hover:bg-[var(--accent)]/20 transition-colors disabled:opacity-50"
                                                >
                                                    {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ImageIcon className="w-3.5 h-3.5" />} Completar título y descripción con IA
                                                </button>
                                                {/* Enriquecer desde la web del proveedor (solo con articulo_id) */}
                                                {articulo_id && (
                                                    <button
                                                        type="button"
                                                        onClick={async () => {
                                                            setDescriptionTouched(true);
                                                            await enrichFromWeb();
                                                        }}
                                                        disabled={loading}
                                                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold text-[var(--ok)] bg-[var(--ok)]/10 border border-[var(--ok)]/30 rounded-[var(--radius-sm)] hover:bg-[var(--ok)]/20 transition-colors disabled:opacity-50"
                                                    >
                                                        {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : '🌐'} Enriquecer desde la web
                                                    </button>
                                                )}
                                            </div>
                                        )}
                                        {/* Aviso de discrepancia de años + preview específico de compatibilidades */}
                                        {t?.paso_12_5_compatibilidades_preview?.discrepancia_anios && (
                                            <div className="p-2.5 rounded-lg bg-amber-500/10 border border-amber-500/40 text-xs text-amber-600 flex items-start gap-2">
                                                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                                                <div>
                                                    <div className="font-bold">Discrepancia de años detectada</div>
                                                    <div>{t.paso_12_5_compatibilidades_preview.discrepancia_anios.mensaje}</div>
                                                </div>
                                            </div>
                                        )}
                                        {Array.isArray(t?.paso_12_5_compatibilidades_preview?.aplicaciones) && t.paso_12_5_compatibilidades_preview.aplicaciones.length > 0 && (
                                            <div className="p-2.5 rounded-lg bg-[var(--surface-2)]/60 border border-[var(--border)] text-xs space-y-1.5">
                                                <div className="font-bold text-[10px] uppercase tracking-wider text-[var(--text-faint)]">
                                                    Compatibilidades específicas a enviar ({t.paso_12_5_compatibilidades_preview.aplicaciones.length})
                                                </div>
                                                <div className="flex flex-wrap gap-1.5">
                                                    {t.paso_12_5_compatibilidades_preview.aplicaciones.slice(0, 6).map((ap: any, idx: number) => {
                                                        const details = [ap.motor, ap.carroceria, ap.puertas ? `${ap.puertas} ptas` : null, ap.transmision === 'automatic' ? 'Aut.' : ap.transmision === 'manual' ? 'Std.' : null, ap.traccion].filter(Boolean).join(' · ');
                                                        return (
                                                            <span key={idx} className="px-2 py-0.5 rounded border border-[var(--border)] bg-[var(--surface)] font-mono text-[10px]" title={ap.nota || ''}>
                                                                {ap.marca} {ap.modelo} {ap.anios}{details ? ` · ${details}` : ''}
                                                            </span>
                                                        );
                                                    })}
                                                    {t.paso_12_5_compatibilidades_preview.aplicaciones.length > 6 && (
                                                        <span className="px-2 py-0.5 text-[10px] text-[var(--text-faint)]">
                                                            +{t.paso_12_5_compatibilidades_preview.aplicaciones.length - 6} más
                                                        </span>
                                                    )}
                                                </div>
                                            </div>
                                        )}
                                        {/* Título (legacy: title completo; UP: family_name) */}
                                        {(() => {
                                            const titleVal = familyNameOverride !== '' ? familyNameOverride : (t?.paso_8_ai?.family_name || t?.paso_9_titulo?.title_legacy || '');
                                            const over = titleVal.length > 60;
                                            const aiChipsSource: string[] = aiTitleCandidates.length > 0
                                                ? aiTitleCandidates
                                                : (Array.isArray(t?.paso_9_titulo?.candidatos?.ia_alternativas) && t.paso_9_titulo.candidatos.ia_alternativas.length > 0
                                                    ? t.paso_9_titulo.candidatos.ia_alternativas
                                                    : (t?.paso_9_titulo?.candidatos?.ia ? [t.paso_9_titulo.candidatos.ia] : []));
                                            const chipOptions = [
                                                ...aiChipsSource.slice(0, 3).map((val: string, idx: number) => ({
                                                    k: `ia_${idx}`,
                                                    label: aiChipsSource.length > 1 ? `IA #${idx + 1}` : 'IA',
                                                    val,
                                                })),
                                                ...(t?.paso_9_titulo?.candidatos?.catalogo
                                                    ? [{ k: 'catalogo', label: 'Catálogo', val: t.paso_9_titulo.candidatos.catalogo }]
                                                    : []),
                                                ...(t?.paso_9_titulo?.candidatos?.mi_catalogo
                                                    ? [{ k: 'mi_catalogo', label: 'Mi catálogo', val: t.paso_9_titulo.candidatos.mi_catalogo }]
                                                    : []),
                                            ];
                                            return (
                                                <div>
                                                    <div className="flex items-center justify-between mb-1.5">
                                                        <label className="text-[10px] font-bold uppercase text-[var(--text-faint)] tracking-wider">Título (máx 60)</label>
                                                        <span className={cn("text-[10px] font-bold tabular-nums", over ? "text-[var(--err)]" : titleVal.length >= 54 ? "text-[var(--ok)]" : "text-[var(--text-faint)]")}>{titleVal.length}/60</span>
                                                    </div>
                                                    <input
                                                        type="text"
                                                        value={titleVal}
                                                        onChange={e => setFamilyNameOverride(e.target.value)}
                                                        maxLength={60}
                                                        className={cn("w-full px-3 py-2 text-sm border rounded-lg focus:outline-none focus:ring-2 font-mono",
                                                            over ? "border-[var(--err)] focus:ring-[var(--err)] text-[var(--err)]" : "border-[var(--border)] focus:ring-[var(--accent)]")}
                                                    />
                                                    {over && <p className="text-[10px] text-[var(--err)] mt-1">El título supera 60 caracteres. Recórtalo.</p>}
                                                    {chipOptions.length > 0 && (
                                                        <div className="flex flex-wrap gap-1.5 mt-1.5">
                                                            {chipOptions.map(o => {
                                                                const vStr = String(o.val);
                                                                const optLen = vStr.length;
                                                                const inRange = optLen >= 54 && optLen <= 60;
                                                                return (
                                                                    <button
                                                                        key={o.k}
                                                                        type="button"
                                                                        onClick={() => setFamilyNameOverride(vStr.slice(0, 60))}
                                                                        title={vStr}
                                                                        className="px-2 py-1 text-[10px] font-bold rounded border border-[var(--border)] bg-[var(--surface-2)] hover:border-[var(--accent)] text-left"
                                                                    >
                                                                        {o.label}{' '}
                                                                        <span className={cn('font-mono', inRange ? 'text-[var(--ok)]' : 'text-[var(--text-faint)]')}>
                                                                            ({optLen}/60)
                                                                        </span>
                                                                        :{' '}
                                                                        <span className="font-normal text-[var(--text-muted)]">
                                                                            {vStr.slice(0, 48)}{vStr.length > 48 ? '…' : ''}
                                                                        </span>
                                                                    </button>
                                                                );
                                                            })}
                                                        </div>
                                                    )}
                                                </div>
                                            );
                                        })()}
                                        {/* Descripción */}
                                        <div>
                                            <label className="text-[10px] font-bold uppercase text-[var(--text-faint)] tracking-wider block mb-1.5">Descripción</label>
                                            <textarea
                                                value={descriptionTouched ? descriptionOverride : (descriptionOverride || t?.paso_9_descripcion?.preview_text || '')}
                                                onChange={e => {
                                                    setDescriptionTouched(true);
                                                    setDescriptionOverride(e.target.value);
                                                }}
                                                rows={6}
                                                placeholder="Descripción del producto (vacío = se usa la del artículo/ficha técnica)"
                                                className="w-full px-3 py-2 text-sm border border-[var(--border)] rounded-lg focus:outline-none focus:ring-2 focus:ring-[var(--accent)] bg-[var(--surface)]"
                                            />
                                        </div>
                                        {/* Envío */}
                                        <div>
                                            <label className="text-[10px] font-bold uppercase text-[var(--text-faint)] tracking-wider block mb-1.5">Envío</label>
                                            <div className="space-y-2">
                                                <label className="flex items-center gap-2 text-xs text-[var(--text)] cursor-pointer">
                                                    <input type="checkbox" checked={freeShipping} onChange={e => setFreeShipping(e.target.checked)} className="w-4 h-4 rounded text-[var(--accent)] focus:ring-[var(--accent)]" />
                                                    Incluir envío gratis
                                                </label>
                                                <select value={shippingMode} onChange={e => setShippingMode(e.target.value)} className="w-full px-3 py-2 text-sm border border-[var(--border)] rounded-lg bg-[var(--surface)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)]">
                                                    <option value="me2">Mercado Envíos (ME2)</option>
                                                    <option value="custom">Envíos Personalizados (custom)</option>
                                                </select>
                                                {(() => {
                                                    const p = Number(priceOverride || (t?.paso_9_titulo?.price_final ?? t?.paso_3_precio?.sale_price ?? 0));
                                                    return p >= 299
                                                        ? <p className="text-[10px] text-[var(--info)]">Precio ≥ $299: MercadoLibre aplica envío gratis automáticamente en categorías elegibles.</p>
                                                        : <p className="text-[10px] text-[var(--text-faint)]">Precio &lt; $299: tú decides si incluir o no el envío gratis.</p>;
                                                })()}
                                            </div>
                                        </div>
                                        {/* Tiempo de elaboración */}
                                        <div>
                                            <label className="text-[10px] font-bold uppercase text-[var(--text-faint)] tracking-wider block mb-1.5">Días de preparación / elaboración</label>
                                            <input
                                                type="number"
                                                min="0"
                                                max="60"
                                                value={manufacturingDays}
                                                onChange={e => {
                                                    setManufacturingDaysTouched(true);
                                                    setManufacturingDays(e.target.value);
                                                }}
                                                placeholder={
                                                    autoStockInfo
                                                        ? (autoStockInfo.dias_preparacion > 0
                                                            ? `Auto: ${autoStockInfo.dias_preparacion} días`
                                                            : '0 = inmediato (bodega)')
                                                        : '0 = inmediato (no se envía el dato)'
                                                }
                                                className="w-full px-3 py-2 text-sm border border-[var(--border)] rounded-lg focus:outline-none focus:ring-2 focus:ring-[var(--accent)] font-mono"
                                            />
                                            <p className="text-[10px] text-[var(--text-faint)] mt-1">
                                                0 o vacío = envío inmediato (MeLi omite el tiempo). 1–60 = días de preparación.
                                                {autoStockInfo ? ` Motor sugiere: ${autoStockInfo.dias_preparacion} día(s) (${autoStockInfo.modo === 'fisico_bodega' ? 'stock en bodega' : autoStockInfo.modo}).` : ''}
                                            </p>
                                        </div>
                                        {/* Garantía */}
                                        <div>
                                            <label className="text-[10px] font-bold uppercase text-[var(--text-faint)] tracking-wider block mb-1.5">Garantía</label>
                                            <select
                                                value={warrantyTime}
                                                onChange={e => setWarrantyTime(e.target.value)}
                                                className="w-full px-3 py-2 text-sm border border-[var(--border)] rounded-lg bg-[var(--surface)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)]"
                                            >
                                                <option value="">Automática (1 mes o la de origen)</option>
                                                <option value="1 mes">Garantía del vendedor · 1 mes</option>
                                                <option value="3 meses">Garantía del vendedor · 3 meses</option>
                                                <option value="6 meses">Garantía del vendedor · 6 meses</option>
                                                <option value="12 meses">Garantía del vendedor · 12 meses</option>
                                                <option value="Sin garantía">Sin garantía</option>
                                            </select>
                                        </div>
                                        {/* Dimensiones del paquete */}
                                        <div>
                                            <label className="text-[10px] font-bold uppercase text-[var(--text-faint)] tracking-wider block mb-1.5"><Package className="w-3 h-3 inline mr-1" />Dimensiones del paquete</label>
                                            <div className="grid grid-cols-2 gap-2">
                                                {[
                                                    { id: 'SELLER_PACKAGE_HEIGHT', label: 'Alto',   unit: 'cm', traceKey: 'SELLER_PACKAGE_HEIGHT' },
                                                    { id: 'SELLER_PACKAGE_WIDTH',  label: 'Ancho',  unit: 'cm', traceKey: 'SELLER_PACKAGE_WIDTH'  },
                                                    { id: 'SELLER_PACKAGE_LENGTH', label: 'Largo',  unit: 'cm', traceKey: 'SELLER_PACKAGE_LENGTH' },
                                                    { id: 'SELLER_PACKAGE_WEIGHT', label: 'Peso',   unit: 'g',  traceKey: 'SELLER_PACKAGE_WEIGHT'  },
                                                ].map(({ id, label, unit, traceKey }) => {
                                                    const traceNum = parseDimNum(t?.paso_7_package_dimensions?.[traceKey]);
                                                    const currentVal = dimOverrides[id] !== undefined ? dimOverrides[id] : (traceNum != null ? String(traceNum) : '');
                                                    const isEdited = dimOverrides[id] !== undefined && dimOverrides[id] !== (traceNum != null ? String(traceNum) : '');
                                                    return (
                                                        <div key={id} className="relative">
                                                            <label className="text-[9px] uppercase text-[var(--text-faint)] font-bold">{label}</label>
                                                            <div className="flex items-center border border-[var(--border)] rounded-lg bg-[var(--surface)] overflow-hidden focus-within:ring-2 focus-within:ring-[var(--accent)]">
                                                                <input
                                                                    type="text"
                                                                    value={currentVal}
                                                                    onChange={e => setDimOverrides(prev => ({ ...prev, [id]: e.target.value }))}
                                                                    placeholder={`ej. 10 ${unit}`}
                                                                    className="flex-1 px-2 py-1.5 text-xs font-mono bg-transparent outline-none"
                                                                />
                                                                <span className="text-[9px] text-[var(--text-faint)] px-2 border-l border-[var(--border)]">{unit}</span>
                                                            </div>
                                                            {isEdited && <span className="text-[8px] text-[var(--info)] absolute right-0 top-0">editado</span>}
                                                        </div>
                                                    );
                                                })}
                                            </div>
                                            <p className="text-[9px] text-[var(--text-faint)] mt-1">Valores actuales del artículo. Edítalos si MeLi los rechazó. Formato: número espacio unidad (ej. &quot;10 cm&quot;, &quot;500 g&quot;)</p>
                                        </div>
                                        {/* Atributos requeridos */}
                                        {loadingAttrs ? (
                                            <div className="flex items-center gap-2 p-3 bg-[var(--warn)]/10 border border-[var(--warn)]/30 rounded-lg text-xs text-[var(--warn)]">
                                                <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                                                Cargando atributos de la nueva categoría...
                                            </div>
                                        ) : reqAttrs.length > 0 && (
                                            <div>
                                                <label className="text-[10px] font-bold uppercase text-[var(--text-faint)] tracking-wider block mb-2">Atributos requeridos ({reqAttrs.length})</label>
                                                <div className="space-y-2">
                                                    {reqAttrs.map((attr: any) => {
                                                        const ov = attrOverrides[attr.id];
                                                        // Fuente de valores: currentAttrValues si hay cambio de categoría, original trace si no
                                                        const curVal = dynamicReqAttrs
                                                            ? (currentAttrValues.get(attr.id) ?? null)
                                                            : (originalAttrs.find((a: any) => a.id === attr.id) ?? null);
                                                        const valId = ov?.value_id ?? curVal?.value_id ?? '';
                                                        const valName = ov?.value_name ?? curVal?.value_name ?? '';
                                                        const isMissing = !curVal && !ov;
                                                        return (
                                                            <div key={attr.id} className={cn('p-2.5 rounded-lg border', isMissing ? 'border-[var(--err)]/30 bg-[var(--err)]/10' : 'border-[var(--border)] bg-[var(--bg)]')}>
                                                                <div className="flex items-center justify-between mb-1.5">
                                                                    <span className="text-xs font-bold text-[var(--text-muted)]">{attr.name}</span>
                                                                    <span className={cn('text-[9px] px-1.5 py-0.5 rounded-full font-bold uppercase', ov ? 'bg-[var(--info)]/10 text-[var(--info)]' : isMissing ? 'bg-[var(--err)]/10 text-[var(--err)]' : 'bg-[var(--ok)]/10 text-[var(--ok)]')}>{ov ? 'Editado' : isMissing ? 'Faltante' : 'Auto'}</span>
                                                                </div>
                                                                {attr.values?.length > 0 ? (
                                                                    <select value={valId} onChange={e => { const opt = attr.values.find((v: any) => v.id === e.target.value); setAttrOverrides(prev => ({ ...prev, [attr.id]: { value_id: e.target.value, value_name: opt?.name } })); }} className="w-full px-2 py-1.5 text-xs border border-[var(--border)] rounded-lg bg-[var(--surface)] focus:outline-none focus:ring-1 focus:ring-[var(--accent)]">
                                                                        <option value="">— Seleccionar —</option>
                                                                        {attr.values.map((v: any) => <option key={v.id} value={v.id}>{v.name}</option>)}
                                                                    </select>
                                                                ) : (
                                                                    <input type="text" value={valName} onChange={e => setAttrOverrides(prev => ({ ...prev, [attr.id]: { value_name: e.target.value } }))} placeholder={`Ingresa ${attr.name}`} className="w-full px-2 py-1.5 text-xs border border-[var(--border)] rounded-lg bg-[var(--surface)] focus:outline-none focus:ring-1 focus:ring-[var(--accent)] font-mono" />
                                                                )}
                                                            </div>
                                                        );
                                                    })}
                                                </div>
                                            </div>
                                        )}
                                        {/* Características secundarias (opcionales) */}
                                        {(() => {
                                            const optAttrs: any[] = dynamicOptAttrs ?? (t?.paso_6_atributos?.optional_detail || []);
                                            if (optAttrs.length === 0) return null;
                                            return (
                                                <details open className="mt-2">
                                                    <summary className="text-[10px] font-bold uppercase text-[var(--text-faint)] tracking-wider cursor-pointer select-none">Características secundarias (opcionales) — {optAttrs.length}</summary>
                                                    <div className="mt-2 space-y-2 max-h-80 overflow-y-auto pr-1">
                                                        {optAttrs.map((attr: any) => {
                                                            const ov = attrOverrides[attr.id];
                                                            const curVal = originalAttrs.find((a: any) => a.id === attr.id) ?? null;
                                                            const valId = ov?.value_id ?? curVal?.value_id ?? '';
                                                            const valName = ov?.value_name ?? curVal?.value_name ?? '';
                                                            return (
                                                                <div key={attr.id} className="p-2 rounded-lg border border-[var(--border)] bg-[var(--bg)]">
                                                                    <div className="flex items-center justify-between mb-1">
                                                                        <span className="text-xs font-semibold text-[var(--text-muted)]">{attr.name}</span>
                                                                        <span className="text-[9px] font-mono text-[var(--text-faint)]">{attr.id}</span>
                                                                    </div>
                                                                    {attr.values?.length > 0 ? (
                                                                        <select value={valId} onChange={e => { const opt = attr.values.find((v: any) => v.id === e.target.value); setAttrOverrides(prev => ({ ...prev, [attr.id]: { value_id: e.target.value, value_name: opt?.name } })); }} className="w-full px-2 py-1.5 text-xs border border-[var(--border)] rounded-lg bg-[var(--surface)] focus:outline-none focus:ring-1 focus:ring-[var(--accent)]">
                                                                            <option value="">— (sin especificar) —</option>
                                                                            {attr.values.map((v: any) => <option key={v.id} value={v.id}>{v.name}</option>)}
                                                                        </select>
                                                                    ) : (
                                                                        <input type="text" value={valName} onChange={e => setAttrOverrides(prev => ({ ...prev, [attr.id]: { value_name: e.target.value } }))} placeholder={`Ingresa ${attr.name}`} className="w-full px-2 py-1.5 text-xs border border-[var(--border)] rounded-lg bg-[var(--surface)] focus:outline-none focus:ring-1 focus:ring-[var(--accent)] font-mono" />
                                                                    )}
                                                                </div>
                                                            );
                                                        })}
                                                    </div>
                                                </details>
                                            );
                                        })()}

                                        {/* Confirmación explícita de atributos fiscales resueltos */}
                                        {t?.paso_7_fiscal && (() => {
                                            const enviados: Array<{ id: string; value_name?: string; value_id?: string }> = t.paso_7_fiscal.enviados || [];
                                            const omitidos: string[] = t.paso_7_fiscal.omitidos || [];
                                            const hasSatEnviado = enviados.some(a => a.id === 'SAT_KEY');
                                            const chipLabel = (a: { id: string; value_name?: string; value_id?: string }) => {
                                                const val = a.value_name || a.value_id || '';
                                                switch (a.id) {
                                                    case 'SAT_KEY': return `SAT: ${val}`;
                                                    case 'IVA_FOR_RESALE': return `IVA: ${val}`;
                                                    case 'IEPS': return `IEPS: ${val}`;
                                                    case 'MEASURE_UNIT_KEY': return `Unidad: ${val}`;
                                                    case 'MEASURE_UNIT_DESCRIPTION': return `Desc. unidad: ${val}`;
                                                    case 'INVOICE_PRODUCT_NAME': return `Factura: ${val.length > 28 ? val.slice(0, 28) + '…' : val}`;
                                                    case 'IMPORT_DECLARATION_NUMBER': return `Pedimento: ${val}`;
                                                    default: return `${a.id}: ${val}`;
                                                }
                                            };
                                            return (
                                                <div className="p-2.5 bg-[var(--surface-2)] rounded-lg border border-[var(--border)] text-[11px] space-y-1.5">
                                                    <div className="flex items-center justify-between gap-2">
                                                        <span className="font-bold text-[var(--text-muted)] uppercase text-[10px]">Resumen fiscal resuelto</span>
                                                        <span className="text-[10px] font-mono text-[var(--text-faint)]">
                                                            {t.paso_7_fiscal.enabled ? `${enviados.length} atributo(s) a enviar` : 'Desactivado'}
                                                        </span>
                                                    </div>
                                                    {t.paso_7_fiscal.enabled && enviados.length > 0 && (
                                                        <div className="flex flex-wrap gap-1.5">
                                                            {enviados.map((a) => (
                                                                <span
                                                                    key={a.id}
                                                                    className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[var(--surface)] border border-[var(--border)] text-[var(--text)]"
                                                                >
                                                                    {chipLabel(a)}
                                                                </span>
                                                            ))}
                                                        </div>
                                                    )}
                                                    {t.paso_7_fiscal.enabled && !hasSatEnviado && (
                                                        <p className="text-[10px] text-[var(--warn)]">
                                                            ⚠ Sin SAT_KEY en este envío (si deseas enviarlo, vuelve y captura la clave de 8 dígitos).
                                                        </p>
                                                    )}
                                                    {omitidos.length > 0 && (
                                                        <p className="text-[10px] text-[var(--warn)]">
                                                            Omitidos en esta categoría: {omitidos.join(', ')}
                                                        </p>
                                                    )}
                                                </div>
                                            );
                                        })()}

                                        {/* Stepper transparente + trace técnico colapsado */}
                                        <PublishStepper trace={t || {}} />
                                        <TraceBlock trace={t || {}} />

                                        {/* Precio final + cotización de envío */}
                                        <div className="p-3 bg-[var(--surface-2)] rounded-lg border border-[var(--border)] space-y-2">
                                            <label className="text-[10px] font-bold uppercase text-[var(--text-faint)] tracking-wider block">Precio de venta (MXN)</label>
                                            {(() => {
                                                const p = t?.paso_5_1_precio_prepublicacion;
                                                if (!p) return null;
                                                const fmt = (n: any) => n != null && !isNaN(Number(n)) ? `$${Number(n).toLocaleString('es-MX', { minimumFractionDigits: 2 })}` : '—';
                                                return (
                                                    <div className="p-2 rounded bg-[var(--bg)] border border-[var(--border)] space-y-1 text-[11px]">
                                                        <div className="flex justify-between"><span className="text-[var(--text-faint)]">Costo base ({p.cost_basis || '—'})</span><span className="font-mono">{fmt(p.base_price)}</span></div>
                                                        <div className="flex justify-between"><span className="text-[var(--text-faint)]">Margen</span><span className="font-mono">{p.margen_pct != null ? `${p.margen_pct}%` : '—'}</span></div>
                                                        <div className="flex justify-between"><span className="text-[var(--text-faint)]">Comisión MeLi</span><span className="font-mono">{p.comision_pct != null ? `${p.comision_pct}%` : '—'}</span></div>
                                                        <div className="flex justify-between"><span className="text-[var(--text-faint)]">Retenciones</span><span className="font-mono">{p.retenciones_pct != null ? `${p.retenciones_pct}%` : '—'}</span></div>
                                                        <div className="flex justify-between"><span className="text-[var(--text-faint)]">Envío</span><span className="font-mono">{fmt(cotizacionEnvio?.list_cost ?? p.envio_fijo)}</span></div>
                                                        <div className="flex justify-between border-t border-[var(--border)] pt-1"><span className="font-semibold text-[var(--text)]">Precio final</span><span className="font-mono font-bold text-[var(--ok)]">{fmt(priceOverride !== '' ? priceOverride : p.sale_price)}</span></div>
                                                        <div className="text-[10px] text-[var(--text-faint)]">Regla: {p.rule_name || '—'}{p.proveedor ? ` · ${p.proveedor}` : ''}</div>
                                                    </div>
                                                );
                                            })()}
                                            <input
                                                type="number"
                                                step="0.01"
                                                min="0"
                                                value={priceOverride !== '' ? priceOverride : (t?.paso_9_titulo?.price_final ?? t?.paso_3_precio?.sale_price ?? '')}
                                                onChange={e => setPriceOverride(e.target.value)}
                                                placeholder="Sin precio — escribe uno manual"
                                                className="w-full px-3 py-2 text-sm border border-[var(--border)] rounded-lg focus:outline-none focus:ring-2 focus:ring-[var(--accent)] font-mono"
                                            />
                                            {(t?.paso_9_titulo?.price_final ?? t?.paso_3_precio?.sale_price ?? 0) <= 0 && !priceOverride && (
                                                <p className="text-[10px] text-[var(--warn)]">Sin precio configurado: escribe el precio manual para poder publicar.</p>
                                            )}

                                            <button
                                                type="button"
                                                onClick={handleCotizarEnvio}
                                                disabled={cotizando || loading}
                                                className="w-full flex items-center justify-center gap-2 py-2.5 text-sm font-bold text-[var(--accent)] bg-[var(--accent)]/10 border border-[var(--accent)]/30 rounded-lg hover:bg-[var(--accent)]/20 transition-colors disabled:opacity-50"
                                            >
                                                {cotizando ? <Loader2 className="w-4 h-4 animate-spin" /> : <Package className="w-4 h-4" />}
                                                {cotizando ? 'Cotizando…' : 'Calcular costo de envío'}
                                            </button>

                                            {cotizacionEnvio && (
                                                <div className="flex items-center justify-between p-2 bg-[var(--ok)]/10 border border-[var(--ok)]/30 rounded-lg">
                                                    <span className="text-xs font-semibold text-[var(--ok)]">Envío MeLi:</span>
                                                    <span className="text-sm font-bold text-[var(--ok)] tabular-nums">
                                                        {new Intl.NumberFormat('es-MX', { style: 'currency', currency: 'MXN' }).format(cotizacionEnvio.list_cost)}
                                                    </span>
                                                </div>
                                            )}
                                            {cotizacionError && (
                                                <p className="text-[10px] text-[var(--warn)]">{cotizacionError}</p>
                                            )}
                                        </div>

                                        {/* Garantía de enlace al catálogo */}
                                        <div className="flex items-center gap-2 p-2.5 rounded-lg border border-[var(--border)] bg-[var(--surface-2)] text-xs text-[var(--text-muted)]">
                                            <CheckCircle2 className="w-4 h-4 text-[var(--ok)] shrink-0" />
                                            {articulo_id ? (
                                                <span>Esta publicación se creará <strong>enlazada a tu producto en el catálogo</strong>: cada venta descontará <strong>{packQtyNum} {packQtyNum === 1 ? 'pieza' : 'piezas'}</strong> del inventario.</span>
                                            ) : registerInCatalog ? (
                                                <span>Opción B: se publicará en MeLi y se dará de alta en <strong>Catálogo Maestro</strong> (enlazada con <strong>{packQtyNum} {packQtyNum === 1 ? 'pieza' : 'piezas'}</strong>, stock inicial sin sincronización automática).</span>
                                            ) : (
                                                <span>Opción A (<strong>Solo Mercado Libre</strong>): se publicará y guardará en Vitrinas MeLi sin crear registro en Catálogo Maestro ni modificar Google Sheets.</span>
                                            )}
                                        </div>

                                        {(selectedAccounts.length === 0 || unconfirmedExactAccounts.length > 0 || gtinBlockingError) && (
                                            <div className="p-2.5 rounded-lg border border-[var(--err)]/30 bg-[var(--err)]/10 text-xs text-[var(--err)] font-medium">
                                                {selectedAccounts.length === 0
                                                    ? 'Selecciona al menos 1 cuenta de destino para publicar.'
                                                    : gtinBlockingError
                                                        ? gtinBlockingError
                                                        : `Marca la confirmación de duplicado o quita la(s) cuenta(s) en rojo: ${unconfirmedExactAccounts.map(id => accounts.find(a => a.id === id)?.account_name || id).join(', ')}`}
                                            </div>
                                        )}

                                        {/* CTAs */}
                                        <div className="flex gap-3">
                                            <button id="publish-back-btn" onClick={resetPanel} className="flex-1 py-2.5 border border-[var(--border)] text-[var(--text-muted)] hover:bg-[var(--bg)] font-bold rounded-xl text-sm transition-colors">Volver</button>
                                            <button id="publish-confirm-btn" onClick={handlePublish} disabled={loading || selectedAccounts.length === 0 || unconfirmedExactAccounts.length > 0 || Boolean(gtinBlockingError)} className="flex-1 flex items-center justify-center gap-2 py-2.5 bg-[var(--accent)] hover:brightness-110 text-[var(--accent-ink)] font-bold rounded-xl text-sm transition-colors shadow-sm disabled:opacity-50 disabled:cursor-not-allowed">
                                                {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
                                                {loading ? 'Publicando...' : 'Publicar con estos datos'}
                                            </button>
                                        </div>
                                    </div>
                                );
                            })()}

                            {/* Si fue error, volver */}
                            {(previewResult.status === 404 || previewResult.status === 409 || previewResult.status === 422) && (
                                <button
                                    onClick={resetPanel}
                                    className="w-full py-2.5 border border-[var(--border)] text-[var(--text-muted)] hover:bg-[var(--bg)] font-bold rounded-xl text-sm transition-colors"
                                >
                                    <RefreshCw className="w-4 h-4 inline mr-1" />
                                    Volver a configurar
                                </button>
                            )}

                            {/* Si el trace existe pero el status no es 200/409/422/404 */}
                            {previewResult.status >= 500 && (
                                <div className="p-3 bg-[var(--err)]/10 border border-[var(--err)]/30 rounded-lg space-y-2">
                                    <p className="text-xs text-[var(--err)] font-bold">Error del servidor: {previewResult.data.error}</p>

                                    {previewResult.data.trace && <TraceBlock trace={previewResult.data.trace} />}
                                    <button onClick={resetPanel} className="mt-2 text-xs text-[var(--err)] underline">Volver</button>
                                </div>
                            )}
                        </>
                    )}

                    {/* -- ETAPA 3: RESULTADO FINAL --------------------------- */}
                    {stage === 'result' && publishResult && (
                        <div className="space-y-3">
                            {/* Resultado multi-cuenta */}
                            {publishResult.status === 'multi' && (
                                <div className="space-y-2">
                                    <div className="p-3 bg-[var(--surface-2)] rounded-lg border border-[var(--border)]">
                                        <p className="text-sm font-bold text-[var(--text)]">Publicación en {publishResult.data.results.length} cuenta(s)</p>
                                    </div>
                                    {publishResult.data.results.map((r: any, i: number) => (
                                        <div key={i} className={cn("p-3 rounded-lg border", r.ok ? "bg-[var(--ok)]/10 border-[var(--ok)]/30" : "bg-[var(--err)]/10 border-[var(--err)]/30")}>
                                            <div className="flex items-center justify-between gap-2">
                                                <p className="text-sm font-semibold text-[var(--text)]">{r.account_name}</p>
                                                {r.ok ? <CheckCircle2 className="w-4 h-4 text-[var(--ok)]" /> : <XCircle className="w-4 h-4 text-[var(--err)]" />}
                                            </div>
                                            {r.ok ? (
                                                <div className="mt-1 space-y-1">
                                                    <p className="text-xs font-mono text-[var(--ok)]">{r.item_id}</p>
                                                    {r.permalink && (
                                                        <a href={r.permalink} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-xs font-bold text-[var(--accent)] hover:underline">
                                                            <ExternalLink className="w-3 h-3" /> Ver en MeLi
                                                        </a>
                                                    )}
                                                    {r.articulo_id_creado && (
                                                        <div>
                                                            <a href={`/catalog/${r.articulo_id_creado}`} className="inline-flex items-center gap-1 text-xs font-bold text-[var(--info)] hover:underline">
                                                                Ver artículo creado en Catálogo Maestro ({r.articulo_id_creado})
                                                            </a>
                                                        </div>
                                                    )}
                                                </div>
                                            ) : (
                                                <div className="mt-1 space-y-1">
                                                    <p className="text-xs text-[var(--err)]">{r.error}</p>
                                                    {r.meli_message && <p className="text-xs text-[var(--err)]">{r.meli_message}</p>}
                                                    {r.errores?.length > 0 && (
                                                        <div className="space-y-0.5 mt-1">
                                                            {r.errores.map((e: any, ei: number) => {
                                                                const txt = typeof e === 'string' ? e : `${e?.code ? `[${e.code}] ` : ''}${e?.message || JSON.stringify(e)}`;
                                                                return (
                                                                    <p key={ei} className="text-xs text-[var(--err)] font-mono bg-[var(--surface)] px-2 py-1 rounded">• {txt}</p>
                                                                );
                                                            })}
                                                        </div>
                                                    )}
                                                    {r.meli_error?.cause?.length > 0 && (
                                                        <div className="space-y-0.5">
                                                            {r.meli_error.cause.map((c: any, ci: number) => (
                                                                <p key={ci} className="text-[10px] text-[var(--err)] font-mono bg-[var(--surface)] px-2 py-1 rounded">[{c.code}] {c.message}</p>
                                                            ))}
                                                        </div>
                                                    )}
                                                    {r.meli_error && !(r.meli_error?.cause?.length > 0) && !(r.errores?.length > 0) && (
                                                        <details className="text-[10px] font-mono text-[var(--err)]">
                                                            <summary className="cursor-pointer font-bold">Ver respuesta cruda de MeLi</summary>
                                                            <pre className="whitespace-pre-wrap break-all bg-[var(--surface)] p-2 rounded mt-1">{JSON.stringify(r.meli_error, null, 2)}</pre>
                                                        </details>
                                                    )}
                                                    {r.trace && <TraceBlock trace={r.trace} />}
                                                </div>
                                            )}
                                        </div>
                                    ))}
                                </div>
                            )}

                            {/* Éxito */}
                            {publishResult.status === 200 && publishResult.data.ok && (
                                <div className="p-5 bg-[var(--ok)]/10 border border-[var(--ok)]/30 rounded-xl text-center">
                                    <CheckCircle2 className="w-10 h-10 text-[var(--ok)] mx-auto mb-2" />
                                    <h3 className="font-bold text-[var(--ok)] text-base mb-1">¡Publicación exitosa!</h3>
                                    <p className="text-sm font-mono font-bold text-[var(--ok)] mb-3">
                                        {publishResult.data.item_id}
                                    </p>
                                    <p className="text-xs text-[var(--ok)] mb-3">
                                        Título generado: <span className="font-bold">{publishResult.data.title}</span>
                                    </p>
                                    {publishResult.data.permalink && (
                                        <a
                                            href={publishResult.data.permalink}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            className="inline-flex items-center gap-1.5 px-4 py-2 bg-[var(--accent)] hover:brightness-110 text-[var(--accent-ink)] font-bold rounded-lg text-sm transition-colors"
                                        >
                                            <ExternalLink className="w-4 h-4" />
                                            Ver en MeLi
                                        </a>
                                    )}
                                </div>
                            )}

                            {/* 409 en publicación real (raro si pasó el preview, pero posible) */}
                            {publishResult.status === 409 && (
                                <div className="p-4 bg-[var(--warn)]/10 border border-[var(--warn)]/30 rounded-xl">
                                    <div className="flex items-center gap-2 mb-1">
                                        <AlertCircle className="w-4 h-4 text-[var(--warn)]" />
                                        <h3 className="font-bold text-[var(--warn)] text-sm">Publicación duplicada — ya existe una activa</h3>
                                    </div>
                                    <p className="text-xs text-[var(--warn)]">{publishResult.data.error}</p>
                                    {publishResult.data.publicacion_existente && (
                                        <a
                                            href={`https://www.mercadolibre.com.mx/p/${publishResult.data.publicacion_existente}`}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            className="inline-flex items-center gap-1 text-xs font-bold text-[var(--warn)] hover:underline mt-2"
                                        >
                                            <ExternalLink className="w-3 h-3" />
                                            Ver {publishResult.data.publicacion_existente}
                                        </a>
                                    )}
                                </div>
                            )}

                            {/* Error genérico (solo para resultado único, no multi) */}
                            {publishResult.status !== 'multi' && !publishResult.data.ok && publishResult.status !== 409 && (
                                <div className="p-4 bg-[var(--err)]/10 border border-[var(--err)]/30 rounded-xl">
                                    <div className="flex items-center gap-2 mb-1">
                                        <XCircle className="w-4 h-4 text-[var(--err)]" />
                                        <h3 className="font-bold text-[var(--err)] text-sm">Error al publicar</h3>
                                    </div>
                                    <p className="text-xs text-[var(--err)]">{publishResult.data.error}</p>
                                    {publishResult.data.errores?.map((e: any, i: number) => {
                                        const txt = typeof e === 'string' ? e : `${e?.code ? `[${e.code}] ` : ''}${e?.message || JSON.stringify(e)}`;
                                        return (
                                            <p key={i} className="text-xs text-[var(--err)] font-mono bg-[var(--err)]/10 px-2 py-1 rounded mt-1">• {txt}</p>
                                        );
                                    })}
                                    {publishResult.data.meli_error && (
                                        <div className="mt-3 p-3 bg-[var(--err)]/10 rounded-lg border border-[var(--err)]/30">
                                            <p className="text-[10px] font-bold uppercase text-[var(--err)] mb-1.5">Detalle de rechazo MeLi</p>
                                            {publishResult.data.meli_error.message && (
                                                <p className="text-xs font-bold text-[var(--err)] mb-1">{publishResult.data.meli_error.message}</p>
                                            )}
                                            {publishResult.data.meli_error.cause?.map((c: any, i: number) => (
                                                <p key={i} className="text-xs text-[var(--err)] font-mono bg-[var(--surface)] px-2 py-1 rounded mt-1">[{c.code}] {c.message}</p>
                                            ))}
                                        </div>
                                    )}
                                </div>
                            )}

                            {/* Trace colapsado */}
                            {publishResult.data.trace && <TraceBlock trace={publishResult.data.trace} />}

                            {/* Botones de acción post-resultado */}
                            {(publishResult.status === 'multi'
                                ? publishResult.data.results.some((r: any) => !r.ok)
                                : (!publishResult.data.ok && publishResult.status !== 409)) ? (
                                <div className="flex gap-3">
                                    <button
                                        onClick={() => setStage('preview')}
                                        className="flex-1 py-2.5 bg-[var(--accent)] hover:brightness-110 text-[var(--accent-ink)] font-bold rounded-xl text-sm transition-colors shadow-sm"
                                    >
                                        <RefreshCw className="w-4 h-4 inline mr-1" />
                                        Volver a editar (sin perder datos)
                                    </button>
                                    <button
                                        onClick={resetPanel}
                                        className="flex-1 py-2.5 border border-[var(--border)] text-[var(--text-muted)] hover:bg-[var(--bg)] font-bold rounded-xl text-sm transition-colors"
                                    >
                                        Nueva publicación
                                    </button>
                                </div>
                            ) : (
                                <button
                                    onClick={resetPanel}
                                    className="w-full py-2.5 border border-[var(--border)] text-[var(--text-muted)] hover:bg-[var(--bg)] font-bold rounded-xl text-sm transition-colors"
                                >
                                    <RefreshCw className="w-4 h-4 inline mr-1" />
                                    Nueva publicación
                                </button>
                            )}
                        </div>
                    )}
                </div>
            )}
        </div>
    );
}
