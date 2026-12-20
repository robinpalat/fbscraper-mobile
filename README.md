# FBScraper Mobile

PWA estática para vincular un dispositivo Android con FBScraper (Debian) y
recibir notificaciones Web Push. Es un proyecto frontend independiente: no
contiene código del motor Debian, no tiene backend propio y no acepta
conexiones entrantes hacia Debian.

La suscripción se genera en el navegador y la vinculación se transfiere
manualmente a Debian mediante QR/JSON.

## Estructura

```text
.
├── index.html
├── manifest.webmanifest
├── service-worker.js
├── .nojekyll
├── .github/workflows/pages.yml   # publica este repositorio en GitHub Pages
├── src/
│   ├── app.js            # interfaz y orquestación
│   ├── push.js           # soporte, permiso, Service Worker y suscripción
│   ├── subscription.js   # device_id, VAPID, formato de vinculación y validación
│   ├── config.js         # clave pública VAPID y rutas relativas
│   └── vendor/
│       ├── qrcode.js     # qrcode-generator 2.0.4 (MIT)
│       └── qrcode.NOTICE.md
├── styles/main.css
├── assets/               # iconos PWA
├── tests/                # pruebas con node:test
└── package.json          # solo scripts; sin dependencias ni build
```

## Requisitos

- Navegador con Service Workers, Push API y Notificaciones (Android Chrome).
- HTTPS o `localhost` para que el Service Worker sea válido.
- Node 20 o superior solo para ejecutar las pruebas.

## Configuración VAPID

Edita `src/config.js`:

```js
export const VAPID_PUBLIC_KEY = "<clave pública VAPID>";
```

- Es la clave **pública** del par VAPID configurado en Debian. Debe coincidir
  con la clave privada instalada allí; si no coinciden, el servicio de push
  rechazará las entregas.
- Nunca copies la clave privada a este proyecto.
- Con el valor vacío, la interfaz muestra un aviso y el botón de activación
  permanece deshabilitado.
- No hay claves de producción en el repositorio.

## Ejecutar localmente

Desde la raíz de este repositorio:

```bash
python3 -m http.server 8080
# abrir http://localhost:8080/
```

Para simular la subruta de un proyecto de GitHub Pages, sirve el directorio
padre y abre `http://localhost:8080/fbscraper-mobile/`.

`localhost` es un contexto seguro: el Service Worker se registra con alcance
`./`. El permiso de notificaciones se solicita solo al pulsar «Activar
notificaciones».

## Pruebas

```bash
npm test        # node --test tests/
```

Sin dependencias npm: el generador de QR está vendorizado y las pruebas usan
`node:test`. Cubren:

- Formato de vinculación v1 y validación.
- Correspondencia exacta entre el texto del QR y el JSON mostrado/exportado.
- Conversión de claves de suscripción y de la clave VAPID.
- Permisos denegados y ausencia de Service Worker/Push API.
- Payloads válidos, inválidos e incompletos.
- Deduplicación por `event_id` y política sin `event_id`.
- Rutas relativas y manifest.
- Comportamiento de `notificationclick` (enfocar o abrir).
- Manifest válido, iconos existentes con tamaño correcto y recursos de
  `index.html` presentes.

## Vinculación

1. En Android: activar notificaciones y aceptar el permiso.
2. La PWA crea la suscripción del navegador y muestra QR + JSON.
3. Transferir el JSON a Debian (portapapeles, archivo, mensajería local).
4. En FBScraper Debian: Configuración → Notificaciones Android (Web Push) →
   pegar el JSON → «Vincular dispositivo».
5. La PWA no muestra la vinculación como confirmada hasta que el usuario lo
   indique manualmente; el envío real depende de Debian.

## Contrato con Debian

El JSON generado tiene el formato `fbscraper-push` versión 1:

```json
{
  "format": "fbscraper-push",
  "version": 1,
  "device_id": "android-…",
  "name": "Pixel 8",
  "endpoint": "https://…",
  "keys": { "p256dh": "<base64url>", "auth": "<base64url>" }
}
```

Validaciones locales (la autoridad final es Debian):

- `device_id`: 1–64 caracteres `[A-Za-z0-9._:-]`, empezando por alfanumérico.
- `endpoint`: HTTPS, puerto 443, sin credenciales, host no local/privado.
- `p256dh`: base64url de 65 bytes, punto P-256 sin comprimir.
- `auth`: base64url de 16 bytes.
- `name`: opcional, máximo 120 caracteres.

## Recepción y deduplicación

`service-worker.js` es un Service Worker clásico y autocontenido:

- `push`: interpreta el payload; si es inválido muestra una notificación
  genérica sin romper el worker.
- Deduplica por `event_id` con IndexedDB (30 días de retención). Si IndexedDB no
  está disponible, deduplica solo durante la vida del worker.
- Si el payload no trae `event_id`, **no se inventa uno**: no se deduplica y se
  muestra cada notificación.
- `notificationclick`: enfoca la PWA abierta o la abre en la raíz del alcance
  desplegado.

## GitHub Pages

- Repositorio: `https://github.com/robinpalat/fbscraper-mobile`
- URL esperada: `https://robinpalat.github.io/fbscraper-mobile/`
- Workflow: `.github/workflows/pages.yml` publica la raíz de este repositorio
  mediante GitHub Actions.

### Compatibilidad

- GitHub Pages sirve `.webmanifest` como `application/manifest+json` y `.js`
  como `application/javascript`; no permite personalizar MIME por archivo.
- `start_url`, `scope`, iconos, Service Worker e importaciones usan rutas
  relativas (`./`), por lo que funcionan bajo la subruta `/fbscraper-mobile/`.
- `upload-pages-artifact` excluye `.git` y `.github` del artefacto.
- `.nojekyll` evita procesamiento Jekyll innecesario.
- Si el manifest se sirviera con un MIME no JSON, la alternativa es renombrarlo
  a `manifest.json` y actualizar el `<link rel="manifest">`.

### Procedimiento de publicación

Requiere autorización expresa antes del primer commit/push:

1. Configurar `VAPID_PUBLIC_KEY` en `src/config.js`.
2. Commit y push a `main`.
3. En GitHub: Settings → Pages → Build and deployment → Source:
   **GitHub Actions**.
4. Ejecutar el workflow (automático en push o manual con `workflow_dispatch`).
5. Verificar HTTPS y que `index.html`, `manifest.webmanifest`,
   `service-worker.js` e iconos responden 200.
6. En Chrome Android: abrir la URL → menú → «Instalar aplicación».
7. Verificar Service Worker activo con alcance de la subruta, permiso
   solicitado tras la acción explícita y suscripción creada.

Firefox local no se considera prueba suficiente de Web Push real en Android.
La prueba definitiva requiere un Android con la PWA instalada y una clave VAPID
real compartida con Debian.

## Limitaciones conocidas

- No lee QR como imagen: el QR se muestra en el teléfono y el JSON se pega en
  Debian.
- Sin backend ni registro remoto.
- Sin claves VAPID reales en el repositorio.
- La entrega depende del servicio push del navegador y de Doze en Android.
- La semántica de Debian es «al menos una vez»: la deduplicación de la PWA es
  necesaria, no opcional.
