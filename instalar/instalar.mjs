// =====================================================================
//  Instalador de las mejoras Demo Day (Monitor de Precios PepsiCo)
//
//  Uso:  doble clic en INSTALAR.bat   (o: node instalar.mjs)
//        node instalar.mjs --simular   → muestra lo que haría, sin tocar n8n
//        node instalar.mjs --solo-pruebas
//
//  Qué hace (todo por la API pública de n8n, sin escribir claves en el repo):
//   1. Respalda los workflows publicados y actualiza n8n/1..6 con la versión publicada (sin URLs privadas).
//   2. Corre sql/04_mejoras_demo_day.sql en Supabase usando la credencial Postgres que ya tenés en n8n.
//   3. Crea las credenciales nuevas (n8n API, Telegram, ElevenLabs, WhatsApp) con lo que pegaste en claves.local.env.
//   4. Sube los workflows 7 a 16, los conecta entre sí y los activa.
//   5. Configura el workflow 7 como "Error workflow" de todos.
//   6. Agrega al mail diario (workflow 3) el bloque de alertas accionables.
//   7. Pruebas reales: error forzado, producto ambiguo, audio de prueba y evals. Guarda la evidencia en docs/capturas/.
//   8. Si los evals dan bien, conecta el chat del dashboard (workflow 4) al agente compartido.
// =====================================================================
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

const AQUI = path.dirname(fileURLToPath(import.meta.url));
const RAIZ = path.resolve(AQUI, '..');
const SIMULAR = process.argv.includes('--simular');
const SOLO_PRUEBAS = process.argv.includes('--solo-pruebas');
const CAPTURAS = path.join(RAIZ, 'docs', 'capturas');
const ESTADO_F = path.join(AQUI, 'estado.local.json');
fs.mkdirSync(CAPTURAS, { recursive: true });

// ---------- consola ----------
const c = { ok: '\x1b[32m✔\x1b[0m', no: '\x1b[31m✖\x1b[0m', av: '\x1b[33m!\x1b[0m', b: (s) => `\x1b[1m${s}\x1b[0m` };
const log = (...a) => console.log(...a);
const paso = (t) => log('\n' + c.b('▶ ' + t));
const resumen = { hecho: [], pendiente: [], pruebas: [] };
const hecho = (t) => { resumen.hecho.push(t); log('  ' + c.ok + ' ' + t); };
const pendiente = (t) => { resumen.pendiente.push(t); log('  ' + c.av + ' ' + t); };
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- claves ----------
function leerClaves() {
  const f = path.join(AQUI, 'claves.local.env');
  const k = {};
  if (fs.existsSync(f)) {
    for (const linea of fs.readFileSync(f, 'utf8').split(/\r?\n/)) {
      const m = linea.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m && !linea.trim().startsWith('#')) k[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
  for (const n of ['N8N_URL', 'N8N_API_KEY', 'TELEGRAM_BOT_TOKEN', 'ELEVENLABS_API_KEY', 'META_APP_ID', 'META_APP_SECRET',
    'WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_BUSINESS_ACCOUNT_ID']) if (!k[n] && process.env[n]) k[n] = process.env[n];
  if (!k.N8N_URL) {          // si no se completó, se toma del webhook del chat en dashboard/config.local.js
    const local = path.join(RAIZ, 'dashboard', 'config.local.js');
    const m = fs.existsSync(local) && fs.readFileSync(local, 'utf8').match(/WEBHOOK_ANALISTA_LOCAL\s*=\s*'(https?:\/\/[^/']+)/);
    if (m) k.N8N_URL = m[1];
  }
  k.N8N_URL = (k.N8N_URL || '').replace(/\/+$/, '');
  return k;
}
const K = leerClaves();
const estado = fs.existsSync(ESTADO_F) ? JSON.parse(fs.readFileSync(ESTADO_F, 'utf8')) : { credenciales: {}, workflows: {} };
const guardarEstado = () => { if (!SIMULAR) fs.writeFileSync(ESTADO_F, JSON.stringify(estado, null, 2)); };

