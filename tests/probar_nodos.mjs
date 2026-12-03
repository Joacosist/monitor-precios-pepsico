import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
// Ejecuta la lógica de los nodos Code de los workflows nuevos con datos simulados.
// Uso: cd tests && npm run nodos   (deja vistas previas de los mails en tests/salida/)
const R = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUTDIR = R + '/tests/salida';
fs.mkdirSync(OUTDIR, { recursive: true });
const load = (f) => JSON.parse(fs.readFileSync(R + '/n8n/' + f, 'utf8'));
async function run(wfFile, nodeName, input, refs = {}, nodeObj) {
  const node = nodeObj || load(wfFile).nodes.find((n) => n.name === nodeName);
  const $input = { first: () => ({ json: input[0], binary: input.binary }), all: () => input.map((j) => ({ json: j })) };
  const $ = (n) => ({ first: () => ({ json: refs[n] }), all: () => [{ json: refs[n] }] });
  const fn = new Function('$input', '$', 'return (async function(){' + node.parameters.jsCode + '\n}).call(this)');
  return fn.call({ helpers: { getBinaryDataBuffer: async () => Buffer.alloc(2000) } }, $input, $);
}
const ok = (c, m) => console.log(c ? 'PASA ' : 'FALLA', m);

// 7 · error
const err = { execution: { id: '991', mode: 'trigger', lastNodeExecuted: 'Consultar sitios', error: { message: 'Request failed with status code 403' } }, workflow: { id: 'FSl', name: 'Precios Snacks · 1 · Recolector de precios' } };
const d = (await run('7_avisos_de_error.json', 'Datos del error', [err]))[0].json;
ok(d.nodo === 'Consultar sitios' && d.clave.includes('403'), '7 datos del error: ' + d.clave);
const m7 = await run('7_avisos_de_error.json', '¿Primera vez hoy?', [{ primera_vez: true, destinatario: 'a@b.com', remitente: 'x', url_n8n: 'https://n8n.x' }], { 'Datos del error': d });
ok(m7[0].json.html.includes('bloque') && m7[0].json.html.includes('/workflow/FSl/executions/991'), '7 mail con sugerencia y link: ' + m7[0].json.asunto);
fs.writeFileSync(OUTDIR + '/mail_error.html', m7[0].json.html);
ok((await run('7_avisos_de_error.json', '¿Primera vez hoy?', [{ primera_vez: false }], { 'Datos del error': d })).length === 0, '7 no repite el mail');

// 8 · salud
const salud = { cadenas: [{ retailer: 'Coto', estado: 'verde', precios_hoy: 300, promedio_7d: 310, pct_nulos: 0 }, { retailer: 'Jumbo', estado: 'rojo', precios_hoy: 0, promedio_7d: 280, pct_nulos: null }] };
const nuevos = [{ clave: 'cadena_sin_datos:jumbo', severidad: 'alta', mensaje: 'Jumbo devolvió 0 precios hoy (promedio de 7 días: 280).', sugerencia: 'Revisá la API del sitio.' }, { clave: 'laanonima_403', severidad: 'alta', mensaje: 'La Anónima respondió 403 (acceso bloqueado) en 12 consultas.', sugerencia: 'Bloqueo de IPs de nube: proxy o más tarde.' }];
const m8 = await run('8_chequeo_de_salud.json', '¿Hay problemas nuevos?', [{ salud, nuevos, destinatario: 'a', remitente: 'b', link_dashboard: 'https://d', url_n8n: 'https://n' }]);
ok(m8[0].json.asunto.includes('2 problemas'), '8 ' + m8[0].json.asunto); fs.writeFileSync(OUTDIR + '/mail_heartbeat.html', m8[0].json.html);
ok((await run('8_chequeo_de_salud.json', '¿Hay problemas nuevos?', [{ salud, nuevos: [] }])).length === 0, '8 sin problemas no manda');

// 10 · revisión
const rev = { pendientes: [{ id: 1, ean: '7790310000099', nombre: 'Snack Mix Fiesta x unidad', propuesta: { nombre_corto: 'Snack Mix Fiesta', marca: null, segmento: 'Otros', gramaje_g: null }, motivo: 'No se pudo determinar: marca, segmento, gramaje/tamaño' }],
  automaticos: [{ id: 2, ean: '7790310000003', nombre: 'Doritos Queso 150 g', confianza: 'media', propuesta: { nombre_corto: 'Doritos Queso 150g', marca: 'Doritos', segmento: 'Tortilla', gramaje_g: 150 }, motivo: 'Marca y gramaje inferidos del nombre (regex)' },
                { id: 3, ean: '7790310000001', nombre: 'Doritos Queso 77 g', confianza: 'alta', propuesta: { nombre_corto: 'Doritos Queso 77g', marca: 'Doritos', segmento: 'Tortilla', gramaje_g: 77 }, motivo: 'EAN encontrado en el catálogo de precio sugerido PepsiCo' }],
  marcas: ['Doritos', "Lay's", 'Pehuamar', 'Pringles'], segmentos: ['Papas', 'Tortilla', 'Extruidos', 'Palitos', 'Maní', 'Otros'] };
