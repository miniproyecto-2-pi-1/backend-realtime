# Señalización WebRTC de la videollamada (TS-03)

La videollamada de cada sala usa **WebRTC**: el video y el audio viajan **directo entre los navegadores**
(P2P), no pasan por nuestros servidores. Para que dos navegadores se conecten primero tienen que
intercambiar algunos datos. A eso se le llama **señalización**, y la hace este servidor con
Socket.IO, usando la misma conexión del chat.

Lo que se intercambia:

- **Oferta y respuesta SDP**: cada navegador describe qué video y audio va a enviar y en qué formato.
- **Candidatos ICE**: las direcciones de red por las que se le puede encontrar. Para conocer su
  dirección pública el navegador le pregunta a un servidor **STUN**. Si la red bloquea la conexión
  directa, se usa un servidor **TURN** como intermediario.

El código está en [`src/senalizacion.ts`](../src/senalizacion.ts) y la configuración en
[`src/config/video.ts`](../src/config/video.ts).

## Reglas

- **Malla P2P**: cada navegador se conecta con cada uno de los demás. Con N personas hay
  N × (N − 1) / 2 conexiones.
- **El participante de video es la conexión (`socket.id`), no la persona (`uid`)**: alguien con dos
  pestañas abiertas aparece como dos pares distintos.
- **Quien entra ofrece**: quien ENTRA a la videollamada inicia la conexión (envía la oferta) con
  cada par que ya estaba. Los que ya estaban solo responden. Así nunca se cruzan dos ofertas.
- **Videollamada ≠ chat**: se puede estar en la sala solo con chat. Para entrar a la videollamada hay
  que haber entrado antes a la sala con `unirse`. Al salir de la videollamada se sigue en el chat.
- **El servidor no lee las señales**: solo revisa que sean un objeto, que no pesen demasiado y que
  quien envía y quien recibe estén en esa videollamada. Luego las reenvía **solo** al destinatario.
  El contenido de las señales nunca se escribe en el log.

## Eventos

`Par = { socketId: string, uid: string, username: string, avatar: number, camara: boolean, microfono: boolean, pantalla?: true }`

`pantalla` solo viene (en `true`) mientras ese par comparte su pantalla.

Todos los eventos del navegador al servidor reciben un acuse `{ ok: boolean, error?: string, ... }`.
El texto de `error` se puede mostrar tal cual a la persona.

| Evento | Dirección | Datos | Cuándo / qué hace | Errores (`{ ok: false, error }`) |
|---|---|---|---|---|
| `webrtc:entrar` | navegador → servidor | `{ roomId, camara, microfono }` | Entra a la videollamada de una sala en la que ya está por `unirse`. Acuse: `{ ok: true, iceServers, pares }`, donde `pares` son los que ya estaban (sin incluir a quien entra). Si ya estaba, actualiza su estado y responde igual (idempotente): no se repite `webrtc:par-entro` y, si cambió la cámara o el micrófono, se emite `medios:estado`. | `"Primero debes entrar a la sala."` · `"La videollamada está llena (máximo N personas). Puedes seguir usando el chat."` · `"Los datos enviados no son válidos."` |
| `webrtc:senal` | navegador → servidor | `{ roomId, para, senal }` | Reenvía una oferta, respuesta o candidato ICE **solo** a `para` (un `socketId`). Acuse: `{ ok: true }`. | `"Esa persona ya no está en la videollamada."` (quien envía o `para` no están en la videollamada de esa sala, o `para` es uno mismo) · `"La señal no es válida: debe ser un objeto."` · `"La señal es demasiado grande (máximo 64 KB)."` · `"Estás enviando demasiadas señales. Espera unos segundos e intenta de nuevo."` · `"Los datos enviados no son válidos."` |
| `medios:estado` | navegador → servidor | `{ roomId, camara, microfono }` | Guarda el estado de cámara y micrófono y lo emite a toda la videollamada, incluido quien lo envía. Acuse: `{ ok: true }`. | `"No estás en la videollamada de esta sala."` · `"Los datos enviados no son válidos."` |
| `pantalla:estado` | navegador → servidor | `{ roomId, compartiendo }` | Empieza o deja de compartir la pantalla. Una persona a la vez. Lo emite a toda la videollamada, incluido quien lo envía. Acuse: `{ ok: true }`. | `"<nombre> ya está compartiendo su pantalla. Espera a que termine."` · `"No estás en la videollamada de esta sala."` · `"Los datos enviados no son válidos."` |
| `pantalla:estado` | servidor → navegador | `{ roomId, socketId, compartiendo }` | A todos los de la videollamada cuando alguien empieza o deja de compartir. | — |
| `webrtc:salir` | navegador → servidor | `{ roomId }` | Sale de la videollamada (sigue en el chat). Si no estaba, también responde `{ ok: true }`. | `"Los datos enviados no son válidos."` |
| `webrtc:par-entro` | servidor → navegador | `{ roomId, par: Par }` | A los que ya estaban, cuando alguien entra. **No** se le envía a quien entra. | — |
| `webrtc:senal` | servidor → navegador | `{ roomId, de, senal }` | Al destinatario de una señal. `de` es el `socketId` de quien la envió. | — |
| `webrtc:par-salio` | servidor → navegador | `{ roomId, socketId }` | A los que quedan cuando alguien sale de la videollamada: por `webrtc:salir`, por `salir` del chat, por desconexión o porque la sala fue eliminada. Hay que cerrar la conexión con ese par. | — |
| `medios:estado` | servidor → navegador | `{ roomId, socketId, camara, microfono }` | A todos los de la videollamada cuando alguien cambia su cámara o micrófono. | — |

