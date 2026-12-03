import { PGlite } from '@electric-sql/pglite';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
// Prueba la migración 04 en un Postgres en memoria (PGlite): 01→02→03→04→04 (idempotencia) y los casos de las mejoras.
// Uso: cd tests && npm install && npm run sql
const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'sql');
const db = new PGlite();
const run = async (label, sql) => { try { await db.exec(sql); console.log('OK  ', label); } catch (e) { console.log('FAIL', label, '→', e.message); process.exitCode = 1; } };
await run('roles', `create role anon nologin;`);
for (const f of ['01_esquema.sql', '02_rol_analista.sql', '03_mejoras_v2.sql', '04_mejoras_demo_day.sql', '04_mejoras_demo_day.sql'])
  await run(f, fs.readFileSync(dir + '/' + f, 'utf8'));
const q = async (label, sql) => { try { const r = await db.query(sql); console.log('Q   ', label, JSON.stringify(r.rows).slice(0, 600)); return r.rows; } catch (e) { console.log('QFAIL', label, '→', e.message); process.exitCode = 1; } };
// datos de prueba: 8 días de precios
await run('datos', `
insert into productos (ean, nombre, marca, gramaje_g, normalizado, nombre_corto, segmento, variedad)
  values ('7790310000001','Doritos Queso 77 g','Doritos',77,true,'Doritos Queso 77g','Tortilla','Queso'),
         ('7790310000002','Lays Clasicas 85 g','Lay''s',85,true,'Lay''s Clásicas 85g','Papas','Clásicas');
do $$ declare d int; r text; begin
  for d in 0..8 loop foreach r in array array['coto','carrefour','dia','jumbo'] loop
    insert into precios (fecha, retailer_id, zona_id, ean, nombre_retailer, precio, precio_lista, disponible, gramaje_g, precio_kg)
    values ((now() at time zone 'America/Argentina/Buenos_Aires')::date - d, r, 'web', '7790310000001', 'Doritos Queso 77 g', 1500 + d*10, 1500, true, 77, 19480),
           ((now() at time zone 'America/Argentina/Buenos_Aires')::date - d, r, 'web', '7790310000002', 'Lays Clasicas 85 g', case when r='dia' and d=0 then 3500 else 1800 end, 1800, true, 85, 21000);
  end loop; end loop; end $$;
delete from precios where fecha = (now() at time zone 'America/Argentina/Buenos_Aires')::date and retailer_id = 'jumbo';
insert into corridas (workflow, fecha, filas, detalle) values ('recolector', (now() at time zone 'America/Argentina/Buenos_Aires')::date, 6,
  '{"muestra_errores":[{"url":"https://www.laanonima.com.ar/buscar?q=lays","error":"Request failed with status code 403"}]}');
insert into precios_sugeridos (ean, precio, vigencia_desde) values ('7790310000001', 1300, current_date - 30);`);
await q('chequeo_salud', `select chequeo_salud(null)->'problemas' as p`);
await q('falla 1ra', `select registrar_falla('x','y') a, registrar_falla('x','y') b`);
// normalizador: producto ambiguo (sin segmento ni gramaje) y uno bueno
await run('producto ambiguo', `insert into productos (ean, nombre, marca) values ('7790310000099','Snack Mix Fiesta x unidad', null), ('7790310000003','Doritos Queso 150 g','Doritos');
  insert into precios (fecha, retailer_id, zona_id, ean, nombre_retailer, precio, disponible) values ((now() at time zone 'America/Argentina/Buenos_Aires')::date,'coto','web','7790310000099','Snack Mix Fiesta',999,true);
  select actualizar_productos('[{"ean":"7790310000099","nombre_corto":"Snack Mix Fiesta","segmento":"Otros"},{"ean":"7790310000003","nombre_corto":"Doritos Queso 150g","segmento":"Tortilla","gramaje_g":150}]');`);
await q('productos', `select ean, confianza, estado_revision, motivo_confianza from productos order by ean`);
await q('revision', `select ean, confianza, estado from revision_normalizacion`);
await q('visible en v_precios?', `select count(*) from v_precios where ean = '7790310000099'`);
await q('corregir', `select revisar_producto('7790310000099','corregir','{"marca":"Pehuamar","segmento":"Palitos","gramaje_g":"100"}','test')`);
await q('visible tras corregir', `select count(*) from v_precios where ean = '7790310000099'`);
await run('renormaliza', `update productos set normalizado=false where ean='7790310000099'; select actualizar_productos('[{"ean":"7790310000099","segmento":"Otros"}]');`);
await q('no pisa la correccion', `select marca, segmento, gramaje_g, estado_revision, confianza from productos where ean='7790310000099'`);
await q('alertas excluye pendientes', `select resumen_diario((now() at time zone 'America/Argentina/Buenos_Aires')::date)->'conteo' c`);
await q('revertir', `select revisar_producto('7790310000003','revertir','{}','test')->>'estado_revision' e`);
await q('estado gris/rojo', `select c->>'retailer' r, c->>'estado' e from jsonb_array_elements(estado_sistema()->'cadenas') c`);
await q('problemas', `select p->>'clave' from jsonb_array_elements(chequeo_salud(null)->'problemas') p`);
await q('analista no ve config', `select has_table_privilege('analista_ro','config_sistema','select') cfg, has_table_privilege('analista_ro','precios','insert') ins`);
await q('pendiente json', `select revision_pendiente(1)`);
await q('resumen_diario', `select resumen_diario((now() at time zone 'America/Argentina/Buenos_Aires')::date)->'accionables' a, resumen_diario((now() at time zone 'America/Argentina/Buenos_Aires')::date)->'pendientes_revision' p`);
await q('evals', `select * from evals_generar()`);
await q('registrar_ejecuciones', `select registrar_ejecuciones('[{"execution_id":"1","workflow":"1 · Recolector","inicio":"2026-12-01T10:00:00Z","fin":"2026-12-01T10:02:00Z","estado":"error","nodo_error":"Consultar sitios","error":"timeout"}]')`);
await q('estado_sistema', `select estado_sistema()`);
await q('analista_ro read only', `select rolconfig from pg_roles where rolname='analista_ro'`);
await q('voz', `select registrar_consulta_voz('telegram','12345','cuanto sale doritos','Mil quinientos pesos',2300,true,true) id, (select usuario_hash <> '12345' from consultas_voz limit 1) hasheado`);
await q('estado pendientes', `select estado_sistema()->'pendientes' p, estado_sistema()->'revision_7d' r, estado_sistema()->'consultas_voz_7d' v`);
// Guardrails: la herramienta del agente ejecuta como analista_ro
await q('agente lee', `select consulta_analista('select count(*) as n from v_precios_hoy;') r`);
await q('agente no borra', `select consulta_analista('delete from precios') r`);
await q('agente no encadena', `select consulta_analista('select 1; delete from precios') r`);
await q('agente no escribe vía función', `select consulta_analista($$select revisar_producto('7790310000001','descartar','{}','x')$$) r`);
await q('agente no lee config', `select consulta_analista('select * from config_sistema') r`);
await q('límite 50 filas', `select (consulta_analista('select generate_series(1,500) as x') ->> 'cantidad') as n`);
await q('sigue habiendo precios', `select count(*) from precios`);
