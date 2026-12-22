/* Élue · conteúdo da loja, login do painel e envio de fotos
   Banco: Upstash Redis (todas as chaves começam com "elue:")
   Fotos: Vercel Blob (pasta "elue/") */
import { scrypt as _s, randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { put, del } from '@vercel/blob';
const scrypt = promisify(_s), P = 'elue:', DIAS = 14;

/* aceita os nomes que a Vercel cria, com ou sem prefixo próprio */
const env = f => { const k = Object.keys(process.env).find(k => (k === f || k.endsWith('_' + f)) && process.env[k]); return k && process.env[k]; };
const bancoUrl = () => env('KV_REST_API_URL') || env('UPSTASH_REDIS_REST_URL');
const bancoTok = () => env('KV_REST_API_TOKEN') || env('UPSTASH_REDIS_REST_TOKEN');
const blobTok = () => env('BLOB_READ_WRITE_TOKEN') || env('READ_WRITE_TOKEN');
const temBlob = () => !!(blobTok() || process.env.BLOB_STORE_ID);

async function r(...cmd) {
  const x = await fetch(bancoUrl(), { method: 'POST', headers: { Authorization: 'Bearer ' + bancoTok(), 'Content-Type': 'application/json' }, body: JSON.stringify(cmd) });
  const j = await x.json().catch(() => ({}));
  if (!x.ok || j.error) throw new Error('Upstash: ' + (j.error || x.status));
  return j.result;
}
class Erro extends Error { constructor(c, m) { super(m); this.c = c; } }
const exige = (ok, m, c = 400) => { if (!ok) throw new Erro(c, m); };
const sha = t => createHash('sha256').update(t).digest('hex');
const cookie = req => (req.headers.cookie || '').match(/(?:^|; )elue_sessao=([a-f0-9]{64})/)?.[1];
const poeCookie = (res, v, s) => res.setHeader('Set-Cookie', `elue_sessao=${v}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=${s}${process.env.VERCEL ? '; Secure' : ''}`);
async function hash(senha, sal) { return (await scrypt(senha.normalize('NFC'), sal, 64)).toString('hex'); }
async function logado(req) { const t = cookie(req); if (!t) return null; const u = await r('GET', P + 'sessao:' + sha(t)); if (!u) return null; const a = JSON.parse(await r('GET', P + 'admin') || 'null'); return a && u === a.usuario + '|' + a.serie ? a : null; }
async function abreSessao(res, a) { const t = randomBytes(32).toString('hex'); await r('SET', P + 'sessao:' + sha(t), a.usuario + '|' + a.serie, 'EX', DIAS * 86400); poeCookie(res, t, DIAS * 86400); }
function credencial(b) {
  const u = String(b.usuario || '').trim(), s = String(b.senha || '');
  exige(/^[\p{L}\d._@-]{3,60}$/u.test(u), 'O usuário precisa ter de 3 a 60 letras ou números, sem espaços.');
  exige(s.length >= 8 && s.length <= 200, 'A senha precisa ter pelo menos 8 caracteres.');
  return [u, s];
}
async function novoAdmin(u, s) { const sal = randomBytes(16).toString('hex'); return { usuario: u, sal, hash: await hash(s, sal), serie: randomBytes(6).toString('hex') }; }
async function confere(a, s) { const h = Buffer.from(await hash(String(s || ''), a.sal), 'hex'); return timingSafeEqual(h, Buffer.from(a.hash, 'hex')); }
async function freio(req) {
  const ip = String(req.headers['x-real-ip'] || req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'x', k = P + 'tentativas:' + sha(ip).slice(0, 20);
  const n = await r('INCR', k); if (n === 1) await r('EXPIRE', k, 900);
  exige(n <= 10, 'Muitas tentativas. Espere 15 minutos e tente de novo.', 429); return k;
}

/* confere o conteúdo antes de gravar */
const foto = f => typeof f === 'string' && (/^[a-z]\d$/.test(f) || /^https:\/\/[a-z0-9-]+\.public\.blob\.vercel-storage\.com\/[^\s"'<>]+$/i.test(f) || (!process.env.VERCEL && /^http:\/\/localhost/.test(f)));
const slug = s => typeof s === 'string' && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(s) && s.length <= 90;
const grana = n => typeof n === 'number' && isFinite(n) && n >= 0 && n < 1e9;
function valida(d) {
  exige(d && typeof d === 'object' && !Array.isArray(d), 'Conteúdo inválido.');
  for (const k of ['loja', 'cores', 'inicio', 'colecao', 'deserto', 'especial', 'cravacao', 'convite', 'sobre']) exige(d[k] && typeof d[k] === 'object', 'Faltou a parte: ' + k);
  for (const k of ['categorias', 'promocoes', 'produtos']) exige(Array.isArray(d[k]) && d[k].length <= 1000, 'Lista inválida: ' + k);
  exige(/^\d{12,13}$/.test(d.loja.whatsapp), 'WhatsApp: use 55 + DDD + número, só com dígitos.');
  exige(Array.isArray(d.loja.avisos), 'Avisos inválidos.');
  for (const c of Object.values(d.cores)) exige(/^#[0-9a-f]{6}$/i.test(c), 'Cor inválida.');
  const cat = new Set(), ids = new Set();
  for (const c of d.categorias) { exige(slug(c.id) && c.nome && !cat.has(c.id), 'Categoria sem nome ou repetida.'); cat.add(c.id); }
  for (const p of d.produtos) {
    const n = p?.nome || 'joia sem nome';
    exige(slug(p.id) && !ids.has(p.id), 'Endereço repetido ou inválido em: ' + n); ids.add(p.id);
    exige(typeof p.nome === 'string' && p.nome.trim(), 'Há uma joia sem nome.');
    exige(cat.has(p.cat), 'Escolha a categoria de: ' + n);
    exige(p.preco === null || grana(p.preco), 'Preço inválido em: ' + n);
    exige(Array.isArray(p.fotos) && p.fotos.length <= 20 && p.fotos.every(foto), 'Foto inválida em: ' + n);
    exige(Array.isArray(p.detalhes) && p.detalhes.every(x => Array.isArray(x) && x.length === 2), 'Detalhes inválidos em: ' + n);
    exige(Array.isArray(p.opcoes) && p.opcoes.every(o => o.nome && Array.isArray(o.ops) && o.ops.length), 'Opções inválidas em: ' + n);
  }
  for (const m of d.promocoes) { exige(m.nome && ['pct', 'valor'].includes(m.tipo) && grana(m.valor), 'Promoção incompleta.'); if (m.tipo === 'pct') exige(m.valor <= 95, 'O desconto vai até 95%.'); }
  for (const f of [d.inicio.foto, d.deserto.foto, ...(d.sobre.blocos || []).map(b => b.foto)]) exige(!f || foto(f), 'Foto inválida nas páginas.');
}
const fotosDe = t => new Set((t || '').match(/https?:\/\/[^\s"'<>\\]+\/elue\/[^\s"'<>\\]+/g) || []);

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (req.method === 'GET') {
      if (!bancoUrl() || !bancoTok()) return res.status(200).json({ banco: false, blob: temBlob(), dados: null });
      if ('estado' in req.query) { const [a, eu] = await Promise.all([r('EXISTS', P + 'admin'), logado(req)]); return res.status(200).json({ banco: true, blob: temBlob(), criado: !!a, usuario: eu?.usuario || null }); }
      const t = await r('GET', P + 'dados');
      if (!('novo' in req.query)) res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=10, stale-while-revalidate=60');
      return res.status(200).json(t ? JSON.parse(t) : { versao: 0, dados: null });
    }
    exige(req.method === 'POST', 'Método não aceito.', 405);
    const o = req.headers.origin; exige(o && new URL(o).host === (req.headers['x-forwarded-host'] || req.headers.host), 'Origem não autorizada.', 403);
    exige(String(req.headers['content-type']).includes('application/json'), 'Formato não aceito.', 415);
    exige(bancoUrl() && bancoTok(), 'O banco Upstash ainda não está conectado neste projeto da Vercel.', 503);
    const b = req.body || {};

    if (b.acao === 'criar') {
      exige(!await r('EXISTS', P + 'admin'), 'O acesso já foi criado. Entre com seu usuário e senha.', 409);
      const a = await novoAdmin(...credencial(b));
      exige(await r('SET', P + 'admin', JSON.stringify(a), 'NX') === 'OK', 'O acesso já foi criado.', 409);
      await abreSessao(res, a); return res.status(200).json({ ok: true, usuario: a.usuario });
    }
    if (b.acao === 'entrar') {
      const k = await freio(req), a = JSON.parse(await r('GET', P + 'admin') || 'null');
      const falso = { sal: '00', hash: '00'.repeat(64) }, ok = await confere(a || falso, b.senha);
      exige(a && ok && String(b.usuario || '').trim().toLowerCase() === a.usuario.toLowerCase(), 'Usuário ou senha incorretos.', 401);
      await r('DEL', k); await abreSessao(res, a); return res.status(200).json({ ok: true, usuario: a.usuario });
    }
    const eu = await logado(req); exige(eu, 'Sua sessão terminou. Entre de novo.', 401);

    if (b.acao === 'sair') { await r('DEL', P + 'sessao:' + sha(cookie(req))); poeCookie(res, '', 0); return res.status(200).json({ ok: true }); }
    if (b.acao === 'acesso') {
      await freio(req); exige(await confere(eu, b.atual), 'A senha atual está incorreta.', 403);
      const a = await novoAdmin(...credencial({ usuario: b.usuario, senha: b.senha || b.atual }));
      await r('SET', P + 'admin', JSON.stringify(a)); await abreSessao(res, a); return res.status(200).json({ ok: true, usuario: a.usuario });
    }
    if (b.acao === 'foto') {
      exige(temBlob(), 'O Vercel Blob ainda não está conectado neste projeto da Vercel.', 503);
      const buf = Buffer.from(String(b.arquivo || ''), 'base64'); exige(buf.length > 100 && buf.length < 4e6, 'Foto vazia ou grande demais.');
      const tipo = buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP' ? 'webp' : buf[0] === 0xff && buf[1] === 0xd8 ? 'jpeg' : null;
      exige(tipo, 'Formato de foto não aceito.');
      const x = await put(`elue/${Date.now()}-${randomBytes(4).toString('hex')}.${tipo === 'jpeg' ? 'jpg' : tipo}`, buf, { access: 'public', contentType: 'image/' + tipo, cacheControlMaxAge: 31536000, token: blobTok() });
      return res.status(200).json({ url: x.url });
    }
    if (b.acao === 'salvar' || b.acao === 'voltar') {
      const atual = await r('GET', P + 'dados'), va = atual ? JSON.parse(atual).versao : 0, ant = await r('GET', P + 'anterior'); let dados = b.dados;
      if (b.acao === 'voltar') { exige(ant, 'Ainda não há uma versão anterior.', 404); dados = JSON.parse(ant).dados; }
      else exige(b.versao === va, 'O site foi alterado em outro aparelho. Recarregue o painel antes de salvar.', 409);
      valida(dados);
      const novo = JSON.stringify({ versao: va + 1, em: new Date().toISOString(), dados }); exige(novo.length < 900000, 'Conteúdo grande demais.', 413);
      if (atual) await r('SET', P + 'anterior', atual);
      await r('SET', P + 'dados', novo);
      /* apaga do Blob o que não está nem na versão nova nem na anterior */
      if (ant && temBlob()) { const usa = new Set([...fotosDe(novo), ...fotosDe(atual)]), lixo = [...fotosDe(ant)].filter(u => !usa.has(u)); if (lixo.length) await del(lixo, { token: blobTok() }).catch(e => console.error('limpeza', e.message)); }
      return res.status(200).json({ versao: va + 1, dados });
    }
    throw new Erro(400, 'Ação desconhecida.');
  } catch (e) {
    if (!(e instanceof Erro)) console.error(e);
    const m = e instanceof Erro ? e.message : /private|access/i.test(e.message) && req.body?.acao === 'foto' ? 'O Blob precisa ser do tipo Public. Crie um novo Blob público na Vercel.' : 'Algo falhou no servidor. Tente de novo em instantes.';
    return res.status(e.c || 500).json({ erro: m });
  }
}