Si algo falla por dentro, el acuse es `{ ok: false, error: "No pudimos completar la acción. Intenta de nuevo." }`.

### Salidas implícitas

Además de `webrtc:salir`, una conexión sale de la videollamada (y los demás reciben `webrtc:par-salio`) cuando:

- envía `salir` (sale de la sala del chat);
- se desconecta (cierra la pestaña, se le cae internet);
- la sala se elimina (antes del `sala-eliminada` de siempre).

En todos los casos se borra su entrada de memoria. Cuando la videollamada queda vacía, también se
borra la sala, y al desconectarse se borra el conteo de señales de esa conexión.

## Cómo se conectan 3 participantes

Las líneas punteadas son señalización (pasan por el servidor). Las gruesas son video y audio, directos
entre navegadores. STUN/TURN solo ayudan a que esas conexiones directas funcionen.

```mermaid
flowchart LR
    subgraph Nube
        RT["backend-realtime<br/>(Socket.IO)"]
        STUN["Servidor STUN<br/>¿cuál es mi IP pública?"]
        TURN["Servidor TURN<br/>(intermediario si la red bloquea P2P)"]
    end

    A["Navegador A"]
    B["Navegador B"]
    C["Navegador C"]

    A -.-|"señales (SDP, ICE)"| RT
    B -.-|"señales (SDP, ICE)"| RT
    C -.-|"señales (SDP, ICE)"| RT

    A <==>|"video y audio P2P"| B
    B <==>|"video y audio P2P"| C
    A <==>|"video y audio P2P"| C

    A -.-|"consulta"| STUN
    B -.-|"consulta"| STUN
    C -.-|"consulta"| STUN
    C -.-|"solo si hace falta:<br/>relevo de medios"| TURN
```

## Secuencia: entrar, conectar, cambiar la cámara y salir

A ya está en la videollamada y entra B. Ambos ya hicieron `unirse` a la sala.

```mermaid
sequenceDiagram
    autonumber
    participant A as Navegador A (ya estaba)
    participant S as backend-realtime
    participant B as Navegador B (entra)

    B->>S: webrtc:entrar { roomId, camara, microfono }
    S-->>B: acuse { ok: true, iceServers, pares: [A] }
    S->>A: webrtc:par-entro { roomId, par: B }

    Note over B: B entró, así que B ofrece a cada par que ya estaba
    B->>S: webrtc:senal { para: A, senal: oferta SDP }
    S->>A: webrtc:senal { de: B, senal: oferta SDP }
    A->>S: webrtc:senal { para: B, senal: respuesta SDP }
    S->>B: webrtc:senal { de: A, senal: respuesta SDP }

    par Candidatos ICE (en ambos sentidos, varias veces)
        B->>S: webrtc:senal { para: A, senal: candidato }
        S->>A: webrtc:senal { de: B, senal: candidato }
    and
        A->>S: webrtc:senal { para: B, senal: candidato }
        S->>B: webrtc:senal { de: A, senal: candidato }
    end

    A--)B: video y audio P2P (directo, no pasa por el servidor)

    B->>S: medios:estado { roomId, camara: false, microfono: true }
    S->>A: medios:estado { socketId: B, camara: false, microfono: true }
    S->>B: medios:estado { socketId: B, camara: false, microfono: true }

    B->>S: webrtc:salir { roomId }
    S-->>B: acuse { ok: true }
    S->>A: webrtc:par-salio { roomId, socketId: B }
    Note over A: A cierra su conexión con B y deja de mostrarlo
```

## Compartir pantalla (US-14) y estados (US-13)

- **La imagen no pasa por el servidor.** El navegador cambia la pista de video que ya envía por la de la
  pantalla (`RTCRtpSender.replaceTrack`), sin cortar la llamada ni volver a negociar. Al detener, vuelve a
  poner la pista de la cámara si estaba encendida.
- **Orden recomendado:** pedir la pantalla (`getDisplayMedia`), enviar `pantalla:estado` y, solo si responde
  `ok`, cambiar la pista. Si responde error, detener la pantalla y mostrar el mensaje.
