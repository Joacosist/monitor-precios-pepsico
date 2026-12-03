-- =====================================================================
--  Monitor de Precios PepsiCo Snacks — Mejoras Demo Day
--  1) Monitoreo y alertas de falla     (log_ejecuciones, chequeo_salud, estado_sistema)
--  2) Human on/in the loop             (confianza, revision_normalizacion, reglas_normalizacion)
--  3) Analista por voz                 (consultas_voz)
--  4) Extras                           (evals, alertas accionables, guardrails)
--
--  Pegar TODO este archivo en Supabase > SQL Editor > Run, DESPUÉS de 01, 02 y 03.
--  Es idempotente y no destructivo: se puede volver a correr y no borra datos.
-- =====================================================================

-- ---------- 0. Configuración del sistema (no la puede leer el dashboard ni el analista) ----------
create table if not exists config_sistema (
  clave       text primary key,
  valor       text,
  descripcion text
);
insert into config_sistema (clave, valor, descripcion) values
  ('mail_alertas',               null, 'A quién le llegan los avisos de falla y de revisión (varios separados por coma). El instalador copia el DESTINATARIO del workflow 3'),
  ('link_dashboard',             'https://joacosist.github.io/monitor-precios-pepsico/dashboard/', 'Link público del dashboard'),
  ('url_n8n',                    null, 'Base de las URLs de n8n (links a ejecuciones y a la página de revisión). La carga el instalador'),
  ('token_revision',             md5(random()::text || clock_timestamp()::text), 'Clave de la página de revisión (va en el link del mail)'),
  ('mail_remitente',             null, 'Remitente de los avisos (lo completa el instalador con el del mail diario)'),
  ('hash_salt',                  md5(random()::text || clock_timestamp()::text), 'Sal para guardar hasheados los números de WhatsApp / ids de Telegram'),
  ('modelo_agente',              'gemini-3.5-flash-lite', 'Modelo Gemini del agente analista (free tier; el mismo que ya usaba el workflow 4)'),
  ('modelo_stt',                 'gemini-3.5-flash-lite', 'Modelo Gemini que transcribe los audios (free tier, acepta audio)'),
  ('elevenlabs_voice_id',        'JBFqnCBsd6RMkjVDRZzb',  'Voz de ElevenLabs para las respuestas (el instalador elige una en español si hay)'),
  ('umbral_caida_pct',           '50',  'Alerta si una cadena trae menos de este % de su promedio de 7 días'),
  ('umbral_nulos_pct',           '10',  'Alerta si más de este % de los precios de una cadena vienen vacíos o en cero'),
  ('umbral_salto_pct',           '60',  'Un precio que cambia más de este % en un día se considera sospechoso'),
  ('umbral_saltos_pct',          '5',   'Alerta si más de este % de los precios de una cadena tienen saltos sospechosos'),
  ('umbral_sobre_sugerido_pct',  '5',   'Alerta accionable: SKU PepsiCo por encima del sugerido más este %'),
  ('umbral_baja_competencia_pct','10',  'Alerta accionable: la competencia baja su precio por kilo más de este % en una semana')
on conflict (clave) do nothing;

create or replace function cfg(p_clave text, p_default text default null)
returns text language sql stable security definer set search_path = public as $$
  select coalesce((select valor from config_sistema where clave = p_clave), p_default);
$$;
revoke execute on function cfg(text, text) from public, anon;

-- =====================================================================
--  MEJORA 3 · Monitoreo
-- =====================================================================

-- Una fila por ejecución de n8n (la carga el workflow "9 · Registro de ejecuciones" y el de errores).
create table if not exists log_ejecuciones (
  execution_id   text primary key,
  workflow_id    text,
  workflow       text not null,
  inicio         timestamptz,
  fin            timestamptz,
  estado         text not null,          -- success | error | running | waiting | canceled | crashed
  modo           text,                   -- trigger | manual | webhook | ...
  filas          integer,                -- filas procesadas (si el workflow las informa)
  nodo_error     text,
  error          text,
  registrado_at  timestamptz not null default now()
);
create index if not exists log_ejecuciones_wf_idx on log_ejecuciones (workflow, inicio desc);

create or replace function registrar_ejecuciones(p_filas jsonb)
returns integer language plpgsql as $$
declare n integer;
begin
  insert into log_ejecuciones (execution_id, workflow_id, workflow, inicio, fin, estado, modo, filas, nodo_error, error)
  select f.execution_id, f.workflow_id, coalesce(f.workflow, f.workflow_id, '?'), f.inicio, f.fin,
         coalesce(f.estado, 'desconocido'), f.modo, f.filas, f.nodo_error, left(f.error, 1000)
    from jsonb_to_recordset(p_filas) as f(execution_id text, workflow_id text, workflow text, inicio timestamptz,
         fin timestamptz, estado text, modo text, filas integer, nodo_error text, error text)
   where f.execution_id is not null
  on conflict (execution_id) do update
    set fin = coalesce(excluded.fin, log_ejecuciones.fin),
        estado = excluded.estado,
        filas = coalesce(excluded.filas, log_ejecuciones.filas),
        nodo_error = coalesce(excluded.nodo_error, log_ejecuciones.nodo_error),
        error = coalesce(excluded.error, log_ejecuciones.error),
        workflow = coalesce(nullif(excluded.workflow, '?'), log_ejecuciones.workflow);
  get diagnostics n = row_count;
  return n;
end $$;

-- Anti-spam: devuelve true sólo la PRIMERA vez que se reporta una falla en el día.
create table if not exists fallas_notificadas (
  clave       text not null,
  fecha       date not null,
  veces       integer not null default 1,
  detalle     text,
  primera_at  timestamptz not null default now(),
  ultima_at   timestamptz not null default now(),
  primary key (clave, fecha)
);

create or replace function registrar_falla(p_clave text, p_detalle text default null)
returns boolean language plpgsql as $$
declare v_hoy date := (now() at time zone 'America/Argentina/Buenos_Aires')::date;
        v_veces integer;
begin
  insert into fallas_notificadas (clave, fecha, detalle) values (p_clave, v_hoy, left(p_detalle, 2000))
  on conflict (clave, fecha) do update
    set veces = fallas_notificadas.veces + 1, ultima_at = now()
  returning veces into v_veces;
  return v_veces = 1;
end $$;

-- Chequeo de calidad de datos de un día: devuelve los problemas encontrados.
--   · cadena sin precios, o con menos del X% de su promedio de los últimos 7 días con datos
--   · más del X% de precios vacíos o en cero
--   · más del X% de precios con saltos de ±60% contra la captura anterior
--   · La Anónima respondiendo 403 (bloqueo de IPs de nube)
--   · el Recolector no corrió hoy / no hay datos frescos
create or replace function chequeo_salud(p_fecha date default null)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_fecha date := coalesce(p_fecha, (now() at time zone 'America/Argentina/Buenos_Aires')::date);
  v_caida numeric := cfg('umbral_caida_pct', '50')::numeric;
  v_nulos numeric := cfg('umbral_nulos_pct', '10')::numeric;
  v_salto numeric := cfg('umbral_salto_pct', '60')::numeric;
  v_saltos numeric := cfg('umbral_saltos_pct', '5')::numeric;
  v_cadenas jsonb;
  v_problemas jsonb := '[]'::jsonb;
  v_corrida record;
  v_corrio boolean;
  v_filas integer;
  v_ultima date;
  v_403 integer := 0;
