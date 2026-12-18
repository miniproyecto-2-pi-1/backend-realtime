# backend-realtime

Servidor de tiempo real del Salón de Estudio Colaborativo (Mini-proyecto 2).
Usa Socket.io (WebSockets) para el chat de cada sala, para saber quién está conectado y para la
señalización de la videollamada (WebRTC).

Es un servicio aparte de `backend-api`: la API atiende peticiones normales (perfil, salas) y este
servidor mantiene conexiones abiertas para que los mensajes lleguen al instante.

## Cómo funciona, en corto

1. El navegador se conecta mandando su **ID token** de Firebase. Si el token no sirve, se rechaza.
2. El navegador envía `unirse` con el ID de la sala. El servidor comprueba que la sala exista.
3. El navegador envía `mensaje`. El servidor lo guarda en Firestore y lo reenvía **solo** a esa sala.
4. Cada vez que alguien entra o sale, el servidor envía `presencia` con la lista de personas.

## Eventos (el contrato con el frontend)

Del navegador al servidor. Todos reciben una respuesta (`{ ok: true }` o `{ ok: false, error }`):

| Evento | Datos | Qué hace |
|---|---|---|
| `unirse` | `{ roomId }` | Entra a la sala si existe y si el anfitrión lo permite (ver «Participar y moderar») |
| `mensaje` | `{ roomId, texto, respondeA? }` | Guarda y reenvía el mensaje a la sala. Máximo 1000 caracteres y 10 mensajes cada 10 segundos por persona. `respondeA` es el ID de un mensaje de esa sala: si no existe responde `ok: false` |
| `salir` | `{ roomId }` | Sale de la sala (la conexión sigue abierta) |

Del servidor al navegador:

| Evento | Datos | Cuándo llega |
|---|---|---|
| `mensaje` | `{ id, uid, username, texto, creadoEn, respondeA? }` | Alguien de la sala escribió. `respondeA` (si responde a otro mensaje) es `{ id, uid, username, texto }` del original, con el texto cortado a 120 caracteres |
| `presencia` | `{ roomId, personas: [{ uid, username, avatar }] }` | Alguien entró o salió |
| `sala-actualizada` | `{ roomId, nombre }` | El anfitrión cambió el nombre de la sala |
| `mensaje-fijado` | `{ roomId, mensaje }` | Cambió el mensaje fijado arriba del chat. `mensaje` es `{ id, uid, username, texto, creadoEn }`, o `null` si ya no hay ninguno. También llega al entrar a la sala |
| `sala-eliminada` | `{ roomId }` | La sala fue eliminada; se desconecta a sus participantes |

Los mensajes se guardan en Firestore en `rooms/{roomId}/messages`.
Mientras haya participantes conectados, el servidor escucha el documento de la sala en Firestore
para notificar cambios de nombre o eliminación. El listener se cierra cuando sale la última persona.

## Videollamada (TS-03)

El video y el audio viajan **directo entre los navegadores** (P2P, en malla: cada uno con cada uno).
Este servidor solo pasa los mensajes para que se encuentren (ofertas SDP y candidatos ICE) y avisa
quién entra, quién sale y quién apagó la cámara o el micrófono.

- Para entrar a la videollamada primero hay que estar en la sala (`unirse`). Se puede estar solo en el chat.
- Cada participante de video es una conexión (`socket.id`): dos pestañas son dos participantes.
- Quien entra le envía la oferta a cada uno de los que ya estaban.
- Máximo `MAX_PARTICIPANTES_VIDEO` personas por sala (6 por defecto).

| Evento | Dirección | Datos |
|---|---|---|
| `webrtc:entrar` | navegador → servidor | `{ roomId, camara, microfono }` → acuse `{ ok, iceServers, pares }` |
| `webrtc:senal` | navegador → servidor | `{ roomId, para, senal }` |
| `medios:estado` | navegador → servidor | `{ roomId, camara, microfono }` |
| `pantalla:estado` | navegador → servidor | `{ roomId, compartiendo }`. Una sola persona comparte a la vez; si otra lo intenta, responde con su nombre |
| `webrtc:salir` | navegador → servidor | `{ roomId }` |
| `webrtc:par-entro` | servidor → navegador | `{ roomId, par }` |
| `webrtc:senal` | servidor → navegador | `{ roomId, de, senal }` |
| `webrtc:par-salio` | servidor → navegador | `{ roomId, socketId }` |
| `medios:estado` | servidor → navegador | `{ roomId, socketId, camara, microfono }` |
| `pantalla:estado` | servidor → navegador | `{ roomId, socketId, compartiendo }`. Quien entra tarde ve `pantalla: true` en la persona que comparte |

Contrato completo (errores, límites y diagramas): [docs/senalizacion-webrtc.md](docs/senalizacion-webrtc.md).

## Participar y moderar

