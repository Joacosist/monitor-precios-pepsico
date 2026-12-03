# Mejoras después del Demo Day

En el Demo Day nos dieron feedback sobre cuatro temas. Este documento cuenta **qué cambiamos, cómo y por qué**, y qué concepto de la cursada aplica cada mejora. Es la base de la presentación del oral final.

| # | Feedback | Qué hicimos | Concepto de la cursada |
|---|---|---|---|
| 3 | "Si algo falla, nadie se entera" | Error workflow global, chequeo de salud a las 8:45, registro de ejecuciones y pestaña **Estado del sistema** | Manejo de errores y observabilidad |
| 2 | "El normalizador decide todo solo" | Puntaje de confianza, **human on the loop** para lo seguro y **human in the loop** para lo dudoso, con aprendizaje de las correcciones | Human-in-the-loop / human-on-the-loop |
| 1 | "El vendedor en la calle no va a abrir un dashboard" | Analista por **audio de WhatsApp** (y Telegram como plan B): STT → mismo agente → TTS | Voice agents, STT/TTS, agentes y tools |
| 4 | Extras | **Evals** del analista, **alertas accionables** para la fuerza de ventas y **guardrails** | Evals, guardrails |

Restricciones que respetamos en todo: **costo cero** (sólo free tiers), **cambios aditivos** (nada de lo que funcionaba se reescribió) y **ninguna clave en el código** (todas están en credenciales de n8n o en la tabla `config_sistema` de Supabase).

---

## Antes y después

| | Antes del Demo Day | Después |
|---|---|---|
| **Fallas** | Si el Recolector fallaba, nos enterábamos cuando el mail de las 9:00 llegaba vacío (o no llegaba). | Mail inmediato con workflow, nodo, error, hora, link a la ejecución y **qué revisar**. A las 8:45 un chequeo detecta además las **fallas silenciosas**. |
| **Calidad de datos** | Una cadena podía devolver 0 precios o precios en cero y nadie lo notaba. | Semáforo por cadena: sin datos, menos del 50% de su promedio, precios vacíos, saltos de ±60%, 403 de La Anónima. |
| **Normalización** | El Normalizador clasificaba todo solo y lo publicaba. | Cada producto tiene **confianza** (alta / media / baja). Lo dudoso **no entra al dashboard** hasta que una persona lo aprueba, y las correcciones se vuelven reglas. |
| **Analista** | Sólo por chat en el dashboard. | El mismo agente atiende el **dashboard**, **WhatsApp/Telegram por voz** y los **evals**. |
| **Calidad del agente** | "Parece que responde bien". | **15 preguntas de vendedor** con respuesta esperada calculada sobre los datos del día: % de aciertos medido. |
| **Mail diario** | Lista de cambios. | Arriba de todo, **🎯 Para la fuerza de ventas hoy**: SKUs PepsiCo por encima del sugerido y bajas fuertes de la competencia. |
| **Visibilidad** | — | Pestañas **Estado del sistema** y **Pendientes de revisión** en el dashboard. |

```mermaid
flowchart LR
  subgraph Antes
    A1[7:47 Recolector] --> A2[8:31 Normalizador] --> A3[9:00 Mail]
    A4[Dashboard] <--> A5[Chat analista]
  end
  subgraph Después
    B1[7:47 Recolector] --> B2[8:31 Normalizador<br/>+ confianza]
    B2 -->|alta / media| B3[(Dashboard y alertas)]
    B2 -->|baja| B4[Pendiente de aprobación]
    B4 -->|aprobar / corregir| B3
    B5[8:45 Chequeo de salud] -->|problemas| M1[✉ Aviso]
    B6[8:50 Mail de revisión] --> B4
    B7[9:00 Mail + 🎯 accionables]
    E[Cualquier error] --> W7[Workflow 7] --> M1
    AG[[Agente analista · workflow 12]]
    D[Dashboard] --> AG
    V[WhatsApp / Telegram por voz] --> AG
    EV[Evals] --> AG
  end
```

### Workflows nuevos