// ---------- API de n8n ----------
async function api(metodo, ruta, cuerpo) {
  if (SIMULAR && metodo !== 'GET') { log(`    [simulado] ${metodo} ${ruta}`); return { id: 'SIM-' + crypto.randomBytes(3).toString('hex'), data: [] }; }
  const r = await fetch(`${K.N8N_URL}/api/v1${ruta}`, {
    method: metodo,
    headers: { 'X-N8N-API-KEY': K.N8N_API_KEY, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: cuerpo ? JSON.stringify(cuerpo) : undefined,
  });
  const txt = await r.text();
  let j; try { j = txt ? JSON.parse(txt) : {}; } catch { j = { raw: txt }; }
  if (!r.ok) { const e = new Error(`${metodo} ${ruta} → ${r.status} ${j.message || txt.slice(0, 300)}`); e.status = r.status; e.body = j; throw e; }
  return j;
}
async function todos(ruta) {
  const filas = []; let cursor = '';
  for (let i = 0; i < 20; i++) {
    const j = await api('GET', `${ruta}${ruta.includes('?') ? '&' : '?'}limit=250${cursor ? '&cursor=' + cursor : ''}`);
    filas.push(...(j.data || [])); if (!j.nextCursor) break; cursor = j.nextCursor;
  }
  return filas;
}

// Settings que acepta la API pública (otras propiedades dan 400).
const SETTINGS_OK = ['saveExecutionProgress', 'saveManualExecutions', 'saveDataErrorExecution', 'saveDataSuccessExecution',
  'executionTimeout', 'errorWorkflow', 'timezone', 'executionOrder', 'callerPolicy', 'callerIds', 'timeSavedPerExecution'];
const SETTINGS_MIN = ['executionOrder', 'timezone', 'errorWorkflow', 'saveManualExecutions', 'callerPolicy'];
const limpiarSettings = (s = {}, lista = SETTINGS_OK) => Object.fromEntries(Object.entries(s).filter(([k]) => lista.includes(k)));
const cuerpoWf = (w, lista) => ({ name: w.name, nodes: w.nodes, connections: w.connections, settings: limpiarSettings(w.settings, lista) });

async function guardarWf(w, id) {
  for (const lista of [SETTINGS_OK, SETTINGS_MIN]) {
    try { return id ? await api('PUT', `/workflows/${id}`, cuerpoWf(w, lista)) : await api('POST', '/workflows', cuerpoWf(w, lista)); }
    catch (e) { if (!(e.status === 400 && /settings/i.test(e.message)) || lista === SETTINGS_MIN) throw e; }
  }
}
const activar = (id) => api('POST', `/workflows/${id}/activate`);
const desactivar = (id) => api('POST', `/workflows/${id}/deactivate`).catch(() => {});
const borrarWf = (id) => api('DELETE', `/workflows/${id}`).catch(() => {});

async function llamarWebhook(ruta, { metodo = 'POST', cuerpo, intentos = 6 } = {}) {
  for (let i = 0; i < intentos; i++) {
    const r = await fetch(`${K.N8N_URL}/webhook/${ruta}`, { method: metodo, headers: { 'Content-Type': 'application/json' }, body: cuerpo ? JSON.stringify(cuerpo) : undefined });
    const txt = await r.text();
    if (r.status !== 404) { try { return { status: r.status, json: JSON.parse(txt) }; } catch { return { status: r.status, texto: txt }; } }
    await esperar(1500);           // recién activado: n8n tarda un instante en registrar el webhook
  }
  throw new Error(`El webhook ${ruta} no respondió (404).`);
}

async function ultimaEjecucion(workflowId, { desde, timeoutMs = 120000, conDatos = true } = {}) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const j = await api('GET', `/executions?workflowId=${workflowId}&limit=5${conDatos ? '&includeData=true' : ''}`);
    const e = (j.data || []).find((x) => !desde || new Date(x.startedAt) >= desde);
    if (e && e.status !== 'running' && e.status !== 'waiting' && e.status !== 'new') return e;
    await esperar(3000);
  }
  return null;
}
const salidaNodo = (ej, nodo) => ej?.data?.resultData?.runData?.[nodo]?.[0]?.data?.main?.[0]?.map((i) => i.json) || null;

// ---------- SQL a través de n8n (usa tu credencial Postgres; nada de contraseñas acá) ----------
let CRED_PG = null;
async function sql(query, etiqueta = 'SQL') {
  if (SIMULAR) { log(`    [simulado] ${etiqueta}`); return [{}]; }
  const ruta = 'tmp-sql-' + crypto.randomBytes(8).toString('hex');
  const w = {
    name: `ZZ temporal · ${etiqueta} (se borra solo)`,
    nodes: [
      { id: crypto.randomUUID(), name: 'Webhook', type: 'n8n-nodes-base.webhook', typeVersion: 2, position: [0, 0], webhookId: crypto.randomUUID(),
        parameters: { httpMethod: 'POST', path: ruta, responseMode: 'lastNode', responseData: 'allEntries', options: {} } },
      { id: crypto.randomUUID(), name: 'SQL', type: 'n8n-nodes-base.postgres', typeVersion: 2.5, position: [240, 0],
        credentials: { postgres: CRED_PG }, parameters: { operation: 'executeQuery', query, options: {} } },
    ],
    connections: { Webhook: { main: [[{ node: 'SQL', type: 'main', index: 0 }]] } },
    settings: { executionOrder: 'v1' },
  };
  const creado = await guardarWf(w);
  try {
    await activar(creado.id);
    const r = await llamarWebhook(ruta, { cuerpo: {} });
    if (r.status >= 400) throw new Error(`${etiqueta}: ${r.status} ${JSON.stringify(r.json || r.texto).slice(0, 500)}`);
    return Array.isArray(r.json) ? r.json : [r.json];
  } finally { await desactivar(creado.id); await borrarWf(creado.id); }
}
const lit = (s) => s == null ? 'null' : `'${String(s).replace(/'/g, "''")}'`;

// ---------- utilidades de workflows ----------
const leerJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const porNumero = (wfs, n) => wfs.find((w) => new RegExp(`(^|·\\s*)${n}\\s*·`).test(w.name));
function credencialesUsadas(wfs) {
  const usos = [];
  for (const w of wfs) for (const n of w.nodes || []) for (const [tipo, cred] of Object.entries(n.credentials || {})) usos.push({ tipo, cred, nodo: n, wf: w });
  return usos;
}
// Copia "limpia" de un workflow publicado para el repo: sin ids de credenciales ni URLs privadas de webhooks.
// Las rutas de los webhooks se toman de la versión que ya estaba en el repo (la publicada puede tener una ruta privada).
function sanitizar(w, archivoRepo) {
  const copia = JSON.parse(JSON.stringify({ name: w.name, nodes: w.nodes, connections: w.connections, settings: limpiarSettings(w.settings), active: false }));
  const repo = fs.existsSync(archivoRepo) ? leerJson(archivoRepo) : { nodes: [] };
  // datos personales y claves → valores de ejemplo (el repo es público)
  const limpiarTexto = (t) => String(t)
    .replace(/(const DESTINATARIO\s*=\s*)'[^']*'/g, "$1'tu.mail@pepsico.com'")
    .replace(/(const CLAVE\s*=\s*)'[^']*'/g, "$1'cambiar-esta-clave'")
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, (m) => /^(tu\.mail@pepsico\.com|tu\.cuenta@gmail\.com)$/.test(m) ? m : 'tu.cuenta@gmail.com');
  for (const n of copia.nodes) {
    for (const v of Object.values(n.credentials || {})) delete v.id;
    for (const k of ['jsCode', 'fromEmail', 'toEmail', 'toRecipients']) if (typeof n.parameters?.[k] === 'string') n.parameters[k] = limpiarTexto(n.parameters[k]);
    if (n.type === 'n8n-nodes-base.webhook') {
      const previo = repo.nodes.find((x) => x.type === n.type);
      n.parameters.path = previo?.parameters?.path || 'cambiar-esta-ruta';
      if (previo?.webhookId) n.webhookId = previo.webhookId; else delete n.webhookId;
    }
  }
  delete copia.settings.errorWorkflow;
  return copia;
}