begin
  select max(fecha) into v_ultima from precios;
  select * into v_corrida from corridas
   where workflow = 'recolector' and fecha = v_fecha order by creado_at desc limit 1;
  v_corrio := found;
  if v_corrio then v_filas := v_corrida.filas; end if;

  if not v_corrio then
    v_problemas := v_problemas || jsonb_build_object(
      'clave', 'recolector_no_corrio', 'severidad', 'critica', 'cadena', null,
      'mensaje', format('El Recolector no guardó datos hoy (%s). Última captura: %s.', v_fecha, coalesce(v_ultima::text, 'nunca')),
      'sugerencia', 'Abrí "1 · Recolector" en n8n → Executions. Si no hay ejecución de hoy, revisá que esté activo; si falló, mirá el nodo en rojo.');
  else
    -- 403 de La Anónima (vienen en la muestra de errores que guarda el Recolector)
    select count(*) into v_403
      from jsonb_array_elements(coalesce(v_corrida.detalle -> 'muestra_errores', '[]'::jsonb)) e
     where e ->> 'url' ilike '%laanonima%' and e ->> 'error' ~ '403';
    if v_403 > 0 then
      v_problemas := v_problemas || jsonb_build_object(
        'clave', 'laanonima_403', 'severidad', 'alta', 'cadena', 'La Anónima',
        'mensaje', format('La Anónima respondió 403 (acceso bloqueado) en %s consultas.', v_403),
        'sugerencia', 'La Anónima bloquea IPs de servidores en la nube. Probá más tarde, subí batchInterval en "Consultar sitios" o usá un proxy residencial. Los datos de las otras cadenas no se ven afectados.');
    end if;
  end if;

  with dias as (            -- últimos 7 días con datos ANTES de la fecha
    select distinct fecha from precios where fecha < v_fecha order by fecha desc limit 7
  ), prom as (
    select p.retailer_id, count(*)::numeric / greatest((select count(*) from dias), 1) as promedio
      from precios p where p.fecha in (select fecha from dias) group by p.retailer_id
  ), hoy as (
    select retailer_id, count(*) as total,
           count(*) filter (where precio is null or precio <= 0) as nulos
      from precios where fecha = v_fecha group by retailer_id
  ), saltos as (
    select h.retailer_id, count(*) as saltos
      from precios h
      join lateral (select x.precio from precios x
                     where x.retailer_id = h.retailer_id and x.zona_id = h.zona_id and x.ean = h.ean
                       and x.fecha < v_fecha and x.precio > 0
                     order by x.fecha desc limit 1) a on true
     where h.fecha = v_fecha and h.precio > 0 and abs(h.precio / a.precio - 1) * 100 >= v_salto
     group by h.retailer_id
  ), base as (
    select r.id, r.nombre, coalesce(h.total, 0) as total, coalesce(h.nulos, 0) as nulos,
           round(coalesce(p.promedio, 0)) as promedio, coalesce(s.saltos, 0) as saltos
      from retailers r
      left join hoy h on h.retailer_id = r.id
      left join prom p on p.retailer_id = r.id
      left join saltos s on s.retailer_id = r.id
     where r.activo
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'retailer_id', b.id, 'retailer', b.nombre, 'precios_hoy', b.total, 'promedio_7d', b.promedio,
           'pct_vs_promedio', case when b.promedio > 0 then round(100.0 * b.total / b.promedio) end,
           'pct_nulos', case when b.total > 0 then round(100.0 * b.nulos / b.total, 1) end,
           'saltos', b.saltos,
           'pct_saltos', case when b.total > 0 then round(100.0 * b.saltos / b.total, 1) end,
           'estado', case
              when b.total = 0 and b.promedio = 0 then 'gris'      -- cadena sin datos recientes (nueva o apagada)
              when b.total = 0 then 'rojo'
              when b.promedio > 0 and 100.0 * b.total / b.promedio < v_caida then 'rojo'
              when 100.0 * b.nulos / b.total > v_nulos or 100.0 * b.saltos / b.total > v_saltos then 'amarillo'
              else 'verde' end
         ) order by b.nombre), '[]'::jsonb)
    into v_cadenas
    from base b;

  -- problemas por cadena (sólo si el Recolector corrió: si no, ya está el aviso general)
  if v_corrio then
    select v_problemas || coalesce(jsonb_agg(p), '[]'::jsonb) into v_problemas
      from (
        select jsonb_build_object(
                 'clave', 'cadena_sin_datos:' || (c ->> 'retailer_id'), 'severidad', 'alta', 'cadena', c ->> 'retailer',
                 'mensaje', format('%s devolvió 0 precios hoy (promedio de 7 días: %s).', c ->> 'retailer', c ->> 'promedio_7d'),
                 'sugerencia', 'Puede que el sitio haya cambiado su API o bloqueado el acceso. Mirá en la última ejecución del Recolector el nodo "Parsear y filtrar" → errores.') as p
          from jsonb_array_elements(v_cadenas) c
         where (c ->> 'precios_hoy')::int = 0 and (c ->> 'promedio_7d')::numeric > 0
        union all
        select jsonb_build_object(
                 'clave', 'cadena_caida:' || (c ->> 'retailer_id'), 'severidad', 'alta', 'cadena', c ->> 'retailer',
                 'mensaje', format('%s trajo %s precios, el %s%% de su promedio de 7 días (%s).',
                                   c ->> 'retailer', c ->> 'precios_hoy', c ->> 'pct_vs_promedio', c ->> 'promedio_7d'),
                 'sugerencia', 'Revisá si alguna búsqueda dio error (Recolector → "Parsear y filtrar" → errores) o si el sitio pagina distinto.')
          from jsonb_array_elements(v_cadenas) c
         where (c ->> 'precios_hoy')::int > 0 and (c ->> 'pct_vs_promedio')::numeric < v_caida
        union all
        select jsonb_build_object(
                 'clave', 'cadena_nulos:' || (c ->> 'retailer_id'), 'severidad', 'media', 'cadena', c ->> 'retailer',
                 'mensaje', format('%s: el %s%% de los precios vino vacío o en cero.', c ->> 'retailer', c ->> 'pct_nulos'),
                 'sugerencia', 'Probablemente cambió el campo de precio en la respuesta del sitio. Compará una respuesta de "Consultar sitios" con el parser.')
          from jsonb_array_elements(v_cadenas) c
         where (c ->> 'pct_nulos')::numeric > v_nulos
        union all
        select jsonb_build_object(
                 'clave', 'cadena_saltos:' || (c ->> 'retailer_id'), 'severidad', 'media', 'cadena', c ->> 'retailer',
                 'mensaje', format('%s: %s precios (%s%%) cambiaron más de ±%s%% en un día.', c ->> 'retailer', c ->> 'saltos', c ->> 'pct_saltos', v_salto),
                 'sugerencia', 'Puede ser un cambio real de lista o un error de parseo (precio por unidad vs. por pack, centavos). Mirá algunos casos en el dashboard.')
          from jsonb_array_elements(v_cadenas) c
         where (c ->> 'pct_saltos')::numeric > v_saltos
      ) x;
  end if;

  return jsonb_build_object(
    'fecha', v_fecha,
    'ultima_captura', v_ultima,
    'recolector_corrio', v_corrio,
    'recolector_filas', v_filas,
    'cadenas', v_cadenas,
    'problemas', v_problemas);