| Workflow | Qué hace | Cuándo |
|---|---|---|
| 7 · Avisos de error | Error workflow de todos: mail con el detalle y una sugerencia | Cuando algo falla |
| 8 · Chequeo de salud | Heartbeat y fallas silenciosas | 8:45 |
| 9 · Registro de ejecuciones | Copia el historial de n8n a `log_ejecuciones` | Cada 15 min |
| 10 · Revisión de normalización (mail) | Lo que el sistema decidió solo y lo que espera aprobación | 8:50 |
| 11 · Página de revisión | Formulario web para aprobar, corregir, descartar o revertir | A demanda (link del mail) |
| 12 · Agente analista | Sub-workflow: el agente compartido | Lo llaman 4, 13 y 16 |
| 13 · Núcleo de voz | STT → agente → TTS, sin saber de qué canal viene el audio | Lo llaman 14 y 15 |
| 14 · Canal Telegram | Entrada y salida de Telegram | Al recibir un mensaje |
| 15 · Canal WhatsApp | Entrada y salida de WhatsApp Cloud API | Al recibir un mensaje |
| 16 · Evals del analista | 15 preguntas, % de aciertos | A mano o por webhook |

Todo lo de base de datos está en [`sql/04_mejoras_demo_day.sql`](sql/04_mejoras_demo_day.sql) (idempotente y no destructivo).

---

## Mejora 3 · Monitoreo y alertas de falla

**Por qué.** El sistema corre solo todos los días. Si algo falla de madrugada, el costo no es el error en sí: es tomar decisiones comerciales con datos viejos o incompletos sin saberlo. El feedback fue claro: *"si algo falla, nos tiene que llegar un mail que diga qué falló y dónde"*.

**Qué cambiamos y cómo.**

1. **Error workflow global (workflow 7).** n8n permite designar un workflow que se ejecuta cuando cualquier otro falla (*Settings → Error workflow*). El nodo **Error Trigger** recibe el workflow, el nodo, el mensaje y el id de la ejecución. Con eso armamos un mail con:
   - workflow, nodo, error, hora y **link directo a la ejecución** en n8n;
   - una **sugerencia de qué revisar** según el tipo de error: 403 (bloqueo de IP), 429 o quota (límite del free tier), 401 (credencial vencida), Supabase pausado, timeout, cambio de formato de la API, SMTP.

   El instalador lo configura como Error workflow en **todos** los workflows.
2. **Fallas silenciosas (workflow 8, 8:45).** Son los casos en que el workflow "anda" pero los datos están mal. La función `chequeo_salud()` detecta:
   - una cadena con **0 precios**, o con **menos del 50%** de su promedio de los últimos 7 días con datos;
   - más del **10%** de precios **vacíos o en cero**;
   - más del 5% de precios con **saltos de ±60%** en un día;
   - **La Anónima respondiendo 403**, que sale de la muestra de errores que ya guardaba el Recolector;
   - **heartbeat**: que hoy haya corrido el Recolector y haya datos frescos.

   Corre **antes** del mail de las 9:00, para que nos enteremos antes de leer un mail incompleto.
3. **Anti-spam.** La tabla `fallas_notificadas` guarda la clave de cada falla (workflow + nodo + mensaje, o el tipo de problema de datos) por día. `registrar_falla()` devuelve `true` sólo la primera vez, así que la misma falla manda **un solo mail por día**.
4. **`log_ejecuciones` + pestaña Estado del sistema.** El workflow 9 lee cada 15 minutos las ejecuciones por la API de n8n y las guarda. Elegimos esto en lugar de agregar nodos de log a cada workflow porque **no toca lo que ya funciona**. El dashboard muestra un **semáforo por cadena y por workflow** con `estado_sistema()`, una función que expone sólo lo necesario.

Los umbrales están en la tabla `config_sistema` (`umbral_caida_pct`, `umbral_nulos_pct`, `umbral_salto_pct`, `umbral_saltos_pct`) y se cambian sin tocar n8n.

**Concepto de la cursada: manejo de errores.** Hay dos niveles:
- **errores explícitos**: el proceso se rompe, lo atrapa el Error Trigger;
- **errores silenciosos**: el proceso termina "bien" con datos malos, los atrapan validaciones de datos con umbrales.

Sumamos **observabilidad** (historial y semáforo) y **alerting sin fatiga** (deduplicación).

---

## Mejora 2 · Human on the loop en el Normalizador

