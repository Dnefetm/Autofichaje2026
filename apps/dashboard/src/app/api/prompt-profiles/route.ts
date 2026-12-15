import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';
import { compileProfilePrompt } from '@gestor/sync/prompt-profiles';

export const dynamic = 'force-dynamic';

/**
 * GET /api/prompt-profiles?scope=title|description
 * POST /api/prompt-profiles
 *   -> { scope, name, system_prompt?, instructions?, tone?, length_pref?,
 *        include_measures?, include_brand?, include_model?, include_material?,
 *        language?, temperature?, max_chars?, is_default?, is_active?,
 *        marketplace_id?, categoria?, clear_overrides? }
 * DELETE /api/prompt-profiles?override_id=<uuid>
 */
export async function GET(req: NextRequest) {
    const scope = req.nextUrl.searchParams.get('scope');
    try {
        let q = supabaseAdmin.from('prompt_profiles').select('*');
        if (scope) q = q.eq('scope', scope);
        const { data, error } = await q.order('scope', { ascending: true }).order('is_default', { ascending: false }).order('name', { ascending: true });
        if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 });

        let ovQ = supabaseAdmin
            .from('prompt_profile_overrides')
            .select('id, scope, profile_id, marketplace_id, categoria, updated_at')
            .order('updated_at', { ascending: false });
        if (scope) ovQ = ovQ.eq('scope', scope);
        const { data: overrides } = await ovQ;

        return NextResponse.json({ ok: true, profiles: data || [], overrides: overrides || [] });
    } catch (e: any) {
        return NextResponse.json({ ok: false, error: e.message }, { status: 500 });
    }
}

export async function DELETE(req: NextRequest) {
    const overrideId = (req.nextUrl.searchParams.get('override_id') || '').trim();
    if (!overrideId) {
        return NextResponse.json({ ok: false, error: 'Se requiere override_id' }, { status: 400 });
    }
    const { error } = await supabaseAdmin
        .from('prompt_profile_overrides')
        .delete()
        .eq('id', overrideId);
    if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
    return NextResponse.json({ ok: true });
}

export async function POST(req: NextRequest) {
    const body = await req.json().catch(() => null);
    if (!body?.scope || !body?.name || (!body?.system_prompt && !body?.instructions)) {
        return NextResponse.json({ ok: false, error: 'Se requieren scope, name y (system_prompt o instructions)' }, { status: 400 });
    }
    if (!['title', 'description'].includes(body.scope)) {
        return NextResponse.json({ ok: false, error: 'scope debe ser title o description' }, { status: 400 });
    }

    // Compilar la capa simple a system_prompt cuando no hay override experto.
    let system_prompt: string = (body.system_prompt || '').trim();
    if (!system_prompt && (body.instructions || '').trim()) {
        system_prompt = compileProfilePrompt(
            {
                instructions: body.instructions,
                tone: body.tone,
                length_pref: body.length_pref,
                include_measures: body.include_measures !== false,
                include_brand: body.include_brand !== false,
                include_model: body.include_model === true,
                include_material: body.include_material !== false,
                language: body.language || 'es-MX',
            },
            body.scope,
        );
    }

    try {
        const { data, error } = await supabaseAdmin
            .from('prompt_profiles')
            .upsert({
                name: body.name.trim(),
                scope: body.scope,
                system_prompt,
                instructions: body.instructions ?? null,
                tone: body.tone ?? null,
                length_pref: body.length_pref ?? null,
                include_measures: body.include_measures !== false,
                include_brand: body.include_brand !== false,
                include_model: body.include_model === true,
                include_material: body.include_material !== false,
                language: body.language || 'es-MX',
                temperature: Number(body.temperature ?? 0.3),
                max_chars: Number(body.max_chars ?? (body.scope === 'title' ? 60 : 2000)),
                is_default: body.is_default === true,
                is_active: body.is_active !== false,
                updated_at: new Date().toISOString(),
            }, { onConflict: 'scope,name' })
            .select()
            .single();
        if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 });

        // Si se marca como default, quitar el default a los demás del mismo scope.
        if (data && body.is_default === true) {
            await supabaseAdmin
                .from('prompt_profiles')
                .update({ is_default: false, updated_at: new Date().toISOString() })
                .eq('scope', data.scope)
                .neq('name', data.name);
        }

        // Override de herencia (cuenta/categoría): lookup + update/insert (evita 42P10 sobre índice de expresión COALESCE).
        if (data && body.clear_overrides === true) {
            await supabaseAdmin
                .from('prompt_profile_overrides')
                .delete()
                .eq('profile_id', data.id);
        }

        const catNorm = body.categoria ? String(body.categoria).trim().toUpperCase() : null;
        const mktNorm = body.marketplace_id ? String(body.marketplace_id).trim() : null;
        if (data && (mktNorm || catNorm)) {
            let findQ = supabaseAdmin
                .from('prompt_profile_overrides')
                .select('id')
                .eq('scope', data.scope)
                .limit(1);
            findQ = mktNorm ? findQ.eq('marketplace_id', mktNorm) : findQ.is('marketplace_id', null);
            findQ = catNorm ? findQ.eq('categoria', catNorm) : findQ.is('categoria', null);

            const { data: existingOv, error: findErr } = await findQ.maybeSingle();
            if (findErr) return NextResponse.json({ ok: false, error: findErr.message }, { status: 500 });

            if (existingOv?.id) {
                const { error: updErr } = await supabaseAdmin
                    .from('prompt_profile_overrides')
                    .update({
                        profile_id: data.id,
                        updated_at: new Date().toISOString(),
                    })
                    .eq('id', existingOv.id);
                if (updErr) return NextResponse.json({ ok: false, error: updErr.message }, { status: 500 });
            } else {
                const { error: insErr } = await supabaseAdmin
                    .from('prompt_profile_overrides')
                    .insert({
                        scope: data.scope,
                        profile_id: data.id,
                        marketplace_id: mktNorm,
                        categoria: catNorm,
                        updated_at: new Date().toISOString(),
                    });
                if (insErr) return NextResponse.json({ ok: false, error: insErr.message }, { status: 500 });
            }
        }

        return NextResponse.json({ ok: true, profile: data });
    } catch (e: any) {
        return NextResponse.json({ ok: false, error: e.message }, { status: 500 });
    }
}