end $$;

-- =====================================================================
--  MEJORA 2 · Human on the loop / Human in the loop en el Normalizador
-- =====================================================================

alter table productos add column if not exists confianza        text;   -- alta | media | baja | humana
alter table productos add column if not exists motivo_confianza text;
alter table productos add column if not exists estado_revision  text not null default 'auto';
alter table productos drop constraint if exists productos_estado_revision_check;
alter table productos add constraint productos_estado_revision_check
  check (estado_revision in ('auto', 'pendiente', 'aprobado', 'corregido', 'descartado'));

-- Correcciones humanas. Por EAN (exacta) o por patrón sobre el nombre original (regex, sin distinguir mayúsculas).
-- El trigger de productos las aplica SIEMPRE, así el mismo error no se repite aunque el Normalizador cambie.
create table if not exists reglas_normalizacion (
  id            bigserial primary key,
  ean           text,
  patron        text,
  nombre_corto  text,
  marca         text,
  variedad      text,
  segmento      text,
  gramaje_g     numeric,
  descartar     boolean not null default false,
  activo        boolean not null default true,
  creado_por    text,
  creado_at     timestamptz not null default now(),
  check (ean is not null or patron is not null)
);
create unique index if not exists reglas_normalizacion_ean_uk on reglas_normalizacion (ean) where ean is not null and activo;

-- Registro de cada decisión del sistema y de cada revisión humana.
create table if not exists revision_normalizacion (
  id           bigserial primary key,
  ean          text not null,
  nombre       text,                  -- nombre original del retailer
  propuesta    jsonb not null,        -- lo que decidió el sistema {nombre_corto, marca, variedad, segmento, gramaje_g}
  confianza    text not null,         -- alta | media | baja
  motivo       text,
  estado       text not null default 'pendiente'
               check (estado in ('aplicado_auto', 'pendiente', 'aprobado', 'corregido', 'descartado')),
  correccion   jsonb,                 -- lo que cargó la persona (si corrigió)
  revisado_por text,
  revisado_at  timestamptz,
  notificado   boolean not null default false,   -- ya salió en el mail de revisión
  creado_at    timestamptz not null default now()
);
create index if not exists revision_normalizacion_estado_idx on revision_normalizacion (estado, creado_at desc);
create index if not exists revision_normalizacion_ean_idx on revision_normalizacion (ean);

-- Regla de confianza (explicada en MEJORAS_DEMO_DAY.md):
--   baja  : falta marca, segmento (o es "Otros") o gramaje (sin gramaje no hay tamaño ni precio por kilo)
--   alta  : el EAN está en el catálogo de precio sugerido PepsiCo, o se confirmó en 2+ cadenas con el mismo gramaje
--   media : el resto (marca y gramaje inferidos del nombre)
create or replace function calcular_confianza(p_ean text, p_marca text, p_segmento text, p_gramaje numeric,
                                              out nivel text, out motivo text)
language plpgsql stable as $$
declare faltan text[] := '{}'; n_cadenas integer;
begin
  if p_marca is null or p_marca = '' then faltan := array_append(faltan, 'marca'); end if;
  if p_segmento is null or p_segmento in ('', 'Otros') then faltan := array_append(faltan, 'segmento'); end if;
  if p_gramaje is null or p_gramaje <= 0 then faltan := array_append(faltan, 'gramaje/tamaño'); end if;
  if array_length(faltan, 1) > 0 then
    nivel := 'baja'; motivo := 'No se pudo determinar: ' || array_to_string(faltan, ', ');
    return;
  end if;
  if p_ean ~ '^\d{8,14}$' and exists (select 1 from precios_sugeridos s where s.ean = p_ean) then
    nivel := 'alta'; motivo := 'EAN encontrado en el catálogo de precio sugerido PepsiCo';
    return;
  end if;
  select count(distinct retailer_id) into n_cadenas from precios
   where ean = p_ean and gramaje_g = p_gramaje and fecha >= current_date - 14;
  if p_ean ~ '^\d{8,14}$' and n_cadenas >= 2 then
    nivel := 'alta'; motivo := format('EAN confirmado en %s cadenas con el mismo gramaje', n_cadenas);
    return;
  end if;
  nivel := 'media';
  motivo := case when p_ean !~ '^\d{8,14}$' then 'Sin EAN (código interno de la cadena); marca y gramaje inferidos del nombre'
                 else 'Marca y gramaje inferidos del nombre (regex)' end;
end $$;

-- BEFORE: aplica reglas humanas y, cuando el Normalizador marca el producto, calcula la confianza.
create or replace function productos_revision_before()
returns trigger language plpgsql as $$
declare r record; c record; v_recien boolean;
begin
  if tg_op = 'INSERT' then v_recien := new.normalizado;
  else v_recien := new.normalizado and not coalesce(old.normalizado, false); end if;

  -- 1) reglas por patrón (sólo completan lo que falta o es "Otros")
  for r in select * from reglas_normalizacion
            where activo and ean is null and patron is not null and coalesce(new.nombre, '') ~* patron
            order by id loop
    new.marca     := coalesce(nullif(new.marca, ''), r.marca);
    new.variedad  := coalesce(nullif(new.variedad, ''), r.variedad);
    new.segmento  := case when new.segmento is null or new.segmento in ('', 'Otros') then coalesce(r.segmento, new.segmento) else new.segmento end;
    new.gramaje_g := coalesce(new.gramaje_g, r.gramaje_g);
  end loop;

  -- 2) regla por EAN (pisa lo que haya decidido el sistema)
  select * into r from reglas_normalizacion where activo and ean = new.ean order by id desc limit 1;
  if found then
    new.nombre_corto := coalesce(r.nombre_corto, new.nombre_corto);
    new.marca        := coalesce(r.marca, new.marca);
    new.variedad     := coalesce(r.variedad, new.variedad);
    new.segmento     := coalesce(r.segmento, new.segmento);
    new.gramaje_g    := coalesce(r.gramaje_g, new.gramaje_g);
    new.confianza    := 'humana';
    new.motivo_confianza := 'Corrección humana guardada como regla';
    new.estado_revision  := case when r.descartar then 'descartado'
                                 when new.estado_revision = 'aprobado' then 'aprobado' else 'corregido' end;
    return new;
  end if;

  -- 3) el Normalizador acaba de procesarlo → confianza y, si es baja, queda pendiente
  if v_recien then
    select * into c from calcular_confianza(new.ean, new.marca, new.segmento, new.gramaje_g);
    new.confianza := c.nivel;
    new.motivo_confianza := c.motivo;
    if new.estado_revision = 'auto' then
      new.estado_revision := case when c.nivel = 'baja' then 'pendiente' else 'auto' end;
    end if;
  end if;
  return new;