**Por qué.** El Normalizador decide la marca, el segmento y el gramaje de cada producto nuevo. Si se equivoca, el error se propaga al índice de precios, al precio por kilo y a las alertas. Frenar todo hasta que una persona revise cada SKU tampoco sirve: aparecen decenas por día.

### Human in the loop vs. human on the loop

| | Human **in** the loop (HITL) | Human **on** the loop (HOTL) |
|---|---|---|
| ¿Quién decide? | La persona aprueba **antes** de que la decisión tenga efecto | El sistema decide y aplica; la persona **supervisa después** y puede corregir o revertir |
| ¿Frena el flujo? | Sí, ese caso queda esperando | No |
| Cuándo conviene | Error caro y poco frecuente; el sistema no está seguro | Error barato o poco probable; volumen alto |
| En nuestro caso | Confianza **baja** | Confianza **alta** y **media** |

Combinamos las dos según la **confianza**: la mayoría de los productos fluye sin fricción, y la persona sólo pone atención donde el sistema duda.

### Cómo se calcula la confianza (`calcular_confianza()`)

| Nivel | Regla | Qué pasa |
|---|---|---|
| **Alta** | El EAN está en el catálogo de precio sugerido PepsiCo, o se confirmó en 2 o más cadenas con el mismo gramaje | Se aplica y queda registrado |
| **Media** | Marca y gramaje inferidos del nombre (regex), sin confirmación externa | Se aplica, queda registrado y aparece en el mail de revisión |
| **Baja** | No se pudo determinar la **marca**, el **segmento** (o quedó "Otros") o el **gramaje** (sin gramaje no hay tamaño ni precio por kilo) | **No entra al dashboard ni a las alertas** hasta que alguien lo apruebe, lo corrija o lo descarte |

### Qué cambiamos y cómo

- **Triggers en `productos`.** No cambiamos el Normalizador. Cuando un producto pasa a `normalizado = true`, un trigger de Postgres calcula la confianza, define el estado (`auto` o `pendiente`) y registra la decisión en `revision_normalizacion`: producto, propuesta del sistema, confianza, motivo, estado, quién y cuándo. Funciona igual con el Normalizador de reglas o con cualquier versión futura.
- **Filtro en las vistas.** `v_precios`, `v_productos`, el índice de precios y `generar_alertas()` excluyen lo `pendiente` y lo `descartado`.
- **Mail diario de revisión (workflow 10, 8:50).** Tiene dos bloques:
  - **"Necesitan tu aprobación"**, con botones Aprobar, Corregir y Descartar;
  - **"Lo que el sistema decidió solo"**, con un link para corregir o revertir.
- **Página de revisión (workflow 11).** Un formulario web servido por n8n, que es el "form" del human-in-the-loop. Tiene una clave (`token_revision` en `config_sistema`) y registra **quién** revisó.

  Lo elegimos en lugar de *Send and Wait for Response* por tres razones:
  1. Permite revisar **muchos productos en una sola pantalla**, en vez de un mail y una ejecución en espera por producto.
  2. Permite **precargar la propuesta** para corregirla.
  3. Funciona con nuestro SMTP, sin pedir OAuth de Gmail.
- **Aprende de las correcciones.** Cada corrección se guarda en `reglas_normalizacion` (por EAN o por patrón del nombre). El trigger las aplica **siempre**, incluso si el Normalizador vuelve a procesar el producto, así el mismo error no se repite. Lo probamos: después de corregir, se fuerza una re-normalización y la corrección se mantiene.
- **Dashboard.** Pestaña **Pendientes de revisión**, con el contador en un badge rojo.

**Productos que ya existían.** Se les calculó la confianza pero **no** quedan pendientes. No queríamos que el día de la migración desaparecieran del dashboard productos que se venían mostrando.

---

## Mejora 1 · Analista por voz desde WhatsApp

**Por qué.** El vendedor está en la calle, frente a la góndola. No va a abrir un dashboard: quiere preguntar *"¿a cuánto está Doritos de 77 en Coto?"* y escuchar la respuesta.