// =====================================================================
async function main() {
  log(c.b('\nInstalador de mejoras Demo Day · Monitor de Precios PepsiCo') + (SIMULAR ? '  (SIMULACIÓN: no cambia nada)' : ''));
  if (!K.N8N_API_KEY && !SIMULAR) {
    log(`\n${c.no} Falta N8N_API_KEY en instalar/claves.local.env.\n   n8n → Settings → n8n API → Create an API key (Expiration: No expiration), pegala y volvé a abrir INSTALAR.bat.`);
    process.exit(1);
  }
  if (!K.N8N_URL && !SIMULAR) {
    log(`\n${c.no} Falta N8N_URL en instalar/claves.local.env (ej. https://mi-n8n.com).`);
    process.exit(1);
  }

  // ---------- 1. Leer lo publicado ----------
  paso('1 · Leyendo los workflows publicados en n8n');
  let publicados;
  if (SIMULAR) {
    publicados = fs.readdirSync(path.join(RAIZ, 'n8n')).filter((f) => /^[1-6]_.*(?<!-1)\.json$/.test(f)).map((f, i) => ({ id: 'P' + (i + 1), active: true, ...leerJson(path.join(RAIZ, 'n8n', f)) }));
    for (const w of publicados) for (const n of w.nodes) {
      if (n.type === 'n8n-nodes-base.postgres') n.credentials = { postgres: { id: 'pgw', name: 'Supabase Postgres' } };
      if (n.type === 'n8n-nodes-base.postgresTool') n.credentials = { postgres: { id: 'pgr', name: 'Supabase solo lectura' } };
      if (n.type === 'n8n-nodes-base.emailSend') { n.credentials = { smtp: { id: 'smtp', name: 'Gmail SMTP (envío de mails)' } }; n.parameters.fromEmail = 'Monitor de Precios <x@gmail.com>'; }
      if (/gemini/i.test(n.name)) n.credentials = { googlePalmApi: { id: 'gem', name: 'Gemini' } };
    }
  } else {
    const lista = await todos('/workflows');
    publicados = [];
    for (const w of lista) publicados.push(w.nodes ? w : await api('GET', `/workflows/${w.id}`));
  }
  const nuestros = publicados.filter((w) => (/precios|snack|analista|recolector|normalizador|sugerido|alertas|reporte/i.test(w.name) || /^\s*\d+\s*·/.test(w.name))
    && !/^ZZ temporal/.test(w.name));
  log(`  ${nuestros.length} workflows del proyecto: ${nuestros.map((w) => w.name.replace(/^Precios Snacks · /, '')).join(' | ')}`);

  // respaldo completo (local, no se sube) + versión limpia de 1..6 para el repo
  const resp = path.join(RAIZ, 'n8n', '_publicados');
  fs.mkdirSync(resp, { recursive: true });
  const sello = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  if (!SIMULAR) for (const w of nuestros) fs.writeFileSync(path.join(resp, `${sello}_${w.id}.json`), JSON.stringify(w, null, 2));
  const ARCH = { 1: '1_recolector', 2: '2_normalizador', 3: '3_alertas_mail_diario', 4: '4_analista_chat', 5: '5_reporte_semanal', 6: '6_lector_precio_sugerido' };
  if (!SIMULAR) for (const [n, base] of Object.entries(ARCH)) {
    const w = porNumero(nuestros, n);
    const archivo = path.join(RAIZ, 'n8n', base + '.json');
    if (w) fs.writeFileSync(archivo, JSON.stringify(sanitizar(w, archivo), null, 2) + '\n');
  }
  hecho(`Respaldo de lo publicado en n8n/_publicados/ (local) y n8n/1..6 actualizados con la versión publicada`);

  // ---------- credenciales existentes ----------
  const usos = credencialesUsadas(nuestros);
  const contar = (filtro) => { const m = new Map(); for (const u of usos.filter(filtro)) m.set(u.cred.id, { ...u.cred, n: (m.get(u.cred.id)?.n || 0) + 1 }); return [...m.values()].sort((a, b) => b.n - a.n); };
  // La credencial Postgres más usada por los nodos de base. El agente no necesita una de sólo lectura:
  // su herramienta pasa por consulta_analista(), que ejecuta como analista_ro.
  const rw = contar((u) => u.tipo === 'postgres' && u.nodo.type === 'n8n-nodes-base.postgres')[0];
  const ro = contar((u) => u.nodo.type === 'n8n-nodes-base.postgresTool')[0];
  if (ro && rw && ro.id === rw.id) pendiente('Hallazgo: el agente del chat (workflow 4) usaba la credencial con acceso total. Con el workflow 12 sus consultas pasan a ejecutarse como analista_ro (sólo lectura).');
  const smtp = contar((u) => u.tipo === 'smtp')[0];
  const gem = contar((u) => u.tipo === 'googlePalmApi')[0];
  const nodoMail = usos.find((u) => u.tipo === 'smtp' && /3\s*·/.test(u.wf.name) && !u.nodo.disabled) || usos.find((u) => u.tipo === 'smtp');
  const remitente = nodoMail?.nodo.parameters?.fromEmail || null;
  // destinatario de los avisos técnicos: la primera dirección del DESTINATARIO del mail diario (workflow 3)
  const codigoConfig = porNumero(nuestros, 3)?.nodes.find((n) => n.name === 'Configuración')?.parameters?.jsCode || '';
  const mailAlertas = (codigoConfig.match(/const DESTINATARIO\s*=\s*'([^']*)'/)?.[1] || '').split(',')[0].trim() || null;
  CRED_PG = rw ? { id: rw.id, name: rw.name } : null;
  log(`  Postgres: ${rw?.name || '¿?'} · Solo lectura: ${ro?.name || '¿?'} · SMTP: ${smtp?.name || '¿?'} · Gemini: ${gem?.name || '¿?'}`);
  if (!rw) { log(`${c.no} No encontré la credencial Postgres de Supabase en tus workflows. ¿Están importados los workflows 1 a 6?`); process.exit(1); }
  if (!smtp) pendiente('No encontré una credencial SMTP: los avisos por mail no se van a poder mandar hasta que elijas una en los workflows 7, 8 y 10.');
  if (!gem) pendiente('No encontré la credencial de Gemini: elegila a mano en los workflows 12 y 13.');

  if (!SOLO_PRUEBAS) {
    // ---------- 2. SQL ----------
    paso('2 · Base de datos (sql/04_mejoras_demo_day.sql)');
    try {
      await sql(fs.readFileSync(path.join(RAIZ, 'sql', '04_mejoras_demo_day.sql'), 'utf8'), 'migración 04');
      await sql(`update config_sistema set valor = ${lit(K.N8N_URL)} where clave = 'url_n8n';
                 ${remitente ? `update config_sistema set valor = ${lit(remitente)} where clave = 'mail_remitente';` : ''}
                 ${mailAlertas ? `update config_sistema set valor = ${lit(mailAlertas)} where clave = 'mail_alertas' and valor is null;` : ''}
                 select 1 as ok`, 'configuración');
      hecho(`Migración 04 aplicada (idempotente) y configuración cargada (avisos a: ${mailAlertas || 'ver config_sistema.mail_alertas'})`);
      if (!mailAlertas) pendiente("Cargá el mail para los avisos: en Supabase, update config_sistema set valor = 'tu@mail' where clave = 'mail_alertas';");
    } catch (e) {
      log(`  ${c.no} No se pudo correr el SQL por n8n: ${e.message}`);
      try { execFileSync('cmd', ['/c', 'clip'], { input: fs.readFileSync(path.join(RAIZ, 'sql', '04_mejoras_demo_day.sql')) }); } catch {}
      pendiente('Pegá sql/04_mejoras_demo_day.sql en Supabase → SQL Editor → Run (ya está copiado al portapapeles) y volvé a correr INSTALAR.bat.');
      return terminar();
    }

    // ---------- 3. Credenciales nuevas ----------
    paso('3 · Credenciales nuevas (se guardan cifradas en n8n, no en el repo)');
    const crearCred = async (clave, name, type, data) => {
      if (estado.credenciales[clave]) return estado.credenciales[clave];
      const r = await api('POST', '/credentials', { name, type, data });
      estado.credenciales[clave] = { id: r.id, name }; guardarEstado();
      hecho(`Credencial "${name}" creada`);
      return estado.credenciales[clave];
    };
    const CREDS = {
      CRED_SUPABASE: { tipo: 'postgres', ...CRED_PG },
      CRED_SUPABASE_RO: ro ? { tipo: 'postgres', id: ro.id, name: ro.name } : null,
      CRED_SMTP: smtp ? { tipo: 'smtp', id: smtp.id, name: smtp.name } : null,
      CRED_GEMINI: gem ? { tipo: 'googlePalmApi', id: gem.id, name: gem.name } : null,
    };
    const intentar = async (clave, ...args) => { try { CREDS[clave] = { tipo: args[1], ...(await crearCred(clave, ...args)) }; } catch (e) { pendiente(`No se pudo crear "${args[0]}": ${e.message}`); } };
    await intentar('CRED_N8N', 'n8n API (monitoreo)', 'n8nApi', { apiKey: K.N8N_API_KEY, baseUrl: K.N8N_URL + '/api/v1' });
    if (K.TELEGRAM_BOT_TOKEN) await intentar('CRED_TELEGRAM', 'Telegram (analista por voz)', 'telegramApi', { accessToken: K.TELEGRAM_BOT_TOKEN });
    else pendiente('Telegram: falta TELEGRAM_BOT_TOKEN (el workflow 14 queda importado pero apagado).');
    if (K.ELEVENLABS_API_KEY) await intentar('CRED_ELEVENLABS', 'ElevenLabs (voz)', 'httpHeaderAuth', { name: 'xi-api-key', value: K.ELEVENLABS_API_KEY });
    else pendiente('ElevenLabs: falta ELEVENLABS_API_KEY (el analista por voz contesta por texto hasta que la cargues).');
    if (K.WHATSAPP_ACCESS_TOKEN && K.WHATSAPP_BUSINESS_ACCOUNT_ID) await intentar('CRED_WHATSAPP', 'WhatsApp (analista por voz)', 'whatsAppApi', { accessToken: K.WHATSAPP_ACCESS_TOKEN, businessAccountId: K.WHATSAPP_BUSINESS_ACCOUNT_ID });
    if (K.META_APP_ID && K.META_APP_SECRET) await intentar('CRED_WHATSAPP_TRIGGER', 'WhatsApp OAuth (analista por voz)', 'whatsAppTriggerApi', { clientId: K.META_APP_ID, clientSecret: K.META_APP_SECRET });
    if (!CREDS.CRED_WHATSAPP || !CREDS.CRED_WHATSAPP_TRIGGER) pendiente('WhatsApp: faltan las claves de Meta (el workflow 15 queda importado pero apagado). Guía en MEJORAS_DEMO_DAY.md.');

    // voz de ElevenLabs en español (si hay)
    if (K.ELEVENLABS_API_KEY && !SIMULAR) {
      try {
        const r = await fetch('https://api.elevenlabs.io/v1/voices', { headers: { 'xi-api-key': K.ELEVENLABS_API_KEY } });
        const voces = (await r.json()).voices || [];
        const es = voces.find((v) => /argentin|rioplat/i.test(JSON.stringify(v.labels || {}) + v.name))
          || voces.find((v) => /spanish|español|^es/i.test(JSON.stringify(v.labels || {}) + (v.verified_languages || []).map((l) => l.language).join(',')));
        if (es) { await sql(`update config_sistema set valor = ${lit(es.voice_id)} where clave = 'elevenlabs_voice_id'; select 1`, 'voz ElevenLabs'); hecho(`Voz de ElevenLabs: ${es.name}`); }
      } catch (e) { pendiente('No pude elegir una voz en español de ElevenLabs (se usa la voz por defecto): ' + e.message); }
    }

    // ---------- 4. Workflows 7 a 16 ----------
    paso('4 · Workflows nuevos (7 a 16)');
    const ORDEN = ['12_agente_analista', '13_nucleo_de_voz', '14_canal_telegram', '15_canal_whatsapp', '16_evals_analista',
      '7_avisos_de_error', '8_chequeo_de_salud', '9_registro_de_ejecuciones', '10_revision_normalizacion_mail', '11_revision_normalizacion_pagina'];
    const ids = {};
    for (const base of ORDEN) {
      const w = leerJson(path.join(RAIZ, 'n8n', base + '.json'));
      for (const n of w.nodes) {
        for (const [tipo, ref] of Object.entries(n.credentials || {})) {
          const real = CREDS[ref.id];
          if (real) n.credentials[tipo] = { id: real.id, name: real.name }; else delete n.credentials[tipo];
        }
        if (n.credentials && !Object.keys(n.credentials).length) delete n.credentials;
        if (n.type === 'n8n-nodes-base.executeWorkflow') {
          const destino = n.parameters.workflowId.value === 'WF_AGENTE' ? ids['12_agente_analista'] : n.parameters.workflowId.value === 'WF_NUCLEO_VOZ' ? ids['13_nucleo_de_voz'] : n.parameters.workflowId.value;
          n.parameters.workflowId = { __rl: true, mode: 'id', value: destino };
        }
      }
      const existente = publicados.find((p) => p.name === w.name) || (estado.workflows[base] && publicados.find((p) => p.id === estado.workflows[base]));
      const r = await guardarWf(w, existente?.id);
      ids[base] = existente?.id || r.id;
      estado.workflows[base] = ids[base]; guardarEstado();
      hecho(`${existente ? 'Actualizado' : 'Creado'}: ${w.name.replace(/^Precios Snacks · /, '')}`);
    }

    // activar
    // En n8n 2.x los sub-workflows y el Error workflow también tienen que estar publicados (activos), y antes que quien los llama.
    const activables = [['7_avisos_de_error', true], ['12_agente_analista', true], ['13_nucleo_de_voz', true], ['8_chequeo_de_salud', true], ['9_registro_de_ejecuciones', Boolean(CREDS.CRED_N8N)], ['10_revision_normalizacion_mail', true],
      ['11_revision_normalizacion_pagina', true], ['16_evals_analista', true], ['14_canal_telegram', Boolean(CREDS.CRED_TELEGRAM)],
      ['15_canal_whatsapp', Boolean(CREDS.CRED_WHATSAPP && CREDS.CRED_WHATSAPP_TRIGGER)]];
    for (const [base, sePuede] of activables) {
      if (!sePuede) continue;
      try { await activar(ids[base]); hecho(`Activado: ${base}`); } catch (e) { pendiente(`No se pudo activar ${base}: ${e.message}`); }
    }

    // ---------- 5. Error workflow en todos ----------
    paso('5 · Workflow 7 como "Error workflow" de todos');
    const todosLosIds = [...nuestros.map((w) => w.id), ...Object.entries(ids).filter(([b]) => b !== '7_avisos_de_error').map(([, id]) => id)];
    for (const id of [...new Set(todosLosIds)]) {
      try {
        const w = SIMULAR ? (nuestros.find((x) => x.id === id) || { name: id, nodes: [], connections: {}, settings: {} }) : await api('GET', `/workflows/${id}`);
        if (w.settings?.errorWorkflow === ids['7_avisos_de_error']) continue;
        w.settings = { ...(w.settings || {}), errorWorkflow: ids['7_avisos_de_error'] };
        await guardarWf(w, id);
      } catch (e) { pendiente(`No pude configurar el Error workflow en ${id}: ${e.message}`); }
    }
    hecho(`Error workflow configurado en ${new Set(todosLosIds).size} workflows`);

    // ---------- 6. Alertas accionables en el mail diario ----------
    paso('6 · Alertas accionables arriba del mail diario (workflow 3)');
    const w3 = porNumero(nuestros, 3);
    if (!w3) pendiente('No encontré el workflow 3 (mail diario).');
    else {
      const w = SIMULAR ? JSON.parse(JSON.stringify(w3)) : await api('GET', `/workflows/${w3.id}`);
      if (w.nodes.some((n) => n.name === 'Destacar accionables')) hecho('El workflow 3 ya tenía el bloque de accionables');
      else if (!w.connections['Armar mail']) pendiente('El workflow 3 no tiene un nodo "Armar mail": agregá a mano el nodo de instalar/nodo_destacar_accionables.json.');
      else {
        const nodo = leerJson(path.join(AQUI, 'nodo_destacar_accionables.json'));
        const am = w.nodes.find((n) => n.name === 'Armar mail');
        nodo.position = [am.position[0] + 120, am.position[1] + 200];
        w.nodes.push(nodo);
        w.connections['Destacar accionables'] = w.connections['Armar mail'];
        w.connections['Armar mail'] = { main: [[{ node: 'Destacar accionables', type: 'main', index: 0 }]] };
        await guardarWf(w, w3.id);
        hecho('Nodo "Destacar accionables" agregado entre "Armar mail" y el envío');
      }
    }
  }

  // ---------- 7. Pruebas reales ----------
  if (!SIMULAR) await pruebas(nuestros);
  return terminar();
}