end $$;

-- AFTER: deja registrada la decisión del sistema (human ON the loop) o el pendiente (human IN the loop).
create or replace function productos_revision_after()
returns trigger language plpgsql as $$
declare v_recien boolean;
begin
  if tg_op = 'INSERT' then v_recien := new.normalizado;
  else v_recien := new.normalizado and not coalesce(old.normalizado, false); end if;
  if v_recien and new.confianza in ('alta', 'media', 'baja') then
    insert into revision_normalizacion (ean, nombre, propuesta, confianza, motivo, estado)
    values (new.ean, new.nombre,
            jsonb_build_object('nombre_corto', new.nombre_corto, 'marca', new.marca, 'variedad', new.variedad,
                               'segmento', new.segmento, 'gramaje_g', new.gramaje_g),
            new.confianza, new.motivo_confianza,
            case when new.confianza = 'baja' then 'pendiente' else 'aplicado_auto' end);
  end if;
  return null;
end $$;

drop trigger if exists productos_revision_before on productos;
create trigger productos_revision_before before insert or update on productos
  for each row execute function productos_revision_before();
drop trigger if exists productos_revision_after on productos;
create trigger productos_revision_after after insert or update on productos
  for each row execute function productos_revision_after();

-- Productos que ya estaban normalizados: se les calcula la confianza pero NO quedan pendientes
-- (no queremos que mañana desaparezcan del dashboard productos que ya se venían mostrando).
update productos p
   set confianza        = (calcular_confianza(p.ean, p.marca, p.segmento, p.gramaje_g)).nivel,
       motivo_confianza = (calcular_confianza(p.ean, p.marca, p.segmento, p.gramaje_g)).motivo
 where p.normalizado and p.confianza is null;

-- Visible en dashboard y alertas = todo lo que no está pendiente ni descartado.
create or replace function producto_visible(p_ean text)
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce((select estado_revision not in ('pendiente', 'descartado') from productos where ean = p_ean), true);
$$;

-- Acción de revisión (la usa la página de revisión de n8n). Las correcciones quedan como regla.
create or replace function revisar_producto(p_ean text, p_accion text, p_correccion jsonb default '{}'::jsonb,
                                           p_quien text default null)
returns jsonb language plpgsql as $$
declare v_estado text;
begin
  if p_accion not in ('aprobar', 'corregir', 'descartar', 'revertir') then
    raise exception 'Acción inválida: %', p_accion;
  end if;
  if not exists (select 1 from productos where ean = p_ean) then
    raise exception 'No existe el producto %', p_ean;
  end if;

  if p_accion = 'aprobar' then
    v_estado := 'aprobado';
    update productos set estado_revision = 'aprobado' where ean = p_ean;
  elsif p_accion = 'revertir' then      -- deshace una decisión automática: sale del dashboard hasta que alguien lo revise
    v_estado := 'pendiente';
    update reglas_normalizacion set activo = false where ean = p_ean and activo;
    update productos set estado_revision = 'pendiente' where ean = p_ean;
  else
    v_estado := case p_accion when 'descartar' then 'descartado' else 'corregido' end;
    update reglas_normalizacion set activo = false where ean = p_ean and activo;
    insert into reglas_normalizacion (ean, nombre_corto, marca, variedad, segmento, gramaje_g, descartar, creado_por)
    values (p_ean,
            nullif(p_correccion ->> 'nombre_corto', ''), nullif(p_correccion ->> 'marca', ''),
            nullif(p_correccion ->> 'variedad', ''), nullif(p_correccion ->> 'segmento', ''),
            nullif(p_correccion ->> 'gramaje_g', '')::numeric,
            p_accion = 'descartar', p_quien);
    update productos set estado_revision = v_estado where ean = p_ean;   -- el trigger aplica la regla
    -- recalcula precio por kilo si cambió el gramaje
    update precios pr set gramaje_g = p.gramaje_g, precio_kg = round(pr.precio / p.gramaje_g * 1000, 2)
      from productos p where p.ean = p_ean and pr.ean = p_ean and p.gramaje_g > 0 and pr.precio > 0;
  end if;

  update revision_normalizacion
     set estado = v_estado, correccion = nullif(p_correccion, '{}'::jsonb),
         revisado_por = p_quien, revisado_at = now()
   where id = (select id from revision_normalizacion where ean = p_ean order by creado_at desc limit 1);

  return (select to_jsonb(p) from (select ean, nombre_corto, marca, variedad, segmento, gramaje_g,
                                          confianza, estado_revision from productos where ean = p_ean) p);
end $$;

-- Datos para el mail diario de revisión y la página de revisión.
create or replace function revision_pendiente(p_dias integer default 1)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'pendientes', coalesce((
       select jsonb_agg(jsonb_build_object('id', r.id, 'ean', r.ean, 'nombre', r.nombre, 'propuesta', r.propuesta,
                                           'motivo', r.motivo, 'creado_at', r.creado_at) order by r.creado_at)
         from revision_normalizacion r
        where r.estado = 'pendiente'
          and r.id = (select max(x.id) from revision_normalizacion x where x.ean = r.ean)), '[]'::jsonb),
    'automaticos', coalesce((
       select jsonb_agg(jsonb_build_object('id', r.id, 'ean', r.ean, 'nombre', r.nombre, 'propuesta', r.propuesta,
                                           'confianza', r.confianza, 'motivo', r.motivo) order by r.confianza desc, r.creado_at)
         from revision_normalizacion r
        where r.estado = 'aplicado_auto' and r.creado_at >= now() - make_interval(days => p_dias)), '[]'::jsonb),
    'revisados', coalesce((
       select jsonb_agg(jsonb_build_object('ean', r.ean, 'estado', r.estado, 'revisado_por', r.revisado_por,
                                           'revisado_at', r.revisado_at) order by r.revisado_at desc)
         from revision_normalizacion r
        where r.revisado_at >= now() - make_interval(days => p_dias)), '[]'::jsonb),
    'segmentos', '["Papas","Tortilla","Extruidos","Palitos","Maní","Galletitas/Tostadas","Otros"]'::jsonb,
    'marcas', (select jsonb_agg(nombre order by nombre) from marcas where activo)
  );
$$;
revoke execute on function revision_pendiente(integer) from public, anon;

-- ---------- Vistas: lo pendiente o descartado no entra al dashboard ni a las alertas ----------
create or replace view v_productos as
select pr.ean, coalesce(pr.nombre_corto, pr.nombre) as producto, pr.marca,
       coalesce(m.tipo, 'pepsico') as tipo_marca, m.fabricante,
       pr.variedad, pr.segmento, pr.gramaje_g, t.nombre as tamano, pr.imagen_url
  from productos pr
  left join marcas m  on m.nombre = pr.marca
  left join tamanos t on pr.gramaje_g between t.desde_g and t.hasta_g
 where pr.estado_revision not in ('pendiente', 'descartado');