| Evento | Dirección | Datos | Qué hace |
|---|---|---|---|
| `mano:estado` | navegador → servidor | `{ roomId, levantada }` | Levanta o baja mi mano |
| `manos` | servidor → sala | `{ roomId, manos: uid[] }` | Manos levantadas, en orden de llegada. También llega siempre al entrar |
| `reaccion` | navegador → servidor | `{ roomId, emoji }` | 👍 👏 ❤️ 😂 😮 🎉. Máximo 10 cada 10 segundos por persona |
| `reaccion` | servidor → sala | `{ roomId, uid, username, emoji }` | Alguien reaccionó |
| `anfitrion:silenciar` | navegador → servidor | `{ roomId, uid }` | Le llega `anfitrion:silenciado { roomId }` a esa persona y su navegador apaga el micrófono |
| `anfitrion:apagar-camara` | navegador → servidor | `{ roomId, uid }` | Le llega `anfitrion:camara-apagada { roomId }` a esa persona y su navegador apaga la cámara |
| `anfitrion:fijar-mensaje` | navegador → servidor | `{ roomId, mensajeId? }` | Solo el anfitrión. Fija ese mensaje (debe existir en la sala) arriba del chat; sin `mensajeId` quita el fijado. Se guarda en la sala (`mensajeFijado`) y a todos les llega `mensaje-fijado` |
| `anfitrion:detener-pantalla` | navegador → servidor | `{ roomId, uid }` | Libera el turno, avisa con `pantalla:estado` y le llega `anfitrion:pantalla-detenida { roomId }` |
| `anfitrion:bajar-mano` | navegador → servidor | `{ roomId, uid }` | Baja la mano de otra persona |
| `anfitrion:expulsar` | navegador → servidor | `{ roomId, uid }` | Le llega `expulsado { roomId }` y sale del chat y del video. No puede volver |
| `anfitrion:readmitir` | navegador → servidor | `{ roomId, uid }` | Deja volver a alguien expulsado |
| `anfitrion:sala-espera` | navegador → servidor | `{ roomId, activa }` | Activa o desactiva la sala de espera. Al desactivarla entran todos los que esperaban |
| `anfitrion:admitir` | navegador → servidor | `{ roomId, uid, aceptar }` | Le llega `espera:resuelta { roomId, admitida }`; si es `true`, vuelve a enviar `unirse` |
| `moderacion:estado` | servidor → anfitrión | `{ roomId, salaEspera, esperando, expulsados }` | Al entrar y en cada cambio. Solo lo recibe el anfitrión |

- Las acciones `anfitrion:*` de otra persona se rechazan con «Solo el anfitrión puede hacer esto.». El permiso se
  revisa en el servidor, con el `ownerUid` de la sala.
- `unirse` puede responder `{ ok: false, codigo: "EN_ESPERA" | "EXPULSADO", error }`.
- **Nadie puede encender el micrófono ni la cámara de otro**, por privacidad. Silenciar depende del navegador de esa persona: el
  audio va directo entre los participantes y el servidor no lo puede cortar. A quien insista se le puede sacar.
- `salaEspera`, `admitidos` y `expulsados` se guardan en `rooms/{roomId}`: sobreviven a un reinicio, y `backend-api`
  los usa para no entregar el historial. Las manos y las reacciones solo viven en memoria.

## Probarlo en tu computador

```bash
npm install
cp .env.example .env     # llena los valores de Firebase
npm run dev
```

Comprobar que está vivo: abrir http://localhost:3001/health

## Pruebas

```bash
npm test            # pruebas automáticas (Vitest), no necesitan Firebase ni .env
npm run typecheck   # revisa los tipos del código y de las pruebas
```

Las pruebas levantan un servidor Socket.IO de prueba en un puerto libre y conectan clientes reales.

## Variables de entorno

Ver `.env.example`.

| Variable | Obligatoria | Para qué |
|---|---|---|
| `PORT` | no (3001) | Puerto (en Render lo asigna la plataforma) |
| `CORS_ORIGINS` | no | Orígenes del frontend, separados por coma |
| `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, `FIREBASE_PRIVATE_KEY` | sí | Las mismas claves de Firebase que usa `backend-api` |
| `ICE_STUN_URLS` | no (`stun:stun.l.google.com:19302`) | Servidores STUN, separados por coma |
| `ICE_TURN_URLS`, `ICE_TURN_USERNAME`, `ICE_TURN_CREDENTIAL` | no | Servidor TURN. Si falta alguna de las tres, solo se usa STUN y sale una advertencia en el log |
| `MAX_PARTICIPANTES_VIDEO` | no (6) | Máximo de personas en la videollamada de una sala |

En Render, las variables de la videollamada se configuran en *Environment* del servicio. La
credencial del TURN nunca se sube al repositorio.

## Docker

```bash
docker build -t backend-realtime .
docker run --env-file .env -p 3001:3001 backend-realtime
```

## Ramas

Una rama por historia, salida de `develop`, y un pull request hacia `develop`. Nadie sube directo a `main`.
