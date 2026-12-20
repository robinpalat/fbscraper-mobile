# FBScraper Mobile

### Las notificaciones de FBScraper, directamente en tu Android.

FBScraper Mobile es una aplicación web instalable (PWA) que permite recibir en un teléfono Android las notificaciones enviadas por **FBScraper**, el sistema de monitoreo que se ejecuta en un equipo Linux.

Cuando FBScraper detecta una novedad, puede enviar una notificación al teléfono. No necesitas mantener abierta la aplicación ni tener el ordenador delante.

**FBScraper trabaja en Linux. FBScraper Mobile te mantiene informado desde Android.**

![FBScraper Mobile: comunicación entre Linux y Android](docs/images/fbscraper-mobile-overview.png)

---

## ¿Qué puedes hacer?

- Recibir notificaciones push de FBScraper en Android.
- Consultar los avisos desde el teléfono.
- Instalar FBScraper Mobile como una aplicación, sin descargarla desde Play Store.
- Vincular el teléfono con tu instalación de FBScraper mediante un código QR o un archivo JSON.

FBScraper Mobile es el complemento móvil del sistema. No ejecuta búsquedas ni reemplaza el motor de monitoreo de Linux.

## Cómo funciona

La aplicación utiliza Web Push para recibir notificaciones en Android, incluso cuando la PWA no está abierta.

El trabajo de monitoreo continúa ejecutándose en Linux. El teléfono recibe los avisos a través del servicio de notificaciones del navegador.

```mermaid
flowchart LR
    A["FBScraper<br/>Linux"] --> B["Servicio Web Push"]
    B --> C["Android<br/>FBScraper Mobile"]
    C --> D["Notificación"]
```

La vinculación entre ambos dispositivos se realiza una sola vez:

```mermaid
flowchart TD
    A["Abrir FBScraper Mobile"] --> B["Activar notificaciones"]
    B --> C["Conceder permiso en Android"]
    C --> D["Generar suscripción"]
    D --> E["Mostrar QR y JSON"]
    E --> F["Transferir los datos a Linux"]
    F --> G["Vincular dispositivo en FBScraper"]
    G --> H["Dispositivo vinculado"]
```

## Instalación en Android

No es necesario instalar una aplicación Android tradicional.

1. Abre el siguiente sitio desde **Google Chrome en Android**:

   https://robinpalat.github.io/fbscraper-mobile/

2. Abre el menú de Chrome.
3. Selecciona **Instalar aplicación** o **Añadir a pantalla de inicio**, según la opción que muestre tu navegador.
4. Confirma la instalación.

FBScraper Mobile quedará disponible desde la pantalla de inicio, como cualquier otra aplicación.

## Vincular el teléfono con FBScraper

Después de instalar la PWA:

1. Abre FBScraper Mobile.
2. Activa las notificaciones.
3. Acepta el permiso de notificaciones de Android.
4. La aplicación generará una suscripción de notificaciones.
5. Aparecerá un código QR y también los datos en formato JSON.
6. Transfiere esos datos al equipo Linux.

En FBScraper, abre:

**Configuración → Notificaciones Android (Web Push) → Vincular dispositivo**

Pega el contenido JSON y confirma la vinculación.

Una vez completado el proceso, FBScraper podrá enviar notificaciones a ese teléfono.

> La PWA genera los datos de vinculación, pero no puede confirmar por sí sola que Linux haya completado el registro. La vinculación se realiza desde FBScraper.

## Requisitos

| Elemento | Requisito |
|---|---|
| Teléfono | Android |
| Navegador | Google Chrome compatible con PWA y Web Push |
| Conexión | Internet para recibir notificaciones |
| Sitio | Acceso mediante HTTPS |
| Servidor | FBScraper funcionando en Linux |
| Permisos | Notificaciones habilitadas en Android |

La recepción de notificaciones depende también del servicio de envío push y de las políticas de ahorro de batería del dispositivo.

## Privacidad y seguridad

FBScraper Mobile no necesita una cuenta propia ni un servidor adicional para almacenar las suscripciones.

La suscripción se genera en el navegador y se transfiere manualmente a FBScraper en Linux.

La clave pública VAPID permite identificar al servidor que envía las notificaciones. La clave privada correspondiente debe permanecer protegida en la instalación de FBScraper y nunca debe publicarse en este repositorio.

## Limitaciones conocidas

- La aplicación no puede escanear una imagen QR desde sí misma; también ofrece el contenido JSON para realizar la vinculación.
- La PWA no administra directamente los monitores ni ejecuta búsquedas.
- La entrega de notificaciones depende de los servicios Web Push y de las condiciones de funcionamiento de Android.
- Android puede retrasar algunas notificaciones por sus políticas de ahorro de energía.
- La vinculación debe completarse desde la instalación de FBScraper en Linux.

## Proyecto

**Repositorio:**  
https://github.com/robinpalat/fbscraper-mobile

**Aplicación:**  
https://robinpalat.github.io/fbscraper-mobile/

FBScraper Mobile forma parte de FBScraper y está desarrollado como un proyecto independiente de la aplicación de escritorio.

---


