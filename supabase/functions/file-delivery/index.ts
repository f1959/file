import { createClient } from 'npm:@supabase/supabase-js@2.99.2';

const service = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  { auth: { persistSession: false, autoRefreshToken: false } });
const headers = {
  'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization,x-client-info,apikey,content-type',
  'Cache-Control': 'no-store', 'Content-Type': 'application/json'
};
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers });

Deno.serve(async req => {
  if (req.method === 'OPTIONS') return new Response(null, { headers });
  if (req.method !== 'POST') return reply({ error: 'method' }, 405);
  const body = await req.json().catch(() => null);
  const receipt = body?.receipt;
  if (typeof receipt !== 'string' || !/^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i.test(receipt)) {
    return reply({ error: 'receipt' }, 400);
  }
  try {
    if (body.action === 'received') {
      const { error, data } = await service.rpc('file_received', { p_receipt: receipt });
      if (error) throw error;
      return data ? reply({ ok: true }) : reply({ error: 'unavailable' }, 404);
    }
    const refresh = body.action === 'refresh';
    if (!refresh && (body.action !== 'claim' || typeof body.code !== 'string' || !/^(?:\d{3}|\d{6})$/.test(body.code))) {
      return reply({ error: 'invalid' }, 400);
    }
    const source = req.headers.get('cf-connecting-ip') || req.headers.get('x-forwarded-for')?.split(',')[0].trim() || 'shared';
    const fingerprint = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(source));
    const { data, error } = refresh ? await service.rpc('file_refresh', { p_receipt: receipt }) : await service.rpc('file_claim', {
      p_code: body.code, p_receipt: receipt, p_client: Array.from(new Uint8Array(fingerprint)).join('.')
    });
    if (error) throw error;
    if (!data) return reply({ error: 'unavailable' }, 404);
    if (data.limited) return reply({ error: 'rate' }, 429);
    const { paths, ...meta } = data;
    const remaining = Math.floor((Date.parse(meta.created_at) + 7*86400000 - Date.now())/1000);
    if (remaining < 1) return reply({ error: 'unavailable' }, 404);
    const signed = await service.storage.from('private-send-files')
      .createSignedUrls(paths, Math.min(120, remaining));
    if (signed.error || signed.data.length !== paths.length) throw new Error('sign');
    const byPath = new Map(signed.data.map(item => [item.path, item.signedUrl]));
    const urls = paths.map((path: string) => byPath.get(path));
    if (urls.some((value: string) => !value)) throw new Error('missing part');
    return reply({ ...meta, urls });
  } catch {
    return reply({ error: 'temporarily unavailable' }, 503);
  }
});
