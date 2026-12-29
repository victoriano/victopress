# Complex Facts

Publicación separada en [facts.victoriano.me](https://facts.victoriano.me). VictoPress guarda el contenido y la lista. El proyecto de Pages de victoriano.me sirve el archivo según el dominio solicitado.

## Aislamiento

| Pieza | Blog general | Complex Facts |
|---|---|---|
| Contenido | `blog/<slug>/index.md` | `complex-facts/<slug>/index.md` (+ `index.en.md` opcional) |
| API | `/api/v1/blog` | `/api/v1/complex-facts[?locale=en]`, `/api/v1/complex-facts/<slug>[?locale=en]` |
| Admin | `/admin/blog` | `/admin/complex-facts` |
| Lista | `.victopress/newsletter/` | `.victopress/newsletters/complex-facts/` |
| Tokens | `NEWSLETTER_TOKEN_SECRET` | `complex-facts:` + `COMPLEX_FACTS_TOKEN_SECRET` si existe; si no, + `NEWSLETTER_TOKEN_SECRET` (nunca intercambiables) |

- Los escáneres, sitemap, RSS y búsqueda de VictoPress solo leen `blog/`, así que los números no aparecen en victoriano.me.
- La API devuelve `newsletter.open` (índice y número): `true` solo con tokens y correo configurados. Sin eso, facts.victoriano.me no muestra el formulario de alta.
- La API limpia cada número: quita enlaces privados de Notion (`app.notion.com`, `notion.so`, `notion.com`; los párrafos tipo bookmark desaparecen y los enlaces en línea quedan como texto, también `sourceUrl`) y convierte rutas de imagen relativas al CMS (`/api/images/...`, `blog/...`, `complex-facts/...`) en absolutas sobre `photos.victoriano.me`, en HTML, Markdown, portada e imágenes.
- La lista usa un adaptador con ámbito (`complexFactsNewsletterStorage`) que rechaza cualquier clave fuera de su prefijo.
- Borradores: 404 en la API. `?preview=1` solo con sesión de admin (`no-store`, `noindex`).
- Imágenes `complex-facts/...`: solo si el número está publicado (o admin), caché de 5 min y CSP con `sandbox` para SVG.

## Archivo de Substack

Los 3 números originales (complexfacts.substack.com) siguen en `blog/2020/11/1/...`, `blog/2020/11/15/...` y `blog/2023/10/7/...`; no se mueven ni se borran. `COMPLEX_FACTS_ARCHIVE` (en `app/lib/complex-facts/config.ts`) los añade a Complex Facts con el último segmento como slug.

Separación activa por defecto (desde esta versión):

- VictoPress los quita de `/api/v1/blog`, `/blog`, `/es/blog`, la página del post (404), el sitemap, `/api/tags`, `/api/content` y el selector de envío de la newsletter general.
- victoriano.me redirige con 301 `/blog/<ruta>` y `/en/blog/<ruta>` a `facts.victoriano.me/en/<slug>`, y `/es/blog/<ruta>` a `facts.victoriano.me/<slug>`. Además filtra el archivo en todo lo que sale de la API (blog, portada, RSS, sitemap) y enlaza a facts.victoriano.me desde `/blog`.
- La búsqueda de photos.victoriano.me no indexa posts, así que no hace falta filtrarla.
- Interruptores de emergencia: `COMPLEX_FACTS_ARCHIVE_SEPARATED=false` (VictoPress) y `FACTS_ARCHIVE_REDIRECTS=false` (victoriano.me).

El dominio personalizado de Pages está activo. Mantenerlo operativo mientras las redirecciones estén en vigor. Antes de retirar una ruta, comprobar la portada de cada idioma, los enlaces antiguos y los dos RSS.

## Formato de un número

```
<slug>/index.md        edición principal (español por defecto). frontmatter: title, date, description, cover opcional
<slug>/index.en.md     opcional, edición en inglés (title, description; la fecha es la de index.md)
<slug>/grafico-1.svg   SVG o PNG/JPG/WebP, máx. 5 MB
```

También vale el formato del archivo: `index.md` con `locale: en` + `index.es.md`. Español se sirve en la raíz (`/`, `/<slug>`) y el inglés en `/en/`, `/en/<slug>`, con `hreflang`. Un número sin inglés redirige de `/en/<slug>` a `/<slug>`; los feeds por idioma solo llevan los números escritos en ese idioma.

- Gráfico: `![Texto alternativo](grafico-1.svg "Fuente: INE, EPA 2026T3")`.
- Citas `[1]` y al final `## Fuentes` con lista numerada.
- El importador fija `slug` = carpeta, `locale: es`, `draft: true`, reescribe rutas a `/api/images/complex-facts/<slug>/...` y rechaza SVG con scripts, `foreignObject`, `on*=`, `javascript:` o cargas externas.
- No usar slugs que estén en `victoriano.me/public/_redirects` (p. ej. `madrid`, `about`): Pages los redirige en todos los hosts.

Los gráficos de los nuevos números en R2 se guardan mediante `issueStorage` con sufijo físico `.cfasset`. El Markdown y el editor usan el nombre normal, por ejemplo `01-es.png`. No subir imágenes sin el adaptador a la ruta pública. Las distintas traducciones pueden declarar su propia portada. El número se asigna por orden de publicación.

## Admin

`/admin/complex-facts` (menú Content > Complex Facts), solo con sesión de admin:

- Lista de números (borradores incluidos) y del archivo de Substack, que es de solo lectura.
- Crear: título, slug y fecha; siempre nace como borrador.
- Editar: edición principal y edición en el otro idioma (vacía = sin versión), subida de gráficos e imágenes (mismas reglas SVG, 5 MB) y vista previa privada.
- Guardar nunca publica ni despublica: mantiene el `draft` actual. Publicar (`draft: false`) es un paso aparte con aprobación.
- Escribe en el almacenamiento configurado (`STORAGE_ADAPTER`). Con `r2` en local escribe en el R2 de producción: para probar, usar `STORAGE_ADAPTER=local` o un despliegue de preview.

## Herramienta local

Escribe solo en un almacén privado fuera del repo (por defecto `~/Private/complex-facts/store`). No toca R2 ni envía correos. Solo imprime recuentos.

```
bun run scripts/complex-facts.ts issue ~/Private/complex-facts/inbox/issues/<slug>
bun run scripts/complex-facts.ts subscribers \
  --subscribers ~/Private/complex-facts/inbox/subscribers/substack-subscribers.csv \
  --unsubscribed ~/Private/complex-facts/inbox/subscribers/unsubscribed.csv
bun run scripts/complex-facts.ts stats
bun run scripts/complex-facts.ts plan-upload   # simulación, sin subir
```

Importación: primero las bajas (`Email`, `Unsubscribed at` opcional), luego Substack (`Email`, `Start date`, `Subscription source (free)`). Deduplica por email normalizado. Una baja nunca se reactiva, ni al reimportar ni al volver a suscribirse sin confirmar.

El almacén local sirve para validar. El editor autenticado en producción guarda las ediciones en R2. En un número nuevo, Guardar conserva el borrador. Una vez publicado, Guardar actualiza el texto público. Revisar la edición exacta y obtener aprobación antes de publicar o modificar un número visible. La acción de publicar en la web nunca envía correo.

## Correo: Cloudflare Email Service

Comprobado en la documentación oficial (diciembre de 2026):

- **Solo transaccional.** FAQ: "Can I use Email Service for marketing emails? No. Email Service supports transactional email only." Los términos del servicio dicen lo mismo. Enviar los números de la newsletter por aquí no está permitido.
- Beta. Desde Pages se usa la API REST (el binding `send_email` no funciona en Pages Functions).
- Plan Workers Paid para enviar a cualquier destinatario (3.000 correos/mes incluidos, luego 0,35 $ por 1.000). En el plan gratuito solo se envía a direcciones verificadas.
- Activar el dominio crea registros en `cf-bounce.<dominio>`, DKIM y un DMARC `p=reject` si no existe. Revisar antes por los otros remitentes de victoriano.me.
- Cabeceras permitidas: `List-Unsubscribe` (https/mailto), `List-Unsubscribe-Post: List-Unsubscribe=One-Click`, `List-Id`, `Precedence`, `X-*`. Máx. 50 destinatarios por mensaje. Lista de supresión automática; no hay página de baja propia.

Fuentes: [FAQ](https://developers.cloudflare.com/email-service/reference/faq/), [términos](https://www.cloudflare.com/service-specific-terms-developer-platform/), [REST](https://developers.cloudflare.com/email-service/api/send-emails/rest-api/), [bindings](https://developers.cloudflare.com/email-service/configuration/send-bindings/), [precios](https://developers.cloudflare.com/email-service/platform/pricing/), [dominios](https://developers.cloudflare.com/email-service/configuration/domains/), [cabeceras](https://developers.cloudflare.com/email-service/reference/headers/), [límites](https://developers.cloudflare.com/email-service/platform/limits/), [supresiones](https://developers.cloudflare.com/email-service/concepts/suppressions/).

Implementado (desactivado por defecto):

- `POST /api/v1/complex-facts/subscribe` pide confirmación por correo. Las altas que incluyen Complex Facts requieren que esté habilitado su servicio de correo.
- `/complex-facts/newsletter/confirm?token=`: GET no cambia nada (los escáneres de enlaces del correo no confirman); POST confirma. Ver "Confirmación en dos pasos".
- `/complex-facts/newsletter/unsubscribe?token=`: GET muestra un botón; POST da de baja (vale para el one-click RFC 8058).
- `complexFactsListHeaders()` genera `List-Unsubscribe` + One-Click. No existe envío de campañas.

Variables para activar la confirmación (secretos en 1Password, nunca en el repo):

```
COMPLEX_FACTS_EMAIL_ENABLED=true
COMPLEX_FACTS_CF_ACCOUNT_ID=...
COMPLEX_FACTS_CF_EMAIL_TOKEN=...      # token con permiso de Email Sending
COMPLEX_FACTS_FROM_EMAIL=facts@victoriano.me
COMPLEX_FACTS_REPLY_TO=...            # opcional
COMPLEX_FACTS_PUBLIC_URL=https://facts.victoriano.me
```

### Alternativa: Amazon SES (opcional, solo confirmación de alta)

`app/lib/complex-facts/ses.server.ts` (petición SES v2 `SendEmail`, `POST /v2/email/outbound-emails`) y `ses-signer.server.ts` (firma SigV4 con `@smithy/signature-v4` + `@aws-crypto/sha256-js`, servicio `ses`). Ambas están declaradas en `package.json` con las versiones que ya estaban en `bun.lock` (vía `@aws-sdk/client-s3`). Cloudflare sigue siendo el proveedor por defecto. Con cualquier otro valor de proveedor, el correo queda desactivado.

```
COMPLEX_FACTS_EMAIL_ENABLED=true
COMPLEX_FACTS_EMAIL_PROVIDER=ses
COMPLEX_FACTS_SES_REGION=...                 # región de la identidad
COMPLEX_FACTS_SES_ACCESS_KEY_ID=...          # secreto, solo de Complex Facts
COMPLEX_FACTS_SES_SECRET_ACCESS_KEY=...      # secreto, solo de Complex Facts
COMPLEX_FACTS_SES_CONFIGURATION_SET=...      # opcional
COMPLEX_FACTS_FROM_EMAIL=Victoriano Izquierdo <facts@victoriano.me>   # o solo facts@victoriano.me
COMPLEX_FACTS_REPLY_TO=me@victoriano.me      # buzón real del blog; es el valor por defecto
```

- Solo lee `COMPLEX_FACTS_SES_*`, nunca `AWS_*` genéricas.
- Remitente fijo: solo `Victoriano Izquierdo <facts@victoriano.me>` o `facts@victoriano.me`. Ningún otro buzón de victoriano.me, ni subdominios, ni otro nombre visible. Reply-To `me@victoriano.me` por defecto, para no perder respuestas. No tiene que coincidir con From. También se admite `facts@victoriano.me`; cualquier otro valor deja el envío cerrado. La configuración SES `complex-facts` se indica en `COMPLEX_FACTS_SES_CONFIGURATION_SET`.
- Si falta algo o el remitente o el Reply-To no son esos, queda cerrado y `newsletter.open=false`.
- Los errores solo guardan el tipo (`x-amzn-ErrorType`), nunca la dirección.
- No envía números.

### Alternativa: Amazon SES por SMTP (`ses-smtp`, altas y enlaces de gestión)

Para no dar al CMS claves generales de AWS: credenciales SMTP de SES que solo sirven para enviar. Módulos `app/lib/complex-facts/ses-smtp.server.ts` (protocolo y mensaje) y `smtp-socket.server.ts` (único que importa `cloudflare:sockets`, cargado de forma diferida en el primer envío real). El adaptador `ses` por HTTPS se conserva sin cambios.

```
COMPLEX_FACTS_EMAIL_ENABLED=true
COMPLEX_FACTS_EMAIL_PROVIDER=ses-smtp
COMPLEX_FACTS_SES_SMTP_USERNAME=...          # secreto
COMPLEX_FACTS_SES_SMTP_PASSWORD=...          # secreto
COMPLEX_FACTS_SES_REGION=eu-central-1        # obligatorio y fijo
COMPLEX_FACTS_SES_CONFIGURATION_SET=complex-facts   # obligatorio y fijo
COMPLEX_FACTS_FROM_EMAIL=Victoriano Izquierdo <facts@victoriano.me>
COMPLEX_FACTS_REPLY_TO=me@victoriano.me
```

- Solo `email-smtp.eu-central-1.amazonaws.com:465`, TLS desde el primer byte (`secureTransport: "on"`), nunca STARTTLS ni texto plano. `AUTH PLAIN`.
- Cada mensaje lleva `X-SES-CONFIGURATION-SET: complex-facts`, un único destinatario (sin nombre visible, listas ni saltos de línea) y el remitente y Reply-To fijos de arriba. Cabeceras extra solo ASCII y nunca reservadas (`Bcc`, `To`...).
- Una conexión por mensaje, sin reintentos, tiempo máximo de 15 s para toda la conversación. Si vence, se cierra el socket y no se reenvía: un envío incierto nunca sale dos veces.
- Si la región, el configuration set, el remitente, el Reply-To o un secreto no cuadran, el proveedor queda cerrado y `newsletter.open=false`.
- Errores: solo etapa y código SMTP (`smtp_auth_535`, `smtp_timeout`...). Nunca credenciales, direcciones ni el texto del servidor.
- Compilación: `cloudflare:sockets` es externo en `vite.config.ts` (`ssr.external` y `build.rollupOptions.external`) y queda como import en `build/server` y en el Worker de Pages. En local (Bun, tests y `vite dev`) nunca se carga: los tests inyectan un conector falso.

Prueba: `bun test tests/complex-facts-ses-smtp.test.ts` (servidor SMTP simulado, credenciales de ejemplo, sin red).

### Confirmación en dos pasos

En las dos webs, el formulario nuevo envía `lists_form=1` y un campo `lists` por opción elegida (`facts`, `blog`). El lector puede desmarcar cualquiera. Una selección vacía se rechaza sin guardar datos. Los formularios antiguos conservan la lista de origen. Un alta en una sola lista sigue el flujo de esa publicación.

Al solicitar las dos se envía un único correo de confirmación, por el canal de Complex Facts. No se toca ninguna suscripción activa. El enlace a `/subscriptions/confirm` identifica solo las listas que requieren confirmación. Abrirlo no escribe nada. El lector puede desmarcar una de las dos antes de confirmar. Solo se activan las que haya elegido y sigan pendientes para esa misma solicitud de las últimas 72 horas. La autorización para medir aperturas en Complex Facts es independiente y empieza desmarcada. Los correos del blog mantienen su medición habitual.

- `GET /complex-facts/newsletter/confirm?token=`: solo muestra la dirección enmascarada, la casilla opcional "Permito medir si abro los correos" (desmarcada) y el botón Confirmar. No escribe nada.
- `POST` con el mismo token: confirma solo si la firma es válida, no han pasado 72 h, el lector sigue `pending` y el token es de esa misma solicitud (caduca exactamente en `confirmationSentAt` + 72 h; una solicitud nueva, un envío fallido o una baja invalidan los enlaces anteriores). Guarda `openTracking` según la casilla.
- Una baja nunca se reactiva desde un enlace de confirmación antiguo. Repetir el POST tras confirmar no cambia la elección.
- El alta (`/api/v1/complex-facts/subscribe` y el formulario de facts.victoriano.me) ya no acepta `openTracking`: cualquiera puede escribir una dirección, así que solo el dueño del buzón elige la medición, al confirmar o después en la página de gestión.

### Clave de tokens propia (opcional)

`COMPLEX_FACTS_TOKEN_SECRET` (mín. 32 caracteres) firma los enlaces de confirmación y baja solo de Complex Facts. Si no existe, se usa `NEWSLETTER_TOKEN_SECRET`, como antes. Si existe pero es demasiado corta, la lista falla cerrada y no usa la clave general como respaldo. Siempre lleva el prefijo `complex-facts:`, con el mismo formato de token y las mismas rutas. Cambiar de clave invalida los enlaces firmados con la anterior. Como todavía no se ha enviado ningún correo de Complex Facts, hoy no afecta a nadie.

Prueba: `bun test tests/complex-facts-ses.test.ts` (todo simulado: claves de ejemplo, firma sin red, fetch falso).

## Suscripción y gestión (lectores)

Todo vive bajo `.victopress/newsletters/complex-facts/` (adaptador `complexFactsNewsletterStorage`, que rechaza cualquier otra clave). Nunca se mezcla con la lista del blog.

| Ruta en R2 (bajo el prefijo) | Contenido |
| --- | --- |
| `subscribers/<id>.json`, `indexes/` | Lector: estado, idioma, `openTracking` (`granted`/`denied`) y fechas. Registro del almacén compartido con campos extra. |
| `settings.json` | `{ version: 1, openTracking: { enabled, updatedAt } }`. Medición de aperturas desactivada por defecto. |
| `campaigns/<campaignId>.json` | Contrato de envío (abajo). Solo identificadores, nunca direcciones. |
| `opens/<campaignId>/<subscriberId>.json` | Aperturas estimadas (máx. 100 por lector, enfriamiento de 1 h). |
| `throttle/client-<hmac>.json`, `throttle/global-email.json` | Contadores por hora. El cliente se guarda como HMAC, nunca la IP. |

Rutas públicas (VictoPress):

- `POST /api/v1/complex-facts/subscribe`: `email`, `locale` (`es`/`en`), `website` (señuelo). `openTracking` se ignora. Doble opt-in: el alta queda `pending` hasta pulsar Confirmar en la página del enlace (72 h). Respuesta neutra 202 exista o no la dirección; un lector activo no puede ser modificado por terceros.
- `POST /api/v1/complex-facts/manage-link`: `email`, `locale`. Solo envía a lectores activos, con 10 min entre envíos y enlace válido 24 h. Respuesta siempre neutra 202.
- `GET|POST /complex-facts/newsletter/manage?token=`: idioma, permiso de medición (retirarlo borra sus aperturas) y baja.
- `/complex-facts/newsletter/confirm` (GET muestra, POST confirma y fija la medición elegida) y `/unsubscribe` (baja de un clic por `POST`, `List-Unsubscribe-Post`), bilingües según el idioma del lector.
- `GET /complex-facts/newsletter/open.gif?token=`: siempre un GIF transparente; solo cuenta si todo sigue permitido al abrir.

Límites: 8 peticiones por cliente y hora (429 con `Retry-After`) 120 correos de alta o gestión por hora en total y 1.000 por mes natural en UTC (respuesta neutra en ambos casos). La IP real llega de victoriano.me en `x-complex-facts-client-ip` solo si `x-complex-facts-proxy-key` coincide con `COMPLEX_FACTS_PROXY_SECRET` (mín. 32 caracteres, mismo valor en los dos proyectos). Sin ese secreto, todas las altas desde facts.victoriano.me comparten la IP de salida de Pages y, por tanto, el mismo cupo de 8 por hora.

Tope mensual (`COMPLEX_FACTS_LIMITS.emailsPerMonth`, `reserveComplexFactsMonthlyEmail` en `throttle.server.ts`):

- Cuenta cada solicitud de correo transaccional (confirmación de alta y enlace de gestión) en `throttle/monthly-email-YYYY-MM.json` (`{ version: 1, month, count }`). Las campañas no cuentan ni se bloquean.
- Se reserva antes de enviar con escritura condicional de R2 (`getVersionedText` + `putTextIfVersion`, etag). Solo se reintenta un conflicto limpio (hasta 5 veces). Si no se puede leer o escribir, el contador está dañado o el almacén no admite escrituras condicionales, falla cerrado y no se envía.
- La unidad no se devuelve nunca: un envío fallido o de resultado incierto cuenta y no se reintenta automáticamente.
- Al llegar al tope, el lector ve el mismo 202 neutro que cualquier otra alta o petición de gestión, esté o no en la lista. El mes cambia a las 00:00 UTC del día 1.
- En local con el adaptador de ficheros o la API S3 de R2 no hay escrituras condicionales, así que el alta queda cerrada. `complexFactsMonthlyEmailUsage(storage)` da el consumo del mes.

Admin privado (`requireAdminUser`, `no-store`, `noindex`):

- **Subscribers** abre `/admin/subscribers` en la zona privada. Se agrupan las dos listas por dirección, con una fila por correo y 50 filas por página. Se pueden buscar correos o nombres y filtrar por publicación, estado, idioma y permiso de aperturas de Complex Facts. Cada publicación conserva sus propios estados y fechas. La baja solo aparece si sigue vigente. Las fechas se muestran en hora de Madrid y las desconocidas aparecen como «Sin fecha».
- `/admin/subscribers/<id>` reúne los datos del blog y, si existe, la ficha de Complex Facts. El administrador puede editar el nombre del blog, cambiar el idioma de Complex Facts, retirar el permiso de medición o dar de baja al lector de Complex Facts. Solo el lector puede conceder el permiso. Las rutas antiguas de lectores remiten al mismo panel.
- **Eliminar** permite revisar los correos seleccionados y elegir una o ambas publicaciones. La operación requiere confirmación. Cada registro conserva solo una marca de eliminación con fecha bajo su clave anterior para impedir que una importación vuelva a activarlo. Se conservan las estadísticas de envíos previos. Una nueva alta requiere confirmación. Si hay escrituras simultáneas, se muestra el resultado y se debe revisar la selección antes de reintentar.
- `/admin/complex-facts/campaigns`: interruptor global de medición, límites explicados y tabla por envío. `/admin/complex-facts/campaigns/<id>`: aceptados por SES, medidos, aperturas únicas y totales, tasa (únicas / medidos) y fechas.

Límites de la medición: solo aperturas estimadas por píxel, nunca clics. Apple Mail Privacy Protection y otros abren imágenes solos (inflan), muchos clientes las bloquean (subestiman). La tasa se calcula solo sobre lectores con permiso expreso.

## Contrato de envío manual por SES

Desde el proceso local, con un `StorageAdapter` sobre el bucket y la configuración de `resolveComplexFactsNewsletterConfig(context, request)` (con `{ env }` y una `Request` a `https://photos.victoriano.me`, donde viven las rutas de los enlaces; `PUBLIC_NEWSLETTER_URL` tiene prioridad) (`app/lib/complex-facts/campaigns.server.ts`):

1. `createComplexFactsCampaign({ storage, issueSlug, locale, subject, label? })`. Id determinista `complexFactsCampaignId({ issueSlug, locale, label = "main" })`; idempotente. Fija `openTracking` según el interruptor global en ese momento.
2. Por cada lector activo: `complexFactsRecipientLinks({ storage, config, campaignId, subscriberId })` devuelve `unsubscribeUrl`, `manageUrl`, `openPixelUrl` (o `null`) y `headers` (`List-Unsubscribe`, `List-Unsubscribe-Post`). Solo hay `openPixelUrl` si la medición global está activa, la campaña la tiene, el lector está activo y dio permiso expreso. Si es `null`, no se inserta ninguna imagen. `complexFactsOpenPixelUrl(...)` da solo la URL (token `open`, 180 días).
3. Tras cada lote aceptado: `recordComplexFactsCampaignAccepted({ storage, campaignId, accepted: [{ subscriberId, acceptedAt?, messageId?, tracked }] })`, hasta 1000 por llamada, idempotente por lector. `tracked` debe ser `true` solo si se insertó el píxel.
4. Al terminar: `finishComplexFactsCampaign({ storage, campaignId, status: "sent" | "failed", failedCount? })`.

Contrato JSON de `campaigns/<id>.json`: `{ version: 1, id, issueSlug, locale, label, subject, provider: "ses", status: "sending" | "sent" | "failed", openTracking, createdAt, updatedAt, sentAt?, failedCount?, accepted: [{ subscriberId, acceptedAt, messageId?, tracked }] }`. Aperturas: `NewsletterOpenRecord` estándar en `opens/<campaignId>/<subscriberId>.json`.

Pruebas: `bun test tests/complex-facts-audience.test.ts` (memoria y firma falsas, sin red).

## Envío de los números

El blog general ya usa Resend. Para Complex Facts, [Broadcasts](https://resend.com/docs/dashboard/broadcasts/introduction) es una opción pendiente de autorización. Comprobar el remitente, el cupo real de contactos, la lista de exclusión y [los precios vigentes](https://resend.com/pricing) antes de transferir ninguna dirección. No reutilizar la lista del blog general.

Revisar el estado actual de las suscripciones en Substack, VictoPress y el proveedor. Enviar una sola versión por destinatario con enlace al otro idioma. Verificar las bajas de un clic y el enlace de baja del pie. Si se usa Broadcasts en HTML, incluir `{{{RESEND_UNSUBSCRIBE_URL}}}`. Conservar el identificador de campaña para evitar reintentos duplicados.

## victoriano.me

`functions/[[path]].ts` desvía los hosts de `FACTS_HOSTNAMES` (por defecto `facts.victoriano.me`) a `app/lib/facts-site.server.ts`: `/`, `/<slug>`, `/en/`, `/en/<slug>`, `/rss.xml`, `/en/rss.xml`, `/sitemap.xml`, `/robots.txt`, `POST /subscribe` y `/en/subscribe`, y `/gestionar` y `/en/manage` (formulario y `POST` para pedir el enlace de gestión). El formulario (ancla `#suscribirse` y `#subscribe`) y los enlaces de cabecera solo aparecen con `newsletter.open`. El formulario no ofrece medición: se elige al confirmar. Los feeds llevan el HTML completo en `content:encoded` con las imágenes originales. Cualquier otra ruta da 404. El host principal nunca llama a la API de Complex Facts. `VICTOPRESS_FACTS_API_URL` cambia el origen de la API.

## Cómo probar

1. VictoPress: `bun test tests/complex-facts.test.ts` (aislamiento, archivo limpio, bilingüe, `newsletter.open`, editor).
2. victoriano.me: `bun run typecheck && bun test && bun run build`, y luego
   `bunx wrangler pages dev ./build/client --port 8799 --binding FACTS_HOSTNAMES=facts.localhost --binding VICTOPRESS_FACTS_API_URL=<API de VictoPress>`;
   pedir con `curl -H "Host: facts.localhost" http://127.0.0.1:8799/` (y `/en/`, `/<slug>`, `/en/<slug>`, `/en/rss.xml`, `/sitemap.xml`).
3. Redirección: `curl -I http://127.0.0.1:8799/es/blog/2020/11/15/how-big-is-the-political-polarization-in-the-us-how-predictable-are-voters` da 301.
4. Admin: con `STORAGE_ADAPTER=local`, `bun run dev -- --port 5175` y `/admin/complex-facts`.

## Estado del despliegue

El dominio y el archivo se sirven en Pages. Los datos de suscripción ya se importaron al ámbito privado de Complex Facts en R2. No repetir la importación inicial. El alta pública sigue cerrada mientras no se configure la confirmación. Las campañas se aprueban por separado.

El despliegue inicial se hizo desde una compilación local. Confirmar que el código de los dos proyectos incorpora estos cambios antes de sustituirlo mediante un despliegue desde Git.