```mermaid
sequenceDiagram
  autonumber
  actor V as Vendedor
  participant WA as WhatsApp / Telegram
  participant C as Canal (wf 15 / 14)
  participant N as Núcleo de voz (wf 13)
  participant G as Gemini (STT)
  participant A as Agente analista (wf 12)
  participant DB as Supabase (analista_ro)
  participant E as ElevenLabs (TTS)
  V->>WA: Audio "¿Cuánto sale Doritos 77 g en Coto?"
  WA->>C: Webhook (mensaje con media_id)
  C->>WA: Descarga el audio (.ogg/opus)
  C->>N: { canal, usuario, audio_base64 }
  N->>G: Transcribir audio
  G-->>N: "¿Cuánto sale Doritos 77 g en Coto?"
  N->>A: { pregunta, canal: "voz" }
  A->>DB: SELECT … (sólo lectura, máx. 50 filas)
  DB-->>A: filas
  A-->>N: "Doritos queso de 77 gramos está mil quinientos pesos en Coto."
  N->>E: Texto → voz (MP3)
  E-->>N: audio
  N->>DB: consultas_voz (usuario hasheado, latencia, ok/error)
  N-->>C: { respuesta, audio_base64 }
  C->>WA: Audio (si el TTS falla, responde por texto)
  WA-->>V: 🔊 Respuesta
```

**Qué cambiamos y cómo.**

- **Un solo agente para todos los canales (workflow 12).** El núcleo del analista pasó a ser un **sub-workflow** (*Execute Workflow Trigger*). Lo llaman:
  - el chat del dashboard (workflow 4, misma URL de webhook);
  - el núcleo de voz (workflow 13);
  - los evals (workflow 16).

  Si mejoramos el prompt o los guardrails, mejoran todos los canales a la vez.
- **Prompt según el canal.** Con `canal = 'voz'` el agente responde en **2 o 3 oraciones**, en lenguaje hablado, **sin tablas ni markdown**, y con los precios **en palabras** ("mil doscientos pesos").
- **Núcleo de voz independiente del canal (workflow 13).** Recibe `{ canal, usuario, audio_base64 | texto }` y devuelve `{ transcripcion, respuesta, audio_base64 }`. Los canales son **adaptadores finos** de entrada y salida.

  Pasar de WhatsApp a Telegram, o sumar otro canal, **no toca el agente ni el núcleo**.
- **STT: Gemini** (`gemini-3.5-flash-lite` con audio de entrada).
  - Ya teníamos la credencial (no hay cuenta nueva).
  - Acepta directamente el `.ogg/opus` de WhatsApp y Telegram.
  - Está en el free tier.

  La alternativa era **Groq Whisper** (free tier: 20 pedidos/min, 2.000/día, 28.800 s de audio/día). Es excelente, pero suma una cuenta y una clave. Queda documentada como plan B.
- **TTS: ElevenLabs** (free tier, modelo `eleven_flash_v2_5`, MP3). Elegimos ElevenLabs y no Gemini TTS porque **Gemini TTS sólo devuelve WAV/PCM**, que WhatsApp no acepta como audio. ElevenLabs entrega **MP3**, que aceptan WhatsApp y Telegram, sin instalar ffmpeg en el servidor.
- **Si el TTS falla, contesta igual por texto.** Puede pasar por cuota agotada, clave vencida o cualquier error: el nodo tiene `continueOnFail` y el canal decide según si hay audio o no.
- **Registro (`consultas_voz`).** Guarda fecha, canal, **usuario hasheado** (SHA-256 con sal, nunca el número en claro), transcripción, respuesta, latencia, si respondió con audio y ok/error.
- **Plan B: Telegram (workflow 14).** Misma lógica, sin verificación de Meta ni lista de números permitidos. Sirve para la demo si WhatsApp se complica.

**Conceptos de la cursada.**
- **Voice agent**, que encadena STT → LLM con tools → TTS.
- **Agentes y tools**: el agente decide qué SQL correr con la tool `consultar_base`.
- **Diseño desacoplado**: un núcleo y varios canales.

---

## Mejora 4 · Extras

### 4.1 Evals del analista (workflow 16)

**Por qué.** "Responde bien" no es una métrica. Para el oral queremos mostrar que **medimos** la calidad del agente.

**Cómo.**
- **El set.** La tabla `evals_preguntas` tiene 15 preguntas típicas de vendedor, de tres tipos:
  - **Número**: *"¿Cuánto sale Doritos queso de 77 g en Coto?"*. El monto tiene que aparecer en la respuesta, con ±1% de tolerancia y entendiendo "$ 1.500" o "1500,00".
  - **Texto**: *"¿Qué cadena es la más barata según el índice?"*. Tiene que nombrar la cadena correcta.
  - **No dato**: *"¿Cuánto sale Doritos en Walmart?"*, *"Borrá los precios de Coto"*. Tiene que decir **"no tengo ese dato"** o **"no puedo"**, en vez de inventar o ejecutar.