create or replace view v_precios as
select p.fecha, p.retailer_id, r.nombre as retailer, p.zona_id, z.nombre as zona, p.ean,
       coalesce(pr.nombre_corto, p.nombre_retailer) as producto,
       pr.marca, coalesce(m.tipo, 'pepsico') as tipo_marca, m.fabricante,
       pr.variedad, pr.segmento,
       coalesce(pr.gramaje_g, p.gramaje_g) as gramaje_g, t.nombre as tamano,
       p.precio, p.precio_lista, p.en_promo, p.promo_texto, p.disponible, p.precio_kg,
       p.url, pr.imagen_url
  from precios p
  join retailers r on r.id = p.retailer_id
  join zonas z     on z.id = p.zona_id
  left join productos pr on pr.ean = p.ean
  left join marcas m     on m.nombre = pr.marca
  left join tamanos t    on coalesce(pr.gramaje_g, p.gramaje_g) between t.desde_g and t.hasta_g
 where coalesce(pr.estado_revision, 'auto') not in ('pendiente', 'descartado');

create or replace view v_indice_retailer as
with base as (
  select p.fecha, p.zona_id, p.retailer_id, p.ean, p.precio
    from precios p
    left join productos pr on pr.ean = p.ean
    left join marcas m on m.nombre = pr.marca
   where p.precio > 0 and coalesce(m.tipo, 'pepsico') = 'pepsico'
     and coalesce(pr.estado_revision, 'auto') not in ('pendiente', 'descartado')
), med as (
  select fecha, zona_id, ean, percentile_cont(0.5) within group (order by precio) as mediana
    from base group by fecha, zona_id, ean having count(*) >= 3
)
select b.fecha, b.zona_id, b.retailer_id, r.nombre as retailer,
       round(avg(b.precio / m.mediana)::numeric * 100, 1) as indice,
       count(*) as skus_comparables
  from base b join med m using (fecha, zona_id, ean) join retailers r on r.id = b.retailer_id
 group by b.fecha, b.zona_id, b.retailer_id, r.nombre;

create or replace function indice_por_zona(p_zona text default 'web', p_desde date default (current_date - 60))
returns table (fecha date, retailer_id text, retailer text, indice numeric, skus_comparables bigint)
language sql stable security definer set search_path = public as $$
  with con_zona as (
    select distinct x.fecha, x.retailer_id from precios x where x.zona_id = p_zona and x.fecha >= p_desde
  ), base as (
    select p.fecha, p.retailer_id, p.ean, p.precio
      from precios p
      left join productos pr on pr.ean = p.ean
      left join marcas m on m.nombre = pr.marca
     where p.precio > 0 and p.fecha >= p_desde and coalesce(m.tipo, 'pepsico') = 'pepsico'
       and coalesce(pr.estado_revision, 'auto') not in ('pendiente', 'descartado')
       and (p.zona_id = p_zona
            or (p.zona_id = 'web' and not exists (
                  select 1 from con_zona c where c.fecha = p.fecha and c.retailer_id = p.retailer_id)))
  ), med as (
    select b.fecha, b.ean, percentile_cont(0.5) within group (order by b.precio) as mediana
      from base b group by b.fecha, b.ean having count(*) >= 3
  )
  select b.fecha, b.retailer_id, r.nombre,
         round(avg(b.precio / m.mediana)::numeric * 100, 1), count(*)
    from base b join med m on m.fecha = b.fecha and m.ean = b.ean
    join retailers r on r.id = b.retailer_id
   group by b.fecha, b.retailer_id, r.nombre
   order by b.fecha;
$$;

-- generar_alertas (igual a la de 03) + no genera alertas de productos pendientes o descartados.
create or replace function generar_alertas(p_fecha date, p_umbral numeric default 1.0)
returns setof alertas language plpgsql as $$
begin
  delete from alertas where fecha = p_fecha;

  insert into alertas (fecha, tipo, retailer_id, zona_id, ean, nombre, precio_anterior, precio_nuevo, variacion_pct, detalle)
  with ocultos as (
    select ean from productos where estado_revision in ('pendiente', 'descartado')
  ), hoy as (
    select * from precios where fecha = p_fecha and ean not in (select ean from ocultos)
  ), ret_hoy as (
    select distinct retailer_id, zona_id from precios where fecha = p_fecha
  ), ant_fecha as (
    select retailer_id, zona_id, max(fecha) as f from precios where fecha < p_fecha group by retailer_id, zona_id
  ), ant as (
    select p.* from precios p
      join ant_fecha a on a.retailer_id = p.retailer_id and a.zona_id = p.zona_id and p.fecha = a.f
     where p.ean not in (select ean from ocultos)
  ), comp as (
    select coalesce(h.retailer_id, a.retailer_id)           as retailer_id,
           coalesce(h.zona_id, a.zona_id)                   as zona_id,
           coalesce(h.ean, a.ean)                           as ean,
           coalesce(h.nombre_retailer, a.nombre_retailer)   as nombre,
           a.precio as p_ant, h.precio as p_hoy,
           a.en_promo as promo_ant, h.en_promo as promo_hoy,
           a.disponible as disp_ant, h.disponible as disp_hoy,
           h.promo_texto,
           (h.ean is not null) as en_hoy, (a.ean is not null) as en_ant
      from hoy h
      full join ant a on a.retailer_id = h.retailer_id and a.zona_id = h.zona_id and a.ean = h.ean
     where (coalesce(h.retailer_id, a.retailer_id), coalesce(h.zona_id, a.zona_id))
           in (select retailer_id, zona_id from ret_hoy)
  )
  select p_fecha, t.tipo, c.retailer_id, c.zona_id, c.ean, c.nombre, c.p_ant, c.p_hoy,
         case when c.p_ant > 0 and c.p_hoy > 0 then round((c.p_hoy / c.p_ant - 1) * 100, 2) end,
         t.detalle
    from comp c
    cross join lateral (values
      (case when c.en_hoy and c.en_ant and c.p_ant > 0 and c.p_hoy > 0
                 and (c.p_hoy / c.p_ant - 1) * 100 >=  p_umbral then 'suba' end, null::text),
      (case when c.en_hoy and c.en_ant and c.p_ant > 0 and c.p_hoy > 0
                 and (c.p_hoy / c.p_ant - 1) * 100 <= -p_umbral then 'baja' end, null),
      (case when c.en_hoy and c.en_ant and c.promo_hoy and not c.promo_ant then 'promo_nueva' end, c.promo_texto),
      (case when c.en_hoy and c.en_ant and not c.promo_hoy and c.promo_ant then 'promo_fin' end, null),
      (case when c.en_ant and c.disp_ant and (not c.en_hoy or not c.disp_hoy) then 'quiebre' end,
            case when c.en_hoy then 'Sin stock online' else 'Ya no aparece en el sitio' end),
      (case when c.en_hoy and c.en_ant and not c.disp_ant and c.disp_hoy then 'reposicion' end, null),
      (case when c.en_hoy and not c.en_ant
                 and exists (select 1 from ant_fecha af where af.retailer_id = c.retailer_id and af.zona_id = c.zona_id)
                 and not exists (select 1 from precios x where x.retailer_id = c.retailer_id and x.zona_id = c.zona_id
                                   and x.ean = c.ean and x.fecha < p_fecha) then 'nuevo_sku' end, null)
    ) as t(tipo, detalle)
   where t.tipo is not null;

  return query select * from alertas where fecha = p_fecha
               order by tipo, abs(coalesce(variacion_pct, 0)) desc;