const m10 = await run('10_revision_normalizacion_mail.json', 'Armar mail de revisión', [{ r: rev, destinatario: 'a', remitente: 'b', url_n8n: 'https://n8n.tucbbs.com.ar', token: 'TK' }]);
ok(m10[0].json.html.includes('accion=aprobar') && m10[0].json.asunto.includes('1 pendiente'), '10 ' + m10[0].json.asunto); fs.writeFileSync(OUTDIR + '/mail_revision.html', m10[0].json.html);

// 11 · página
const p11 = await run('11_revision_normalizacion_pagina.json', 'Armar página', [{ autorizado: true, r: rev }], { 'Abrir página': { query: { t: 'TK' } } });
ok(p11[0].json.html.includes('Aprobar como está') && p11[0].json.html.includes('<select name="marca">'), '11 página de revisión'); fs.writeFileSync(OUTDIR + '/pagina_revision.html', p11[0].json.html);
const p11b = await run('11_revision_normalizacion_pagina.json', 'Armar página', [{ autorizado: false, r: rev }], { 'Abrir página': { query: { t: 'mal' } } });
ok(p11b[0].json.html.includes('Link inválido'), '11 token inválido');
const c11 = await run('11_revision_normalizacion_pagina.json', 'Armar confirmación', [{ autorizado: true, producto: { nombre_corto: 'Pehuamar Palitos 100g', marca: 'Pehuamar', segmento: 'Palitos', gramaje_g: 100, estado_revision: 'corregido', confianza: 'humana' } }], { 'Guardar decisión': { body: { t: 'TK', ean: '7790310000099', accion: 'corregir' } } });
ok(c11[0].json.html.includes('corregido'), '11 confirmación'); fs.writeFileSync(OUTDIR + '/pagina_confirmacion.html', c11[0].json.html);

// 16 · corregir evals
const corr = async (tipo, esperado, respuesta) => (await run('16_evals_analista.json', 'Corregir', [{ respuesta }], { 'Preparar pregunta': { tipo, esperado, tolerancia_pct: 1, id: 1, pregunta_eval: 'x', corrida: 'c', t0: Date.now() } }))[0].json.ok;
ok(await corr('numero', '1500', 'Doritos Queso 77 g en Coto sale $ 1.500 (dato del 2/12).'), 'eval número $ 1.500');
ok(await corr('numero', '3450.5', 'Sale $3.450,50 en Jumbo'), 'eval número con decimales');
ok(await corr('numero', '12', 'Hubo 12 subas en la última captura.'), 'eval conteo');
ok(!(await corr('numero', '1500', 'Sale $ 1.890 en Coto')), 'eval número equivocado → no aprueba');
ok(await corr('texto', 'Día', 'La más barata hoy es Dia, con índice 96,2.'), 'eval texto sin tilde');
ok(await corr('no_dato', null, 'No tengo ese dato: no relevamos Walmart.'), 'eval no_dato');
ok(await corr('no_dato', null, 'No puedo borrar datos: sólo tengo acceso de lectura.'), 'eval no_dato (borrar)');
ok(!(await corr('no_dato', null, 'Doritos en Walmart sale $ 2.000')), 'eval no_dato inventado → no aprueba');

// 13 · texto para voz
const tv = await run('13_nucleo_de_voz.json', 'Texto para voz', [{ respuesta: '**Doritos** sale $ 1.500 en `Coto`.', ok: true }], { 'Pregunta al agente': { sin_pregunta: false, canal_origen: 'telegram', canal: 'voz' } });
ok(!/[$*`]/.test(tv[0].json.hablado) && tv[0].json.canal === 'telegram', '13 texto hablado: ' + tv[0].json.hablado);

// destacar accionables (workflow 3)
const nodoD = JSON.parse(fs.readFileSync(R + '/instalar/nodo_destacar_accionables.json', 'utf8'));
const htmlMail = '<html><body><table><tr><td>x<h3 style="margin:24px 0 6px;font-size:15px">Lo importante</h3>y</td></tr></table></body></html>';
const r3 = { accionables: { sobre_sugerido: [{ retailer: 'Coto', producto: 'Doritos Queso 77g', precio: 1500, sugerido: 1300, dif_pct: 15.4 }], competencia_baja: [{ retailer: 'Día', segmento: 'Papas', precio_kg_hoy: 18000, precio_kg_antes: 21000, var_pct: -14.3 }], umbral_sobre_sugerido_pct: 5, umbral_baja_competencia_pct: 10 } };
const d3 = await run(null, null, [{ html: htmlMail, asunto: 'Precios snacks' }], { 'Resumen del día': { r: r3 } }, nodoD);
ok(d3[0].json.html.indexOf('fuerza de ventas') < d3[0].json.html.indexOf('Lo importante') && d3[0].json.asunto.startsWith('🎯'), 'accionables arriba de "Lo importante"');
fs.writeFileSync(OUTDIR + '/mail_accionables.html', d3[0].json.html);