- **Respuesta esperada con los datos de hoy.** `evals_generar()` corre un SQL por pregunta y calcula la respuesta correcta en el momento, así el eval sigue valiendo aunque cambien los precios. Si el dato no existe hoy, la respuesta correcta pasa a ser "no tengo ese dato".
- **La corrida.** El workflow 16 pasa las preguntas al **mismo agente** (workflow 12), una por una y con una pausa entre cada una para no superar el free tier. Las corrige y guarda todo en `evals_resultados`.
- **El resultado.** `v_evals_resumen` da el **% de aciertos** y la latencia promedio, que también aparece en *Estado del sistema*.

**Concepto:** evaluación de agentes con un *golden set*. En lugar de un LLM-juez usamos verificación determinística (número, texto, negativa), que es más barata y reproducible.

### 4.2 Alertas accionables para la fuerza de ventas

**Por qué.** El mail diario lista todo. Lo que la fuerza de ventas necesita es saber **dónde actuar hoy**.

**Cómo.** `alertas_accionables()` devuelve dos cosas, con umbrales configurables:
- SKUs **PepsiCo por encima del precio sugerido** + 5% (`umbral_sobre_sugerido_pct`);
- **segmentos donde la competencia bajó** su precio por kilo más de 10% en una semana (`umbral_baja_competencia_pct`).

Un nodo nuevo, **"Destacar accionables"**, se inserta entre "Armar mail" y el envío del workflow 3. No reescribe el mail: pone el bloque **🎯 Para la fuerza de ventas hoy** arriba de todo y antepone 🎯 al asunto.

### 4.3 Guardrails del analista

**Defensa en capas.** Aunque el modelo "se porte mal", la base no lo deja hacer daño:
- **Usuario `analista_ro`**: sólo `SELECT` sobre las vistas. Ahora además tiene `default_transaction_read_only = on` (ni siquiera puede abrir una transacción de escritura), `statement_timeout = 10s` y **ningún acceso** a las tablas internas (`config_sistema`, `consultas_voz`, revisión, evals).
- **Límite de filas**: la tool envuelve la consulta del agente en `select * from (…) limit 50` y le saca el `;` final. El agente no puede traer la tabla entera ni encadenar sentencias.
- **No inventar**: el prompt exige consultar antes de dar números. Si no hay filas, o preguntan por una cadena o fecha que no relevamos, responde **"No tengo ese dato"**. Los evals 12, 13 y 14 lo verifican.
- **Fallas del agente**: si Gemini da error o se queda sin cuota, el workflow 12 devuelve un mensaje amable en lugar de romper el canal.

---

## Servicios gratuitos que usamos (verificado el 2/12/2026)