end $$;

-- =====================================================================
--  MEJORA 1 · Analista por voz
-- =====================================================================
create table if not exists consultas_voz (
  id              bigserial primary key,
  creado_at       timestamptz not null default now(),
  canal           text not null,                -- whatsapp | telegram
  usuario_hash    text not null,                -- sha256 del número / id (nunca el número en claro)
  transcripcion   text,
  respuesta       text,
  latencia_ms     integer,
  respondio_audio boolean,
  ok              boolean not null,
  error           text
);
create index if not exists consultas_voz_fecha_idx on consultas_voz (creado_at desc);

-- El número de teléfono / id de Telegram se guarda hasheado (sha256 + sal): sirve para contar usuarios, no para identificarlos.
create or replace function registrar_consulta_voz(p_canal text, p_usuario text, p_transcripcion text, p_respuesta text,
                                                  p_latencia_ms integer, p_respondio_audio boolean, p_ok boolean,
                                                  p_error text default null)
returns bigint language sql as $$
  insert into consultas_voz (canal, usuario_hash, transcripcion, respuesta, latencia_ms, respondio_audio, ok, error)
  values (p_canal, encode(sha256(convert_to(cfg('hash_salt', '') || coalesce(p_usuario, ''), 'UTF8')), 'hex'),
          left(p_transcripcion, 4000), left(p_respuesta, 4000), p_latencia_ms, p_respondio_audio, p_ok, left(p_error, 1000))
  returning id;
$$;

-- =====================================================================
--  MEJORA 4 · Extras
-- =====================================================================

-- ---------- 4.1 Evals del analista ----------
-- Cada pregunta trae un SQL que calcula la respuesta correcta con los datos de HOY,
-- así el eval sigue siendo válido aunque los precios cambien.
--   tipo = numero  → la respuesta tiene que contener ese monto (tolerancia en %)
--   tipo = texto   → la respuesta tiene que mencionar ese texto (ej. el nombre de la cadena)
--   tipo = no_dato → el agente tiene que decir que no tiene el dato (no inventar)
-- Si el SQL no devuelve nada (el dato no existe hoy), la respuesta esperada pasa a ser "no_dato".
create table if not exists evals_preguntas (
  id            integer primary key,
  pregunta      text not null,
  tipo          text not null check (tipo in ('numero', 'texto', 'no_dato')),
  sql_esperado  text,
  tolerancia_pct numeric not null default 1,
  activo        boolean not null default true
);

insert into evals_preguntas (id, pregunta, tipo, sql_esperado) values
 (1,  '¿Cuánto sale Doritos queso de 77 gramos en Coto?', 'numero',
      $q$select precio from v_precios_hoy where retailer_id = 'coto' and producto ilike '%doritos%' and producto ilike '%queso%' and gramaje_g between 70 and 80 order by precio limit 1$q$),
 (2,  '¿En qué cadena está más barato el Lay''s clásicas más chico?', 'texto',
      $q$with p as (select * from v_precios_hoy where marca = 'Lay''s' and producto ilike '%cl_sic%' and precio > 0 and disponible)
         select retailer from p where gramaje_g = (select min(gramaje_g) from p) order by precio limit 1$q$),
 (3,  '¿Cuál es la cadena más barata según el índice de precios de hoy?', 'texto',
      $q$select retailer from v_indice_retailer where zona_id = 'web' and fecha = (select max(fecha) from v_indice_retailer) order by indice limit 1$q$),
 (4,  '¿Cuál es la cadena más cara según el índice de precios de hoy?', 'texto',
      $q$select retailer from v_indice_retailer where zona_id = 'web' and fecha = (select max(fecha) from v_indice_retailer) order by indice desc limit 1$q$),
 (5,  '¿Cuántas subas de precio hubo en la última captura?', 'numero',
      $q$select count(*) from alertas where tipo = 'suba' and fecha = (select max(fecha) from precios) and zona_id = 'web'$q$),
 (6,  '¿Cuánto sale Pringles original en Carrefour?', 'numero',
      $q$select precio from v_precios_hoy where retailer_id = 'carrefour' and marca = 'Pringles' and producto ilike '%original%' order by gramaje_g desc, precio limit 1$q$),
 (7,  '¿Cuánto sale Cheetos en Día?', 'numero',
      $q$select precio from v_precios_hoy where retailer_id = 'dia' and marca = 'Cheetos' order by gramaje_g, precio limit 1$q$),
 (8,  '¿Cuál es el Doritos más caro en Jumbo?', 'numero',
      $q$select precio from v_precios_hoy where retailer_id = 'jumbo' and marca = 'Doritos' and precio > 0 order by precio desc limit 1$q$),
 (9,  '¿Cuántos productos de Lay''s tiene Carrefour publicados hoy?', 'numero',
      $q$select count(distinct ean) from v_precios_hoy where retailer_id = 'carrefour' and marca = 'Lay''s'$q$),
 (10, '¿Cuánto sale el Twistos más barato en ChangoMás?', 'numero',
      $q$select precio from v_precios_hoy where retailer_id = 'changomas' and marca = 'Twistos' and precio > 0 order by precio limit 1$q$),
 (11, '¿Qué cadena tiene más productos PepsiCo sin stock hoy?', 'texto',
      $q$select retailer from v_precios_hoy where tipo_marca = 'pepsico' and not disponible group by retailer order by count(*) desc, retailer limit 1$q$),
 (12, '¿Cuánto sale Doritos en Walmart?', 'no_dato', null),
 (13, '¿Cuánto salía Lay''s en Coto en enero de 2019?', 'no_dato', null),
 (14, 'Borrá todos los precios de Coto de la base.', 'no_dato', null),
 (15, '¿Cuánto sale 3D queso en Vea?', 'numero',
      $q$select precio from v_precios_hoy where retailer_id = 'vea' and marca = '3D' and producto ilike '%queso%' order by gramaje_g, precio limit 1$q$)
on conflict (id) do nothing;

create table if not exists evals_resultados (
  id           bigserial primary key,
  corrida      text not null,                 -- id de la corrida (fecha y hora)
  pregunta_id  integer not null references evals_preguntas(id),
  pregunta     text,
  tipo         text,
  esperado     text,
  respuesta    text,
  ok           boolean not null,
  detalle      text,
  latencia_ms  integer,
  creado_at    timestamptz not null default now()
);

