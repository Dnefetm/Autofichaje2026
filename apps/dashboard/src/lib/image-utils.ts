// image-utils.ts — helpers de imagen en el navegador (medir + reescalar a mínimo MeLi).

export interface ImageSize {
    w: number;
    h: number;
}

/**
 * Convierte URLs de miniaturas del CDN de MercadoLibre (-I.jpg, -V.jpg, etc.)
 * a su versión en alta definición / Zoom completo (-F.jpg o -O.jpg).
 */
export function toHighResMeliUrl(url: string): string {
    if (!url || typeof url !== 'string') return url;
    if (url.includes('mlstatic.com')) {
        // Reemplaza miniaturas (-I, -V, -M) o versión base (-O) por la versión Full HD (-F) de MeLi
        return url.replace(/-[IVMCO]\.(jpg|jpeg|png|webp)$/i, '-F.$1');
    }
    return url;
}

/**
 * Devuelve la versión original sin recomprimir (-O) de una imagen en el CDN de MercadoLibre.
 */
export function toOriginalMeliUrl(url: string): string {
    if (!url || typeof url !== 'string') return url;
    if (url.includes('mlstatic.com')) {
        return url.replace(/-[IVMCFO]\.(jpg|jpeg|png|webp)$/i, '-O.$1');
    }
    return url;
}

/** Mide las dimensiones reales de una imagen por URL (eleva a alta resolución si es de MeLi). */
export async function measureImage(url: string): Promise<ImageSize | null> {
    const targetUrl = toHighResMeliUrl(url);
    try {
        const resp = await fetch(targetUrl, { mode: 'cors' });
        if (!resp.ok) return null;
        const blob = await resp.blob();
        const objUrl = URL.createObjectURL(blob);
        const img = await new Promise<HTMLImageElement>((resolve, reject) => {
            const i = new Image();
            i.onload = () => resolve(i);
            i.onerror = () => reject(new Error('no carga'));
            i.src = objUrl;
        });
        const size = { w: img.naturalWidth, h: img.naturalHeight };
        URL.revokeObjectURL(objUrl);
        return size;
    } catch {
        return null;
    }
}

/** MeLi exige: al menos un lado >= 500px y el otro >= 50px (para formatos verticales/horizontales). */
export function meetsMeliSize(size: ImageSize): boolean {
    return Math.max(size.w, size.h) >= 500 && Math.min(size.w, size.h) >= 50;
}

/**
 * Reescala en el SERVIDOR (sharp, Lanczos3) hasta cumplir el mínimo de MeLi.
 * Devuelve la URL de la imagen ampliada, o null si no se pudo.
 * NOTA: ampliar una imagen pequeña SIEMPRE pierde nitidez.
 */
export async function upscaleImage(url: string): Promise<string | null> {
    try {
        const resp = await fetch(url, { mode: 'cors' });
        if (!resp.ok) return null;
        const blob = await resp.blob();
        const form = new FormData();
        form.append('file', blob, 'imagen.jpg');
        const res = await fetch('/api/upscale-imagen', { method: 'POST', body: form });
        const data = await res.json();
        if (!res.ok || !data.ok) return null;
        return data.url;
    } catch {
        return null;
    }
}

const LIVE_PUBLIC_STORAGE_BUCKETS = new Set([
    'ficha-imagenes',
    'documentos-fuente',
    'documents',
    'fichas-pdf',
    'fotos-egresos',
]);

/**
 * Normaliza una ruta o URL de imagen hacia una URL HTTP(S) publicable en MeLi.
 * Convierte rutas relativas de buckets públicos vivos de Supabase Storage y descarta
 * rutas legacy huérfanas (ej. Artículos_Images/...) o textos de error.
 */
export function resolvePublishableImageUrl(
    rawPath: string | null | undefined,
    supabaseUrl: string | undefined = process.env.NEXT_PUBLIC_SUPABASE_URL,
): string | null {
    const trimmed = String(rawPath ?? '').trim();
    if (!trimmed) return null;

    if (/^https?:\/\//i.test(trimmed)) {
        try {
            const parsed = new URL(trimmed);
            return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? trimmed : null;
        } catch {
            return null;
        }
    }

    const slashIndex = trimmed.indexOf('/');
    if (slashIndex <= 0) return null;

    const bucket = trimmed.substring(0, slashIndex).trim();
    const filePath = trimmed.substring(slashIndex + 1).replace(/^\/+/, '').trim();
    if (!filePath || !LIVE_PUBLIC_STORAGE_BUCKETS.has(bucket)) return null;

    const baseUrl = String(supabaseUrl ?? '').trim().replace(/\/+$/, '');
    if (!baseUrl) return null;

    const encodedPath = filePath.split('/').filter(Boolean).map(encodeURIComponent).join('/');
    if (!encodedPath) return null;

    return `${baseUrl}/storage/v1/object/public/${bucket}/${encodedPath}`;
}

/**
 * Normaliza, deduplica preservando orden y acota al máximo permitido por MeLi (12).
 */
export function resolvePublishableImageUrls(
    candidates: Array<string | null | undefined>,
    supabaseUrl: string | undefined = process.env.NEXT_PUBLIC_SUPABASE_URL,
    maxCount = 12,
): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const candidate of candidates) {
        const resolved = resolvePublishableImageUrl(candidate, supabaseUrl);
        if (!resolved || seen.has(resolved)) continue;
        seen.add(resolved);
        out.push(resolved);
        if (out.length >= maxCount) break;
    }
    return out;
}