// =====================================================================
//  Pruebas reales (evidencia en docs/capturas/)
// =====================================================================
async function pruebas(nuestros) {
  paso('7 · Pruebas reales');
  const ids = estado.workflows;
  const evidencia = {};

  // 7.1 Error forzado → mail del workflow 7
  try {
    const ruta = 'tmp-error-' + crypto.randomBytes(6).toString('hex');
    const w = await guardarWf({
      name: 'ZZ temporal · Prueba de error forzado (se borra sola)',
      nodes: [
        { id: crypto.randomUUID(), name: 'Webhook', type: 'n8n-nodes-base.webhook', typeVersion: 2, position: [0, 0], webhookId: crypto.randomUUID(), parameters: { httpMethod: 'POST', path: ruta, responseMode: 'onReceived', options: {} } },
        { id: crypto.randomUUID(), name: 'Consultar sitio (simulado)', type: 'n8n-nodes-base.code', typeVersion: 2, position: [240, 0],
          parameters: { jsCode: "throw new Error('Prueba Demo Day: Request failed with status code 403 (falla forzada para mostrar el monitoreo)');" } },
      ],
      connections: { Webhook: { main: [[{ node: 'Consultar sitio (simulado)', type: 'main', index: 0 }]] } },
      settings: { executionOrder: 'v1', errorWorkflow: ids['7_avisos_de_error'] },
    });
    const desde = new Date(Date.now() - 2000);
    await activar(w.id);
    await llamarWebhook(ruta, { cuerpo: {} });
    const ej = await ultimaEjecucion(ids['7_avisos_de_error'], { desde, timeoutMs: 90000 });
    await desactivar(w.id); await borrarWf(w.id);
    const mail = salidaNodo(ej, '¿Primera vez hoy?')?.[0];
    const envio = salidaNodo(ej, 'Enviar aviso')?.[0];
    evidencia.error = { ejecucion: ej?.id, estado: ej?.status, asunto: mail?.asunto, enviado_a: String(mail?.destinatario || '').replace(/^(.)[^@]*/, '$1***'),
      smtp: envio ? { destinatarios_aceptados: (envio.accepted || []).length, rechazados: (envio.rejected || []).length } : null };
    if (mail?.html) fs.writeFileSync(path.join(CAPTURAS, '01_mail_error_forzado.html'), mail.html);
    const okE = ej?.status === 'success' && Boolean(envio);
    resumen.pruebas.push([okE, `Error forzado → mail "${mail?.asunto || '—'}" a ${String(mail?.destinatario || '—').replace(/^(.)[^@]*/, '$1***')}${!mail && ej?.status === 'success' ? ' (ya se había avisado hoy: anti-spam)' : ''}`]);
  } catch (e) { resumen.pruebas.push([false, 'Error forzado: ' + e.message]); }

  // 7.2 Producto ambiguo → queda pendiente y fuera del dashboard
  const EAN = '0000000' + String(Date.now()).slice(-6);
  try {
    await sql(`insert into productos (ean, nombre, marca) values ('${EAN}', 'Surtido fiesta copetín x unidad PRUEBA DEMO DAY', null);
               insert into precios (fecha, retailer_id, zona_id, ean, nombre_retailer, precio, disponible)
               values ((now() at time zone 'America/Argentina/Buenos_Aires')::date, 'coto', 'web', '${EAN}', 'Surtido fiesta copetín x unidad PRUEBA DEMO DAY', 999, true)
               on conflict do nothing;
               select 1`, 'prueba: producto ambiguo');
    // corre el Normalizador publicado (le agrega un disparador temporal y lo saca al terminar)
    const w2 = porNumero(nuestros, 2);
    const original = await api('GET', `/workflows/${w2.id}`);
    const ruta = 'tmp-normalizador-' + crypto.randomBytes(6).toString('hex');
    const primero = Object.keys(original.connections).find((k) => original.nodes.find((n) => n.name === k)?.type === 'n8n-nodes-base.scheduleTrigger');
    const destino = original.connections[primero]?.main?.[0]?.[0]?.node;
    const tmp = JSON.parse(JSON.stringify(original));
    tmp.nodes.push({ id: crypto.randomUUID(), name: 'Prueba (temporal)', type: 'n8n-nodes-base.webhook', typeVersion: 2, position: [0, 300], webhookId: crypto.randomUUID(), parameters: { httpMethod: 'POST', path: ruta, responseMode: 'onReceived', options: {} } });
    tmp.connections['Prueba (temporal)'] = { main: [[{ node: destino, type: 'main', index: 0 }]] };
    const desde = new Date(Date.now() - 2000);
    await guardarWf(tmp, w2.id);
    if (!original.active) await activar(w2.id);
    try { await llamarWebhook(ruta, { cuerpo: {} }); await ultimaEjecucion(w2.id, { desde, timeoutMs: 180000, conDatos: false }); }
    finally { await guardarWf(original, w2.id); if (!original.active) await desactivar(w2.id); }
    const [p] = await sql(`select p.ean, p.nombre, p.marca, p.segmento, p.gramaje_g, p.normalizado, p.confianza, p.motivo_confianza, p.estado_revision,
                                  (select count(*) from v_precios where ean = '${EAN}') as visibles_en_dashboard,
                                  (select estado from revision_normalizacion where ean = '${EAN}' order by id desc limit 1) as revision
                             from productos p where ean = '${EAN}'`, 'prueba: resultado');
    evidencia.normalizador = p;
    const okN = p?.estado_revision === 'pendiente' && Number(p?.visibles_en_dashboard) === 0;
    resumen.pruebas.push([okN, `Producto ambiguo → confianza ${p?.confianza}, estado "${p?.estado_revision}", visibles en dashboard: ${p?.visibles_en_dashboard}` + (p?.normalizado ? '' : ' (el Normalizador no lo procesó en esta corrida)')]);
    // la página de revisión lo descarta (prueba del POST) y después se borra
    const [{ token }] = await sql(`select cfg('token_revision') as token`, 'token');
    const pag = await fetch(`${K.N8N_URL}/webhook/revision-normalizacion?t=${encodeURIComponent(token)}&ean=${EAN}`);
    const sinClave = (html) => html.split(token).join('CLAVE-OCULTA');      // la evidencia va al repo público
    fs.writeFileSync(path.join(CAPTURAS, '02_pagina_revision.html'), sinClave(await pag.text()));
    const post = await fetch(`${K.N8N_URL}/webhook/revision-normalizacion`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ t: token, ean: EAN, accion: 'descartar', quien: 'instalador (prueba)' }) });
    fs.writeFileSync(path.join(CAPTURAS, '03_pagina_revision_confirmacion.html'), sinClave(await post.text()));
    const [d] = await sql(`select estado_revision from productos where ean = '${EAN}'`, 'prueba: descartado');
    resumen.pruebas.push([d?.estado_revision === 'descartado', `Página de revisión → "Descartar" → estado "${d?.estado_revision}"`]);
  } catch (e) { resumen.pruebas.push([false, 'Producto ambiguo: ' + e.message]); }
  finally {
    await sql(`delete from precios where ean = '${EAN}'; delete from revision_normalizacion where ean = '${EAN}';
               delete from reglas_normalizacion where ean = '${EAN}'; delete from alertas where ean = '${EAN}'; delete from productos where ean = '${EAN}'; select 1`, 'prueba: limpieza').catch(() => {});
  }

  // 7.3 Audio de prueba → núcleo de voz (STT → agente → TTS)
  try {
    const frase = '¿Cuánto sale Doritos queso de setenta y siete gramos en Coto?';
    let wav = path.join(CAPTURAS, '04_audio_pregunta.wav'), mime = 'audio/wav';
    if (K.ELEVENLABS_API_KEY) {      // con ElevenLabs la pregunta suena como una persona (mejor prueba del STT)
      try {
        const [{ voz }] = await sql("select cfg('elevenlabs_voice_id') as voz", 'voz');
        const r = await fetch('https://api.elevenlabs.io/v1/text-to-speech/' + voz + '?output_format=mp3_44100_64', { method: 'POST',
          headers: { 'xi-api-key': K.ELEVENLABS_API_KEY, 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: frase, model_id: 'eleven_flash_v2_5', language_code: 'es' }) });
        if (r.ok) { wav = path.join(CAPTURAS, '04_audio_pregunta.mp3'); mime = 'audio/mpeg'; fs.writeFileSync(wav, Buffer.from(await r.arrayBuffer())); }
      } catch {}
    }
    if (!fs.existsSync(wav)) {
      execFileSync('powershell', ['-NoProfile', '-Command', `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer;
        $v = $s.GetInstalledVoices() | Where-Object { $_.VoiceInfo.Culture.Name -like 'es*' } | Select-Object -First 1; if ($v) { $s.SelectVoice($v.VoiceInfo.Name) };
        $s.SetOutputToWaveFile('${wav.replace(/'/g, "''")}'); $s.Speak('${frase}'); $s.Dispose()`]);
    }
    const ruta = 'tmp-voz-' + crypto.randomBytes(6).toString('hex');
    const w = await guardarWf({
      name: 'ZZ temporal · Prueba de voz (se borra sola)',
      nodes: [
        { id: crypto.randomUUID(), name: 'Webhook', type: 'n8n-nodes-base.webhook', typeVersion: 2, position: [0, 0], webhookId: crypto.randomUUID(), parameters: { httpMethod: 'POST', path: ruta, responseMode: 'lastNode', options: {} } },
        { id: crypto.randomUUID(), name: 'Armar entrada', type: 'n8n-nodes-base.code', typeVersion: 2, position: [240, 0], parameters: { jsCode: "const b = $input.first().json.body; return [{ json: { canal: 'prueba', usuario: 'instalador', mime: b.mime, audio_base64: b.audio_base64 } }];" } },
        { id: crypto.randomUUID(), name: 'Núcleo de voz', type: 'n8n-nodes-base.executeWorkflow', typeVersion: 1.2, position: [480, 0], parameters: { workflowId: { __rl: true, mode: 'id', value: ids['13_nucleo_de_voz'] }, options: { waitForSubWorkflow: true } } },
      ],
      connections: { Webhook: { main: [[{ node: 'Armar entrada', type: 'main', index: 0 }]] }, 'Armar entrada': { main: [[{ node: 'Núcleo de voz', type: 'main', index: 0 }]] } },
      settings: { executionOrder: 'v1' },
    });
    await activar(w.id);
    let r;
    try { r = await llamarWebhook(ruta, { cuerpo: { mime, audio_base64: fs.readFileSync(wav).toString('base64') } }); }
    finally { await desactivar(w.id); await borrarWf(w.id); }
    const v = Array.isArray(r.json) ? r.json[0] : r.json || {};
    if (v.audio_base64) fs.writeFileSync(path.join(CAPTURAS, '05_audio_respuesta.mp3'), Buffer.from(v.audio_base64, 'base64'));
    evidencia.voz = { transcripcion: v.transcripcion, respuesta: v.respuesta, latencia_ms: v.latencia_ms, con_audio: Boolean(v.audio_base64), error: v.error };
    resumen.pruebas.push([Boolean(v.transcripcion && v.respuesta), `Audio → "${v.transcripcion || '—'}" → "${(v.respuesta || '—').slice(0, 140)}" (${v.latencia_ms} ms, ${v.audio_base64 ? 'con audio MP3' : 'sólo texto'})`]);
  } catch (e) { resumen.pruebas.push([false, 'Voz: ' + e.message]); }

  // 7.4 Evals
  let pctEvals = null;
  try {
    const [{ token }] = await sql(`select cfg('token_revision') as token`, 'token');
    const desde = new Date(Date.now() - 2000);
    await llamarWebhook(`evals-analista?t=${encodeURIComponent(token)}`, { metodo: 'GET' });
    const ej = await ultimaEjecucion(ids['16_evals_analista'], { desde, timeoutMs: 600000 });
    const res = salidaNodo(ej, 'Resultado')?.[0];
    pctEvals = res ? Number(res.pct_aciertos) : null;
    evidencia.evals = res;
    const det = (typeof res?.detalle === 'string' ? JSON.parse(res.detalle) : res?.detalle) || [];
    resumen.pruebas.push([pctEvals != null, `Evals: ${res?.aciertos ?? '—'}/${res?.preguntas ?? '—'} correctas (${pctEvals ?? '—'}%), latencia promedio ${res?.latencia_prom_ms ?? '—'} ms` +
      (det.filter((x) => !x.ok).length ? ` · falló en: ${det.filter((x) => !x.ok).map((x) => '#' + x.id).join(', ')}` : '')]);
  } catch (e) { resumen.pruebas.push([false, 'Evals: ' + e.message]); }

  // 8. Conectar el chat del dashboard al agente compartido (sólo si los evals dan bien)
  if (/^s/i.test(K.CONECTAR_DASHBOARD_AL_AGENTE || 'si')) {
    paso('8 · Chat del dashboard → agente compartido');
    if (pctEvals == null || pctEvals < 60) pendiente(`El chat del dashboard sigue con su agente actual: los evals dieron ${pctEvals ?? 'sin resultado'}% (hace falta 60% o más).`);
    else {
      try {
        const w4 = porNumero(nuestros, 4);
        const w = await api('GET', `/workflows/${w4.id}`);
        if (w.nodes.some((n) => n.type === 'n8n-nodes-base.executeWorkflow')) hecho('El workflow 4 ya usa el agente compartido');
        else {
          const hookN = w.nodes.find((n) => n.type === 'n8n-nodes-base.webhook');
          const resp = w.nodes.find((n) => n.type === 'n8n-nodes-base.respondToWebhook');
          const nota = w.nodes.find((n) => n.type === 'n8n-nodes-base.stickyNote');
          const nuevo = {
            ...w,
            nodes: [
              ...(nota ? [{ ...nota, parameters: { ...nota.parameters, content: '## 4 · Analista (chat del dashboard)\nEl dashboard le manda preguntas a este webhook. El agente es el **workflow 12** (el mismo que usan la voz y los evals).\nLa versión anterior quedó respaldada en n8n/_publicados/.' } }] : []),
              hookN,
              { id: crypto.randomUUID(), name: 'Preparar pregunta', type: 'n8n-nodes-base.code', typeVersion: 2, position: [hookN.position[0] + 240, hookN.position[1]],
                parameters: { jsCode: "const b = $input.first().json.body || {};\nreturn [{ json: { pregunta: String(b.pregunta || ''), historial: b.historial || '', canal: 'dashboard' } }];" } },
              { id: crypto.randomUUID(), name: 'Agente analista (12)', type: 'n8n-nodes-base.executeWorkflow', typeVersion: 1.2, position: [hookN.position[0] + 480, hookN.position[1]],
                parameters: { workflowId: { __rl: true, mode: 'id', value: ids['12_agente_analista'] }, options: { waitForSubWorkflow: true } } },
              { ...resp, position: [hookN.position[0] + 720, hookN.position[1]], parameters: { ...resp.parameters, responseBody: '={{ { respuesta: $json.respuesta } }}' } },
            ],
            connections: {
              [hookN.name]: { main: [[{ node: 'Preparar pregunta', type: 'main', index: 0 }]] },
              'Preparar pregunta': { main: [[{ node: 'Agente analista (12)', type: 'main', index: 0 }]] },
              'Agente analista (12)': { main: [[{ node: resp.name, type: 'main', index: 0 }]] },
            },
          };
          await guardarWf(nuevo, w4.id);
          hecho('El chat del dashboard ahora usa el agente compartido (misma URL de webhook)');
        }
      } catch (e) { pendiente('No pude conectar el workflow 4 al agente compartido: ' + e.message); }
    }
  }

  fs.writeFileSync(path.join(CAPTURAS, 'evidencia_pruebas.json'), JSON.stringify({ fecha: new Date().toISOString(), ...evidencia }, null, 2));
  reporteHtml(evidencia);
}

