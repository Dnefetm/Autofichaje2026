/**
 * prompt-profiles.ts — Perfiles de prompts ("voz de marca") para la IA de publicación.
 *
 * Un perfil tiene una capa SIMPLE (instrucción en lenguaje natural + toggles) y,
 * opcionalmente, un `system_prompt` crudo como "modo experto". El prompt final se
 * compila en runtime cuando no hay override experto. El bloque anti-alucinación se
 * antepone SIEMPRE en código (ai-guard.ts) y no es editable desde aquí.
 *
 * Herencia en cascada (escalabilidad): override por cuenta/categoría > default global.
 */

import { supabase } from '@gestor/shared/lib/supabase';

export interface PromptProfile {
    name: string;
    system_prompt: string;
    temperature: number;
    max_chars: number;
    instructions?: string | null;
    tone?: string | null;
    length_pref?: string | null;
    include_measures?: boolean;
    include_brand?: boolean;
    include_model?: boolean;
    include_material?: boolean;
    language?: string;
    source?: string; // 'override' | 'db' | 'fallback_sin_perfil' | 'fallback_error'
}

export interface PromptContext {
    marketplace_id?: string | null;
    categoria?: string | null;
    category_path_ids?: string[] | null;
}

export const DEFAULT_TITLE_PROFILE: PromptProfile = {
    name: 'Título por defecto',
    system_prompt: `Eres un redactor experto en títulos para MercadoLibre México (ferretería/herramientas).
Genera un "title" que ocupe los 60 caracteres completos (máximo permitido), con esta estructura:
nombre del producto + característica relevante 1 + característica relevante 2 + característica relevante 3 + ... + marca.
TÚ decides cuáles características incluir (tipo, medida, material, acabado, uso, etc.) y en qué orden, basándote en los datos de entrada y en lo que mejor describe/vende el producto. Aprovecha los 60 caracteres al máximo.
IMPORTANTE: escribe el símbolo de pulgadas con '' (dos apóstrofos) en lugar de " (ej: 28-36'' en vez de 28-36").
NO uses el modelo.
Responde SOLO JSON: { "title": "..." }`,
    temperature: 0.3,
    max_chars: 60,
};

export const DEFAULT_DESCRIPTION_PROFILE: PromptProfile = {
    name: 'Descripción por defecto',
    system_prompt: `Eres un redactor experto en descripciones de venta para MercadoLibre México (ferretería/herramientas).
Genera una "description" en texto plano con 4-8 bullets "•" de beneficios/características REALES y, al final, una línea de ficha técnica (medidas, peso, material, país de origen SOLO si existen en los datos de entrada).
IMPORTANTE: escribe el símbolo de pulgadas con '' (dos apóstrofos) en lugar de " (ej: 28-36'' en vez de 28-36").
NO inventes datos que no estén en la entrada.
Responde SOLO JSON: { "description": "..." }`,
    temperature: 0.3,
    max_chars: 2000,
};

/** Compila la capa simple (instrucciones + toggles) en un system_prompt. */
export function compileProfilePrompt(
    p: {
        instructions?: string | null;
        tone?: string | null;
        length_pref?: string | null;
        include_measures?: boolean;
        include_brand?: boolean;
        include_model?: boolean;
        include_material?: boolean;
        language?: string;
    },
    scope: 'title' | 'description',
): string {
    const instruction = (p.instructions || '').trim();
    const lines: string[] = [];
    if (instruction) lines.push(`Instrucciones de estilo:\n${instruction}`);
    if (p.tone) lines.push(`- Tono: ${p.tone}.`);
    if (p.length_pref) lines.push(`- Extensión: ${p.length_pref}.`);

    const incl: string[] = [];
    if (p.include_measures) incl.push('medidas');
    if (p.include_brand) incl.push('marca');
    if (p.include_model) incl.push('modelo');
    if (p.include_material) incl.push('material');
    if (incl.length) lines.push(`- Incluye: ${incl.join(', ')}.`);
    if (p.language) lines.push(`- Idioma: ${p.language}.`);

    if (scope === 'title') {
        return `Eres un redactor experto en títulos para MercadoLibre México.
${lines.join('\n')}
Responde SOLO JSON: { "title": "..." }`;
    }
    return `Eres un redactor experto en descripciones de venta para MercadoLibre México.
${lines.join('\n')}
Usa bullets "•" y NO inventes datos que no estén en la entrada.
Responde SOLO JSON: { "description": "..." }`;
}

function toProfile(row: any, fallback: PromptProfile): PromptProfile {
    return {
        name: row?.name || fallback.name,
        system_prompt: row?.system_prompt || compileProfilePrompt(row, fallback === DEFAULT_TITLE_PROFILE ? 'title' : 'description'),
        temperature: Number(row?.temperature ?? fallback.temperature),
        max_chars: Number(row?.max_chars ?? fallback.max_chars),
        instructions: row?.instructions ?? null,
        tone: row?.tone ?? null,
        length_pref: row?.length_pref ?? null,
        include_measures: row?.include_measures,
        include_brand: row?.include_brand,
        include_model: row?.include_model,
        include_material: row?.include_material,
        language: row?.language ?? null,
        source: 'db',
    };
}