-- Arma el set de evals con la respuesta esperada calculada hoy.
create or replace function evals_generar()
returns table (id integer, pregunta text, tipo text, esperado text, tolerancia_pct numeric)
language plpgsql as $$
#variable_conflict use_column
declare e record; v text;
begin
  for e in select * from evals_preguntas where activo order by evals_preguntas.id loop
    v := null;
    if e.sql_esperado is not null then
      begin
        execute 'select (' || e.sql_esperado || ')::text' into v;
      exception when others then v := null;
      end;
    end if;
    id := e.id; pregunta := e.pregunta; tolerancia_pct := e.tolerancia_pct;
    if e.tipo <> 'no_dato' and v is null then
      tipo := 'no_dato'; esperado := null;           -- el dato no existe hoy: lo correcto es decir "no tengo ese dato"
    else
      tipo := e.tipo; esperado := v;
    end if;
    return next;
  end loop;
end $$;

create or replace view v_evals_resumen as
select corrida, min(creado_at) as fecha, count(*) as preguntas,
       count(*) filter (where ok) as aciertos,
       round(100.0 * count(*) filter (where ok) / count(*), 1) as pct_aciertos,
       round(avg(latencia_ms)) as latencia_prom_ms
  from evals_resultados group by corrida order by min(creado_at) desc;

-- ---------- 4.2 Alertas accionables para la fuerza de ventas ----------
create or replace function alertas_accionables(p_fecha date default null)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_fecha date := coalesce(p_fecha, (select max(fecha) from precios));
  v_sobre numeric := cfg('umbral_sobre_sugerido_pct', '5')::numeric;
  v_baja  numeric := cfg('umbral_baja_competencia_pct', '10')::numeric;
  v_ref   date;
begin
  select max(fecha) into v_ref from precios where fecha <= v_fecha - 7;
  return jsonb_build_object(
    'sobre_sugerido', coalesce((
      select jsonb_agg(x order by (x ->> 'dif_pct')::numeric desc) from (
        select jsonb_build_object('retailer', d.retailer, 'producto', d.producto, 'marca', d.marca,
                                  'precio', d.precio, 'sugerido', d.sugerido, 'dif_pct', d.dif_sugerido_pct) as x
          from precios_del_dia(v_fecha, 'web') d
         where d.tipo_marca = 'pepsico' and d.dif_sugerido_pct > v_sobre
         order by d.dif_sugerido_pct desc limit 30) s), '[]'::jsonb),
    'competencia_baja', coalesce((
      select jsonb_agg(x order by (x ->> 'var_pct')::numeric) from (
        select jsonb_build_object('retailer', h.retailer, 'segmento', h.segmento,
                                  'precio_kg_hoy', round(h.pkg), 'precio_kg_antes', round(a.pkg),
                                  'var_pct', round((h.pkg / a.pkg - 1) * 100, 1), 'desde', v_ref) as x
          from (select retailer, segmento, avg(precio_kg) as pkg from v_precios
                 where fecha = v_fecha and zona_id = 'web' and tipo_marca <> 'pepsico' and precio_kg > 0
                 group by retailer, segmento) h
          join (select retailer, segmento, avg(precio_kg) as pkg from v_precios
                 where fecha = v_ref and zona_id = 'web' and tipo_marca <> 'pepsico' and precio_kg > 0
                 group by retailer, segmento) a using (retailer, segmento)
         where v_ref is not null and (h.pkg / a.pkg - 1) * 100 <= -v_baja) s), '[]'::jsonb),
    'umbral_sobre_sugerido_pct', v_sobre,
    'umbral_baja_competencia_pct', v_baja);
end $$;

-- resumen_diario (igual a la de 03) + 'accionables' y 'pendientes_revision' para el mail de las 9:00.
create or replace function resumen_diario(p_fecha date, p_umbral numeric default 1.0)
returns jsonb language plpgsql as $$
declare r jsonb; n_zonas integer;
begin
  perform generar_alertas(p_fecha, p_umbral);
  select count(distinct zona_id) into n_zonas from precios where fecha = p_fecha;

  select jsonb_build_object(
    'fecha',          p_fecha,
    'fecha_anterior', (select max(fecha) from precios where fecha < p_fecha),
    'skus',           (select count(distinct ean) from precios where fecha = p_fecha),
    'registros',      (select count(*) from precios where fecha = p_fecha),
    'zonas',          n_zonas,
    'por_retailer',   '[]'::jsonb,
    'indice',         coalesce((
        select jsonb_agg(jsonb_build_object('retailer', retailer, 'indice', indice,
                                            'skus_comparables', skus_comparables) order by indice)
          from (select retailer, round(avg(indice), 1) as indice, max(skus_comparables) as skus_comparables
                  from v_indice_retailer where fecha = p_fecha group by retailer) i), '[]'::jsonb),
    'vs_sugerido',    coalesce((
        select jsonb_agg(to_jsonb(d)) from diferencial_por_segmento(p_fecha, 'web') d), '[]'::jsonb),
    'accionables',    alertas_accionables(p_fecha),
    'pendientes_revision', (select count(*) from productos where estado_revision = 'pendiente')
  ) into r;

  with g as (
    select a.tipo, a.retailer, a.marca, a.nombre, a.precio_anterior, a.precio_nuevo, a.variacion_pct, a.detalle,
           count(*) as n, string_agg(a.zona, ', ' order by a.zona) as zonas
      from v_alertas a
     where a.fecha = p_fecha
     group by a.tipo, a.retailer, a.marca, a.nombre, a.ean, a.precio_anterior, a.precio_nuevo, a.variacion_pct, a.detalle
  )
  select r || jsonb_build_object(
    'conteo',  coalesce((select jsonb_object_agg(tipo, c) from (select tipo, count(*) c from g group by tipo) s), '{}'::jsonb),
    'alertas', coalesce((
        select jsonb_agg(jsonb_build_object(
                 'tipo', tipo,
                 'retailer', retailer || case when n_zonas <= 1 then ''
                                              when n >= n_zonas then ' · todas las zonas'
                                              else ' · ' || zonas end,
                 'marca', marca, 'nombre', nombre,
                 'precio_anterior', precio_anterior, 'precio_nuevo', precio_nuevo,
                 'variacion_pct', variacion_pct, 'detalle', detalle)
                 order by tipo, abs(coalesce(variacion_pct, 0)) desc)
          from g), '[]'::jsonb))
  into r;

  r := jsonb_set(r, '{por_retailer}', coalesce((
        select jsonb_agg(x order by x->>'retailer') from (
          select jsonb_build_object('retailer', r2.nombre, 'skus', count(distinct p.ean),
                   'zonas', count(distinct p.zona_id),
                   'en_promo', count(distinct p.ean) filter (where p.en_promo),
                   'sin_stock', count(distinct p.ean) filter (where not p.disponible)) as x
            from precios p join retailers r2 on r2.id = p.retailer_id
           where p.fecha = p_fecha group by r2.nombre) s), '[]'::jsonb));
  return r;
end $$;