function reporteHtml(ev) {
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (x) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[x]));
  const filas = resumen.pruebas.map(([ok, t]) => `<tr><td>${ok ? '✅' : '❌'}</td><td>${esc(t)}</td></tr>`).join('');
  const html = `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Pruebas reales · Demo Day</title><style>
  body{font:15px/1.5 system-ui,Segoe UI,sans-serif;max-width:900px;margin:30px auto;padding:0 16px;color:#0b0b0b;background:#f6f6f3}
  .c{background:#fff;border:1px solid #e1e0d9;border-radius:10px;padding:16px;margin:14px 0}td{padding:6px 8px;vertical-align:top}
  pre{white-space:pre-wrap;background:#f2f2ef;padding:10px;border-radius:6px;font-size:13px}h1{font-size:22px}</style></head><body>
  <h1>Pruebas reales de las mejoras del Demo Day</h1><div>${esc(new Date().toLocaleString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires' }))} · ${esc(K.N8N_URL)}</div>
  <div class="c"><table>${filas}</table></div>
  ${ev.voz ? `<div class="c"><h2>Voz</h2><p><b>Transcripción:</b> ${esc(ev.voz.transcripcion)}</p><p><b>Respuesta:</b> ${esc(ev.voz.respuesta)}</p><p>Latencia: ${esc(ev.voz.latencia_ms)} ms · ${ev.voz.con_audio ? '<audio controls src="05_audio_respuesta.mp3"></audio>' : 'sin audio (respondió por texto)'}</p></div>` : ''}
  ${ev.normalizador ? `<div class="c"><h2>Producto ambiguo</h2><pre>${esc(JSON.stringify(ev.normalizador, null, 2))}</pre></div>` : ''}
  ${ev.evals ? `<div class="c"><h2>Evals del analista</h2><pre>${esc(JSON.stringify(ev.evals, null, 2))}</pre></div>` : ''}
  </body></html>`;
  fs.writeFileSync(path.join(CAPTURAS, '00_reporte_pruebas.html'), html);
}

function terminar() {
  log('\n' + c.b('Resumen'));
  log(`  Hecho: ${resumen.hecho.length} pasos`);
  for (const [ok, t] of resumen.pruebas) log(`  ${ok ? c.ok : c.no} ${t}`);
  if (resumen.pendiente.length) { log('\n' + c.b('Te queda a vos:')); for (const t of resumen.pendiente) log('  ' + c.av + ' ' + t); }
  fs.writeFileSync(path.join(AQUI, 'ultimo_resultado.local.json'), JSON.stringify(resumen, null, 2));
  if (!SIMULAR && resumen.pruebas.length) log(`\nEvidencia: docs/capturas/00_reporte_pruebas.html`);
}

main().catch((e) => { log(`\n${c.no} ${e.message}`); terminar(); process.exitCode = 1; });