- **Quien llega tarde** recibe en `pares` la cámara, el micrófono y `pantalla` de cada persona.
- **Si quien comparte sale**, cierra la pestaña o se le cae internet, llega `webrtc:par-salio` y el turno queda
  libre. Al reconectarse hay que volver a entrar y, si sigue compartiendo, volver a enviar `pantalla:estado`.
- **Una pantalla a la vez** es una decisión nuestra (la historia no lo define).

## Límites

| Límite | Valor | Por qué |
|---|---|---|
| Personas por videollamada | `MAX_PARTICIPANTES_VIDEO` (por defecto **6**) | Ver abajo. Quien llega con la videollamada llena puede seguir en el chat. |
| Tamaño de una señal | **64 KB** (en bytes, al pasarla a JSON) | Una oferta SDP normal pesa entre 3 y 10 KB y un candidato menos de 1 KB. Con esto se evita que alguien use el servidor para mover datos grandes. |
| Frecuencia de señales | **300 cada 10 segundos** por conexión | Al conectarse con 5 pares, un navegador envía unas pocas decenas de señales (1 oferta o respuesta y entre 5 y 20 candidatos por par). 300 deja margen para reconexiones sin permitir que alguien sature el servidor. En el log queda un solo aviso por ventana. |
| `roomId` y `para` | texto de 1 a 200 caracteres | Validación básica. |

### Por qué la malla sirve hasta unas 6 personas

En una malla cada navegador envía su video **por separado a cada uno de los demás**. Con N personas,
cada una sube N − 1 copias de su video y baja N − 1 videos:

| Personas | Conexiones en total | Copias que sube cada navegador | Subida aproximada por persona (≈ 0,5 Mbps por video) |
|---|---|---|---|
| 2 | 1 | 1 | 0,5 Mbps |
| 4 | 6 | 3 | 1,5 Mbps |
| 6 | 15 | 5 | 2,5 Mbps |
| 10 | 45 | 9 | 4,5 Mbps |

La subida de una conexión de casa o de un celular suele estar entre 2 y 10 Mbps, y además cada
video extra le cuesta CPU y batería a cada dispositivo. Por eso, hasta unas 6 personas la malla
funciona bien sin servidor de medios. Para salas más grandes habría que usar un servidor que reciba
un solo video de cada persona y lo reparta (SFU), y eso está fuera del alcance de este proyecto.

## Configuración (variables de entorno)

| Variable | Obligatoria | Por defecto | Qué es |
|---|---|---|---|
| `ICE_STUN_URLS` | no | `stun:stun.l.google.com:19302` | Servidores STUN separados por coma. Deben empezar con `stun:` o `stuns:`. |
| `ICE_TURN_URLS` | no | — | Servidores TURN separados por coma (`turn:` o `turns:`). |
| `ICE_TURN_USERNAME` | no | — | Usuario del TURN. |
| `ICE_TURN_CREDENTIAL` | no | — | Contraseña del TURN. **Nunca** va en el código ni en el repositorio. |
| `MAX_PARTICIPANTES_VIDEO` | no | `6` | Máximo de conexiones en la videollamada de una sala. Entero ≥ 2. |

- El TURN solo se usa si están las **tres** variables `ICE_TURN_*`. Si falta alguna, el servidor
  arranca solo con STUN y escribe en el log una advertencia que dice cuál falta, sin mostrar la clave.
- Si una dirección no empieza como debe o `MAX_PARTICIPANTES_VIDEO` no es válido, el servidor **no
  arranca** y dice qué variable revisar.
- Los `iceServers` se envían al navegador en el acuse de `webrtc:entrar`, para que los use al crear
  sus conexiones. Ojo: quien está en la videollamada puede ver el usuario y la contraseña del TURN,
  como pasa con cualquier TURN configurado así. Por eso conviene usar credenciales propias del
  proyecto y con límite de uso.

## Log del servidor

Se registran, con `sala`, `socketId` y `uid`:

- entradas a la videollamada (`[video] Entró a la videollamada.`) con cuántos hay;
- salidas (`[video] Salió de la videollamada (motivo).`) con cuántos quedan;
- rechazos por validación (`[video] webrtc:senal rechazado: motivo.`).

Nunca se escriben el contenido de las señales ni las credenciales TURN.

## Pruebas

```bash
npm test
```

- `test/senalizacion.test.ts`: la señalización contra un servidor Socket.IO real con clientes reales
  (entrar en orden, sala llena, señales, límites, `medios:estado`, salidas, pestañas del mismo uid y
  entradas y salidas en desorden).
- `test/salas-video.test.ts`: `salas.ts` real con un Firestore falso en memoria (`salir`,
  desconexión y sala eliminada sacan de la videollamada, y el chat funciona igual).
- `test/video-config.test.ts`: configuración ICE con y sin TURN.

En las pruebas la autenticación con Firebase se reemplaza dentro de los archivos de prueba. El código
de la app no tiene ningún atajo para saltársela.