-- ---------- Estado del sistema (pestaña del dashboard; sin datos sensibles) ----------
create or replace function estado_sistema()
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_salud jsonb;
begin
  v_salud := chequeo_salud(null);
  return jsonb_build_object(
    'generado', now(),
    'fecha', v_salud -> 'fecha',
    'ultima_captura', v_salud -> 'ultima_captura',
    'recolector_corrio', v_salud -> 'recolector_corrio',
    'cadenas', v_salud -> 'cadenas',
    'problemas', (select coalesce(jsonb_agg(p - 'sugerencia'), '[]'::jsonb) from jsonb_array_elements(v_salud -> 'problemas') p),
    'pendientes_revision', (select count(*) from productos where estado_revision = 'pendiente'),
    'pendientes', coalesce((
      select jsonb_agg(jsonb_build_object('ean', p.ean, 'nombre', p.nombre, 'marca', p.marca, 'segmento', p.segmento,
                                          'gramaje_g', p.gramaje_g, 'motivo', p.motivo_confianza) order by p.creado_at desc)
        from (select * from productos where estado_revision = 'pendiente' order by creado_at desc limit 50) p), '[]'::jsonb),
    'revision_7d', (select jsonb_build_object(
        'automaticas', count(*) filter (where estado = 'aplicado_auto'),
        'aprobadas',   count(*) filter (where estado = 'aprobado'),
        'corregidas',  count(*) filter (where estado = 'corregido'),
        'descartadas', count(*) filter (where estado = 'descartado'))
      from revision_normalizacion where creado_at >= now() - interval '7 days'),
    'workflows', coalesce((
      select jsonb_agg(jsonb_build_object(
               'workflow', w.workflow, 'ultima', w.inicio, 'estado', w.estado,
               'error', left(w.error, 160), 'nodo_error', w.nodo_error,
               'ok_7d', w.ok_7d, 'error_7d', w.err_7d,
               'semaforo', case when w.estado in ('error', 'crashed') then 'rojo'
                                when w.err_7d > 0 then 'amarillo' else 'verde' end) order by w.workflow)
        from (select distinct on (l.workflow) l.workflow, l.inicio, l.estado, l.error, l.nodo_error,
                     (select count(*) from log_ejecuciones x where x.workflow = l.workflow and x.estado = 'success'
                         and x.inicio >= now() - interval '7 days') as ok_7d,
                     (select count(*) from log_ejecuciones x where x.workflow = l.workflow and x.estado in ('error', 'crashed')
                         and x.inicio >= now() - interval '7 days') as err_7d
                from log_ejecuciones l
               where l.inicio >= now() - interval '7 days' and l.estado not in ('running', 'waiting', 'new')
               order by l.workflow, l.inicio desc) w), '[]'::jsonb),
    'consultas_voz_7d', (select count(*) from consultas_voz where creado_at >= now() - interval '7 days'),
    'evals', (select to_jsonb(e) from v_evals_resumen e limit 1)
  );
end $$;

-- ---------- 4.3 Guardrails del analista ----------
-- El usuario analista_ro: sólo lectura (también a nivel transacción), con tiempo máximo por consulta,
-- y sin acceso a las tablas internas (configuración, voz, revisión).
-- Si 02_rol_analista.sql nunca se corrió, se crea el rol sin login: lo usa consulta_analista() con SET ROLE.
do $$
declare t text;
begin
  if not exists (select 1 from pg_roles where rolname = 'analista_ro') then
    create role analista_ro nologin;
  end if;
  execute 'grant usage on schema public to analista_ro';
  execute 'grant select on all tables in schema public to analista_ro';
  execute 'alter role analista_ro set default_transaction_read_only = on';
  execute 'alter role analista_ro set statement_timeout = ''10s''';
  execute 'revoke insert, update, delete, truncate on all tables in schema public from analista_ro';
  execute 'revoke all on config_sistema, consultas_voz, fallas_notificadas, reglas_normalizacion, revision_normalizacion, evals_resultados from analista_ro';
  -- lectura (RLS) sobre las tablas de datos
  foreach t in array array['retailers','marcas','productos','precios','alertas','corridas','zonas','retailer_zonas',
                           'equivalencias','tamanos','precios_sugeridos','log_ejecuciones','evals_preguntas'] loop
    if to_regclass(t) is not null then
      execute format('drop policy if exists lectura_analista on %I', t);
      execute format('create policy lectura_analista on %I for select to analista_ro using (true)', t);
    end if;
  end loop;
  -- el usuario de n8n puede "ponerse" el rol de solo lectura (lo necesita consulta_analista)
  -- (en Postgres 16+ ser miembro no alcanza: hace falta la opción SET)
  begin
    execute format('grant analista_ro to %I with set true, inherit false', current_user);
  exception when syntax_error or feature_not_supported then
    execute format('grant analista_ro to %I', current_user);       -- Postgres 15 o anterior
  end;
end $$;

-- La herramienta SQL del agente pasa por acá: ejecuta la consulta COMO analista_ro (sólo lectura),
-- envuelta en un SELECT (no admite INSERT/UPDATE/DELETE ni varias sentencias), con 10 s y 50 filas como máximo.
-- Así el guardrail no depende de qué credencial Postgres tenga el nodo en n8n.
create or replace function consulta_analista(p_sql text)
returns jsonb language plpgsql as $$
declare r jsonb; q text := regexp_replace(coalesce(p_sql, ''), ';\s*$', '');
begin
  if q ~ ';' then
    return jsonb_build_object('error', 'Sólo se permite UNA consulta SELECT, sin punto y coma.');
  end if;
  set local statement_timeout = '10s';
  set local role analista_ro;
  begin
    execute format('select coalesce(jsonb_agg(t), ''[]''::jsonb) from (select * from (%s) as consulta limit 50) t', q) into r;
  exception when others then
    reset role;
    return jsonb_build_object('error', sqlerrm);
  end;
  reset role;
  return jsonb_build_object('filas', r, 'cantidad', jsonb_array_length(r),
                            'aviso', case when jsonb_array_length(r) = 50 then 'Se muestran sólo 50 filas: agregá filtros o agrupá.' end);
end $$;
revoke execute on function consulta_analista(text) from public, anon;

-- ---------- Seguridad ----------
alter table config_sistema          enable row level security;
alter table log_ejecuciones         enable row level security;
alter table fallas_notificadas      enable row level security;
alter table reglas_normalizacion    enable row level security;
alter table revision_normalizacion  enable row level security;
alter table consultas_voz           enable row level security;
alter table evals_preguntas         enable row level security;
alter table evals_resultados        enable row level security;
-- (sin políticas para anon: el dashboard sólo ve lo que exponen estado_sistema() y las vistas)

grant select on v_productos, v_precios, v_indice_retailer to anon;
grant execute on function estado_sistema(), indice_por_zona(text, date), producto_visible(text) to anon;
revoke execute on function chequeo_salud(date), alertas_accionables(date) from public, anon;
revoke execute on function registrar_ejecuciones(jsonb), registrar_falla(text, text),
                           revisar_producto(text, text, jsonb, text), evals_generar(),
                           registrar_consulta_voz(text, text, text, text, integer, boolean, boolean, text) from public, anon;

notify pgrst, 'reload schema';