/** Puntaje de especificidad de un override frente al contexto (hoja+cuenta 6 > hoja 5 > ancestro+cuenta 4 > ancestro 3 > cuenta 2 > ninguno 0). */
export function overrideScore(o: any, ctx: PromptContext): number {
    const m = ctx.marketplace_id ? String(ctx.marketplace_id).trim() : null;
    const c = ctx.categoria ? String(ctx.categoria).trim().toUpperCase() : null;
    const om = o.marketplace_id ? String(o.marketplace_id).trim() : null;
    const oc = o.categoria ? String(o.categoria).trim().toUpperCase() : null;
    const ancestorIds = new Set(
        (ctx.category_path_ids || [])
            .map((id) => String(id || '').trim().toUpperCase())
            .filter((id) => Boolean(id) && id !== c),
    );

    if (m && om === m && c && oc === c) return 6;
    if (!om && c && oc === c) return 5;
    if (m && om === m && oc && ancestorIds.has(oc)) return 4;
    if (!om && oc && ancestorIds.has(oc)) return 3;
    if (m && om === m && !oc) return 2;
    return 0;
}

/** Carga el perfil default (is_default) para un ámbito. */
async function loadDefaultProfile(scope: 'title' | 'description', fallback: PromptProfile): Promise<PromptProfile> {
    const { data, error } = await supabase
        .from('prompt_profiles')
        .select('name, system_prompt, temperature, max_chars, instructions, tone, length_pref, include_measures, include_brand, include_model, include_material, language')
        .eq('scope', scope)
        .eq('is_active', true)
        .order('is_default', { ascending: false })
        .order('updated_at', { ascending: false, nullsFirst: false })
        .limit(1)
        .maybeSingle();
    if (error || !data) {
        console.warn(`[prompt-profiles] Sin perfil activo para scope=${scope}; usando fallback hardcodeado.`, error?.message || '');
        return { ...fallback, source: error ? 'fallback_error' : 'fallback_sin_perfil' };
    }
    console.log(`[prompt-profiles] Cargando perfil "${data.name}" para scope=${scope}`);
    return toProfile(data, fallback);
}

/**
 * Resuelve el perfil activo para un ámbito, aplicando herencia en cascada:
 * override (cuenta+categoría) > override (categoría) > override (cuenta) > default global.
 */
export async function resolvePromptProfile(scope: 'title' | 'description', context?: PromptContext): Promise<PromptProfile> {
    const fallback = scope === 'title' ? DEFAULT_TITLE_PROFILE : DEFAULT_DESCRIPTION_PROFILE;
    try {
        const hasPath = Array.isArray(context?.category_path_ids) && context!.category_path_ids!.length > 0;
        if (context && (context.marketplace_id || context.categoria || hasPath)) {
            const { data: ovs } = await supabase
                .from('prompt_profile_overrides')
                .select('marketplace_id, categoria, prompt_profiles(name, system_prompt, temperature, max_chars, instructions, tone, length_pref, include_measures, include_brand, include_model, include_material, language, is_active)')
                .eq('scope', scope)
                .limit(200);

            let best: any = null;
            let bestScore = 0;
            for (const o of (ovs || [])) {
                const profRaw: any = o.prompt_profiles;
                const prof = Array.isArray(profRaw) ? profRaw[0] : profRaw;
                if (!prof || prof.is_active === false) continue;
                const s = overrideScore(o, context);
                if (s > bestScore) { bestScore = s; best = o; }
            }
            if (best) {
                const profRaw: any = best.prompt_profiles;
                const prof = Array.isArray(profRaw) ? profRaw[0] : profRaw;
                if (prof) return { ...toProfile(prof, fallback), source: 'override' };
            }
        }
        return await loadDefaultProfile(scope, fallback);
    } catch {
        return { ...fallback, source: 'fallback_error' };
    }
}

/** Carga el perfil para un ámbito, aplicando overrides por cuenta/categoría si hay contexto. */
export async function loadPromptProfile(scope: 'title' | 'description', context?: PromptContext): Promise<PromptProfile> {
    return resolvePromptProfile(scope, context);
}

/** Lista todos los perfiles de un ámbito (para el editor). */
export async function listPromptProfiles(scope: 'title' | 'description'): Promise<any[]> {
    try {
        const { data, error } = await supabase
            .from('prompt_profiles')
            .select('*')
            .eq('scope', scope)
            .order('is_default', { ascending: false })
            .order('name', { ascending: true });
        if (error) return [];
        return data || [];
    } catch {
        return [];
    }
}