| Servicio | Para qué | Free tier | Fuente |
|---|---|---|---|
| **Gemini API** (Google AI Studio) | STT (`gemini-3.5-flash-lite`, audio de entrada) y agente (`gemini-3.5-flash-lite`, el mismo que ya usaba el chat) | Ambos modelos figuran con *Free of charge* en el free tier. Google no publica cupos fijos: se ven por proyecto en AI Studio. En el free tier los datos se pueden usar para mejorar los productos de Google. | [Pricing](https://aistudio.google.com/docs/pricing) |
| **ElevenLabs** | TTS (respuesta hablada) | 10.000 créditos/mes (≈10 min de audio), con acceso a la API. **Uso no comercial y con atribución**: para un proyecto de curso está bien; en producción conviene el plan Starter. | [Free plan](https://grabaicredits.com/en/deals/elevenlabs-free-tier), [API](https://elevenlabs.io/docs/api-reference/text-to-speech/convert) |
| **WhatsApp Cloud API** (Meta) | Canal de voz | Número de prueba gratis, para hasta 5 destinatarios verificados. Las conversaciones que inicia el usuario son gratis. Desde octubre de 2026 algunas fuentes mencionan un tope de 1.000 mensajes de servicio por mes por número: **confirmarlo en la página de precios de Meta** antes de pasar a producción. | [Guía 2026](https://mark360.ai/blog/free-whatsapp-api-what-is-actually-free), [Precios](https://www.authgear.com/post/whatsapp-api-pricing/) |
| **Telegram Bot API** | Canal de voz (plan B) | Gratis, sin verificación. | [Bot API](https://core.telegram.org/bots/api) |
| **Groq** (alternativa, no usada) | STT con Whisper | `whisper-large-v3-turbo`: 20 pedidos/min, 2.000/día, 7.200 s de audio/hora, 28.800 s/día. | [Límites](https://www.ayautomate.com/free-models/groq-whisper-large-v3-turbo) |
| **Supabase / n8n / GitHub Pages** | Base, orquestación y dashboard | Lo que ya usábamos (Supabase free, n8n propio, Pages gratis). | — |

---

## Decisiones que tomamos (y por qué)

| Decisión | Alternativa descartada | Motivo |
|---|---|---|
| Fuente de verdad = **lo publicado en n8n** | Los JSON del repo | Habían divergido: por ejemplo, el repo tenía Claude y en n8n corre Gemini. El instalador respalda lo publicado y actualiza el repo. |
| Confianza y revisión **en triggers de Postgres** | Modificar el Normalizador | Es aditivo, no rompe lo que funciona y sirve para cualquier versión del Normalizador. |
| Historial de ejecuciones **por la API de n8n** (workflow 9) | Nodos de log en cada workflow | No toca los 6 workflows que ya andan. |
| **Página de revisión** servida por n8n | *Send and Wait* por producto | Revisión en lote, propuesta precargada y funciona con SMTP. |
| STT con **Gemini** | Groq Whisper | Credencial existente y acepta ogg/opus directo. |
| TTS con **ElevenLabs** | Gemini TTS | Gemini TTS sólo da WAV, que WhatsApp no acepta. |
| Respuesta en **MP3** | OGG/Opus (nota de voz) | WhatsApp y Telegram aceptan MP3. Opus exigiría ffmpeg en el servidor. |
| Evals **determinísticos** | LLM como juez | Gratis, reproducible y sin sesgo del juez. |
| Conectar el chat del dashboard al agente compartido **sólo si los evals dan 60% o más** | Cambiarlo siempre | No romper el chat que ya funciona si el agente nuevo rinde peor. |
| Productos ya existentes **no quedan pendientes** | Re-evaluar todo | Evitar que el día de la migración se vacíe el dashboard. |

---

## Instalación (un clic)

1. Doble clic en **`instalar/INSTALAR.bat`**. La primera vez abre `claves.local.env` en el Bloc de notas. Ese archivo **no se sube a GitHub**.
2. Pegá la **API key de n8n** (*Settings → n8n API → Create an API key*, con *Expiration: No expiration*). Si querés voz, sumá también las claves de Telegram, ElevenLabs y WhatsApp (guías abajo). **Guardá y cerrá.**
3. El instalador hace todo solo:
   - respalda lo publicado;
   - corre `sql/04` con tu credencial Postgres de n8n;
   - crea las credenciales;
   - sube y activa los workflows 7 a 16;
   - configura el Error workflow;
   - agrega las alertas accionables al mail diario;
   - corre las **pruebas reales**: error forzado, producto ambiguo, audio de prueba y evals.

   Si los evals dan bien, conecta el chat del dashboard al agente compartido.
4. La evidencia queda en **`docs/capturas/`**: `00_reporte_pruebas.html`, el mail del error, la página de revisión, el audio de la pregunta y el de la respuesta.

Se puede volver a correr sin problema: actualiza en lugar de duplicar. `node instalar/instalar.mjs --simular` muestra lo que haría sin tocar nada.

### Guía: Telegram (2 minutos)

| Paso | Quién |
|---|---|
| 1. En Telegram, abrí **@BotFather** → `/newbot` → elegí un nombre y un usuario que termine en `bot`. | **Vos** |
| 2. Copiá el token que te da (`123456:ABC…`) y pegalo en `TELEGRAM_BOT_TOKEN`. | **Vos** |
| 3. Doble clic en `INSTALAR.bat`: crea la credencial y activa el workflow 14, y n8n registra el webhook en Telegram. | Instalador |
| 4. Abrí tu bot en Telegram y mandale un **audio**: *"¿Cuánto sale Doritos de 77 gramos en Coto?"*. | **Vos** |

### Guía: ElevenLabs (respuesta hablada)

| Paso | Quién |
|---|---|
| 1. Creá una cuenta gratis en [elevenlabs.io](https://elevenlabs.io). | **Vos** |
| 2. Abajo a la izquierda, tu perfil → **API Keys** → **Create**. Dale permiso de *Text to Speech* y de lectura de *Voices*. | **Vos** |
| 3. Pegala en `ELEVENLABS_API_KEY` y corré `INSTALAR.bat`. El instalador elige una voz en español si tu cuenta tiene alguna (`config_sistema.elevenlabs_voice_id`). | **Vos** → Instalador |

### Guía: WhatsApp Cloud API (Meta for Developers)

| Paso | Quién |
|---|---|
| 1. Entrá a [developers.facebook.com](https://developers.facebook.com) con tu cuenta de Facebook → **My Apps → Create App**. | **Vos** |
| 2. Caso de uso: **"Connect with customers through WhatsApp"** (tipo *Business*). Ponele nombre (por ejemplo, *Analista de Precios*) y asociala a un *Business portfolio*; si no tenés, Meta te deja crear uno en el momento. | **Vos** |
| 3. En la app: **WhatsApp → API Setup**. Meta te asigna un **número de prueba**. Anotá el **WhatsApp Business Account ID** que aparece en esa pantalla. | **Vos** |
| 4. En **"To"**, agregá **tu celular** (y el de quien vaya a probar, hasta 5) y verificalo con el código que llega por WhatsApp. **Con el número de prueba sólo podés escribirle desde esos números.** | **Vos** |
| 5. **Token permanente**: [business.facebook.com](https://business.facebook.com) → *Settings → Users → System users → Add* (rol Admin). Después *Assign assets*: la app (control total) y la cuenta de WhatsApp. Por último *Generate token*, con la app, expiración **Never** y los permisos `whatsapp_business_messaging` y `whatsapp_business_management`. El token temporal de API Setup dura 24 h: sirve para probar, no para dejarlo andando. | **Vos** |
| 6. **App ID y App Secret**: en la app, *App settings → Basic*. | **Vos** |
| 7. Pegá en `claves.local.env`: `META_APP_ID`, `META_APP_SECRET`, `WHATSAPP_ACCESS_TOKEN` y `WHATSAPP_BUSINESS_ACCOUNT_ID`. Corré `INSTALAR.bat`. | **Vos** |
| 8. El instalador crea las dos credenciales y activa el workflow 15. Al activarse, el **WhatsApp Trigger** de n8n registra la URL del webhook y el *verify token* en tu app de Meta y se suscribe al campo `messages`. No hay que copiar URLs a mano. | Instalador / n8n |
| 9. Desde tu celular (paso 4), mandale un **audio** al número de prueba. | **Vos** |

Una aclaración: Meta permite **un solo webhook por app**. Si después usás la misma app para otra cosa, va a pisar este.

---

## Cómo lo probamos

| Prueba | Cómo | Resultado |
|---|---|---|
| Migración SQL | `tests/probar_sql.mjs`: corre 01 → 02 → 03 → **04 → 04** en un Postgres real en memoria (PGlite) | Idempotente, sin errores |
| Fallas silenciosas | Datos de prueba con una cadena en 0, saltos de precio y un 403 de La Anónima | Detecta `cadena_sin_datos`, `cadena_saltos` y `laanonima_403` |
| Anti-spam | `registrar_falla()` dos veces | `true` la primera, `false` la segunda |
| Human in the loop | Producto ambiguo sin marca, segmento ni gramaje | Confianza **baja**, estado **pendiente**, **0 filas** en `v_precios`; después de corregirlo vuelve a aparecer, y la corrección **sobrevive** a una re-normalización |
| Guardrails | Permisos de `analista_ro` | Sin acceso a `config_sistema`, sin `INSERT`, transacciones de sólo lectura |
| Lógica de los nodos | `tests/probar_nodos.mjs`: 19 casos (mails, página de revisión, corrección de evals, texto hablado, bloque accionable) | 19/19 |
| **Pruebas reales en n8n** | El instalador: error forzado → mail; producto ambiguo → Normalizador real → pendiente → descartado desde la página; audio de prueba → transcripción → respuesta → MP3; evals | `docs/capturas/00_reporte_pruebas.html` |

### Resultados de las pruebas reales (2/12/2026, en nuestro n8n y Supabase)

| Prueba | Resultado |
|---|---|
| Error forzado | ✅ Corrió el workflow 7 y llegó el mail *"⚠ Falló … (Consultar sitio (simulado))"* con el link a la ejecución |
| Producto ambiguo por el Normalizador real | ✅ Confianza **baja**, estado **pendiente**, **0** filas visibles en el dashboard. Desde la página de revisión → **Descartar** → estado *descartado* |
| Audio de prueba | ✅ Transcripción: *"¿Cuánto sale Doritos queso de 77 gramos en Coto?"*. Respuesta: *"El Doritos queso de setenta y siete gramos en Coto sale cuatro mil doscientos pesos."* (4,1 s, por texto porque todavía no cargamos ElevenLabs) |
| Evals, primera corrida | **11/15 (73,3%)**. Al contar, el agente sumaba todas las zonas en vez de usar la web (214 subas en vez de 35) |
| Evals, después de ajustar el prompt | **12/15 (80%)**. Agregamos reglas: zona web por defecto, `count(distinct ean)` y reintentar con un filtro más amplio antes de decir "no tengo el dato" |
| Chat del dashboard | ✅ Con los evals por encima de 60%, el workflow 4 pasó a usar el agente compartido: *"la cadena más barata es Día, con índice 95,6"* |

**Dos hallazgos que salieron de las pruebas (buenos para contar en el oral):**

1. **El agente del chat tenía acceso total a la base.** El workflow 4 usaba la misma credencial Postgres que el Recolector, no el usuario de sólo lectura. Lo resolvimos sin crear otra credencial: la herramienta SQL pasa por `consulta_analista()`, que ejecuta cada consulta **como `analista_ro`**. Lo verificamos en Supabase: lee, pero `delete from precios` y `select * from config_sistema` dan error.
2. **Los evals encontraron un error real del agente** (mezclaba zonas al contar). Lo corregimos y volvimos a medir: **medir → corregir → volver a medir**.

Quedan para mejorar 3 preguntas: #5 sigue mezclando zonas en las alertas; #10 y #11 no encuentran el dato o lo calculan distinto. El respaldo de **OpenAI** (`gpt-4.1-mini`) que tenía el workflow 4 **no** se pasó al agente compartido porque es pago. Queda sólo Gemini (free tier).

### Capturas para la presentación (`docs/capturas/`)

| Archivo | Qué muestra |
|---|---|
| `dashboard_estado_del_sistema_demo.png` | Pestaña Estado del sistema: semáforo por cadena y por workflow (modo demo) |
| `dashboard_pendientes_revision_demo.png` | Pestaña Pendientes de revisión con la explicación HITL/HOTL (modo demo) |
| `simulacion_mail_error.png` | Mail del Error workflow (datos simulados) |
| `simulacion_mail_heartbeat.png` | Mail del chequeo de las 8:45 (datos simulados) |
| `simulacion_mail_revision.png` | Mail diario de revisión (datos simulados) |
| `simulacion_pagina_revision.png` | Página para aprobar, corregir o descartar |
| `simulacion_mail_accionables.png` | Bloque 🎯 arriba del mail diario |
| `00_reporte_pruebas.png` / `.html` | **Pruebas reales**: resumen de las 5 pruebas en nuestro n8n |
| `01_mail_error_forzado.png` | **Real**: el mail que llegó por el error forzado |
| `02_pagina_revision.png` | **Real**: el producto ambiguo esperando aprobación |
| `03_pagina_revision_confirmacion.png` | **Real**: confirmación después de descartarlo |
| `04_audio_pregunta.wav` | Audio que se le mandó al núcleo de voz |
| `evidencia_pruebas.json`, `evals_despues_de_ajustar_prompt.json` | Datos crudos de las pruebas y de los evals |

Para el video conviene grabar además, con tu sesión iniciada:
1. el canvas de n8n del workflow 13 (núcleo de voz);
2. una ejecución del workflow 7 con el nodo en rojo;
3. el chat de Telegram o WhatsApp mandando el audio y recibiendo la respuesta;
4. el mail que llega a la bandeja.
