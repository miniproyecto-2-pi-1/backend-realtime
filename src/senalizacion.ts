// Señalización WebRTC de la videollamada (TS-03).
//
// El video y el audio NO pasan por este servidor: viajan directo entre los navegadores (P2P).
// Este servidor solo hace de "mensajero" para que dos navegadores se pongan de acuerdo:
//   - la oferta y la respuesta SDP (qué video y audio va a enviar cada uno),
//   - los candidatos ICE (por qué direcciones de red se pueden encontrar).
//
// Malla P2P: cada navegador se conecta con cada uno de los demás.
// Para que dos navegadores no se envíen ofertas al mismo tiempo, la regla es:
//   quien ENTRA a la videollamada inicia la conexión con cada par que ya estaba;
//   los que ya estaban solo responden.
//
// Cada participante de video se identifica con su socket.id (no con el uid), porque una misma
// persona puede tener varias pestañas abiertas y cada pestaña es una conexión distinta.
//
// Estar en la videollamada es distinto de estar en la sala: se puede estar solo en el chat.
// Por eso hay eventos propios para entrar y salir de la videollamada.
//
// Este módulo no conoce Firestore: recibe por parámetro lo que necesita (ver DependenciasSenalizacion).

import type { Server, Socket } from "socket.io";
import type { ServidorIce } from "./config/video.js";

export type Persona = { uid: string; username: string; avatar: number };

// Lo que el resto de la sala sabe de cada participante de video.
// «pantalla» solo aparece (en true) mientras esa conexión comparte su pantalla (US-14).
export type Par = Persona & { socketId: string; camara: boolean; microfono: boolean; pantalla?: true };

type Acuse = { ok: boolean; error?: string } & Record<string, unknown>;
type Responder = (resultado: Acuse) => void;

// Solo lo necesario para escribir en el log (en las pruebas se pasa uno silencioso).
export type Registro = Pick<Console, "info" | "warn" | "error">;

export type DependenciasSenalizacion = {
  io: Server;
  config: { iceServers: ServidorIce[]; maxParticipantes: number };
  // Devuelve los datos de la persona si esa conexión ya entró a la sala con «unirse»; si no, undefined.
  personaEnSala: (socketId: string, sala: string) => Persona | undefined;
  registro?: Registro;
};

// Límites (ver docs/senalizacion-webrtc.md).
export const MAXIMO_BYTES_SENAL = 64 * 1024; // una oferta SDP normal pesa entre 3 y 10 KB
export const MAXIMO_SENALES = 300; // por conexión, en cada ventana de tiempo
export const VENTANA_SENALES_MS = 10_000;
const MAXIMO_LARGO_ID = 200; // para roomId y socketId

export const ERRORES = {
  datosInvalidos: "Los datos enviados no son válidos.",
  fueraDeLaSala: "Primero debes entrar a la sala.",
  salaLlena: (maximo: number) =>
    `La videollamada está llena (máximo ${maximo} personas). Puedes seguir usando el chat.`,
  parAusente: "Esa persona ya no está en la videollamada.",
  noEstasEnVideo: "No estás en la videollamada de esta sala.",
  yaHayPantalla: (nombre: string) => `${nombre} ya está compartiendo su pantalla. Espera a que termine.`,
  senalNoEsObjeto: "La señal no es válida: debe ser un objeto.",
  senalMuyGrande: `La señal es demasiado grande (máximo ${MAXIMO_BYTES_SENAL / 1024} KB).`,
  demasiadasSenales: "Estás enviando demasiadas señales. Espera unos segundos e intenta de nuevo.",
  general: "No pudimos completar la acción. Intenta de nuevo.",
} as const;

// ---------- Validación de lo que manda el navegador ----------
// Funciones pequeñas: devuelven los datos ya limpios, o null si no sirven.

type Objeto = Record<string, unknown>;

function esObjeto(valor: unknown): valor is Objeto {
  return typeof valor === "object" && valor !== null && !Array.isArray(valor);
}

function leerId(datos: Objeto, campo: string): string | null {
  const valor = datos[campo];
  if (typeof valor !== "string") return null;
  const id = valor.trim();
  return id !== "" && id.length <= MAXIMO_LARGO_ID ? id : null;
}

function leerSala(datos: unknown): { roomId: string } | null {
  if (!esObjeto(datos)) return null;
  const roomId = leerId(datos, "roomId");
  return roomId ? { roomId } : null;
}

// Sirve para «webrtc:entrar» y «medios:estado»: { roomId, camara, microfono }.
function leerEstadoDeMedios(datos: unknown): { roomId: string; camara: boolean; microfono: boolean } | null {
  const sala = leerSala(datos);
  if (!sala || !esObjeto(datos)) return null;
  const { camara, microfono } = datos;
  if (typeof camara !== "boolean" || typeof microfono !== "boolean") return null;
  return { roomId: sala.roomId, camara, microfono };
}

// «pantalla:estado»: { roomId, compartiendo }.
function leerEstadoDePantalla(datos: unknown): { roomId: string; compartiendo: boolean } | null {
  const sala = leerSala(datos);
  if (!sala || !esObjeto(datos) || typeof datos.compartiendo !== "boolean") return null;
  return { roomId: sala.roomId, compartiendo: datos.compartiendo };
}

// «webrtc:senal»: { roomId, para, senal }. El contenido de la señal no se revisa por dentro
// (es cosa de WebRTC), pero sí que sea un objeto y que no pese demasiado.
function leerSenal(
  datos: unknown,
): { roomId: string; para: string; senal: Objeto } | { error: string; motivo: string } {
  const sala = leerSala(datos);
  const para = esObjeto(datos) ? leerId(datos, "para") : null;
  if (!sala || !para || !esObjeto(datos)) return { error: ERRORES.datosInvalidos, motivo: "datos inválidos" };

  const senal = datos.senal;
  if (!esObjeto(senal)) return { error: ERRORES.senalNoEsObjeto, motivo: "la señal no es un objeto" };
  if (Buffer.byteLength(JSON.stringify(senal), "utf8") > MAXIMO_BYTES_SENAL) {
    return { error: ERRORES.senalMuyGrande, motivo: "señal de más de 64 KB" };
  }
  return { roomId: sala.roomId, para, senal };
}

// ---------- Señalización ----------

export type Senalizacion = ReturnType<typeof crearSenalizacion>;

export function crearSenalizacion({ io, config, personaEnSala, registro = console }: DependenciasSenalizacion) {
  // Quién está en la videollamada de cada sala. sala -> (socketId -> par)
  const videoPorSala = new Map<string, Map<string, Par>>();
  // Cuántas señales lleva cada conexión en la ventana actual. socketId -> conteo
  const senalesPorConexion = new Map<string, { inicio: number; cuenta: number; avisado: boolean }>();

  // Envía un evento solo a esas conexiones. Ojo: io.to([]) le enviaría a TODO el servidor,
  // por eso se revisa que la lista no esté vacía.
  function enviarA(socketIds: string[], evento: string, datos: Objeto) {
    if (socketIds.length > 0) io.to(socketIds).emit(evento, datos);
  }

  function estaEnAlgunVideo(socketId: string): boolean {
    for (const participantes of videoPorSala.values()) {
      if (participantes.has(socketId)) return true;
    }
    return false;
  }

  // Saca una conexión de la videollamada de una sala y avisa a los que quedan para que cierren
  // su conexión con ella. Devuelve false si no estaba.
  function quitar(socketId: string, sala: string, motivo: string): boolean {
    const participantes = videoPorSala.get(sala);
    const par = participantes?.get(socketId);
    if (!participantes || !par) return false;

    participantes.delete(socketId);
    if (participantes.size === 0) videoPorSala.delete(sala);
    if (!estaEnAlgunVideo(socketId)) senalesPorConexion.delete(socketId);

    enviarA([...participantes.keys()], "webrtc:par-salio", { roomId: sala, socketId });
    registro.info(`[video] Salió de la videollamada (${motivo}).`, {
      sala,
      socketId,
      uid: par.uid,
      quedan: participantes.size,
    });
    return true;
  }

  // Ventana fija: cuenta las señales de cada conexión; al pasar la ventana, vuelve a cero.
  function puedeEnviarSenal(socketId: string): { permitido: boolean; primerRechazo: boolean } {
    const ahora = Date.now();
    let conteo = senalesPorConexion.get(socketId);
    if (!conteo || ahora - conteo.inicio >= VENTANA_SENALES_MS) {
      conteo = { inicio: ahora, cuenta: 0, avisado: false };
      senalesPorConexion.set(socketId, conteo);
    }
    conteo.cuenta += 1;
    if (conteo.cuenta <= MAXIMO_SENALES) return { permitido: true, primerRechazo: false };
    const primerRechazo = !conteo.avisado;
    conteo.avisado = true;
    return { permitido: false, primerRechazo };
  }

  function registrar(socket: Socket) {
    const uid = () => socket.data.uid as string | undefined;

    // Rechaza, deja constancia en el log (sin el contenido de la señal) y responde con el error.
    function rechazar(responder: Responder, evento: string, motivo: string, error: string, sala?: string) {
      registro.warn(`[video] ${evento} rechazado: ${motivo}.`, { sala, socketId: socket.id, uid: uid() });
      responder({ ok: false, error });
    }

    // Registra un evento asegurando que siempre haya respuesta, aunque algo falle por dentro.
    function escuchar(evento: string, manejar: (datos: unknown, responder: Responder) => void) {
      socket.on(evento, (datos: unknown, acuse?: unknown) => {
        const responder: Responder = typeof acuse === "function" ? (acuse as Responder) : () => {};
        try {
          manejar(datos, responder);
        } catch (error) {
          registro.error(`[video] Falló el manejo de ${evento}.`, {
            socketId: socket.id,
            uid: uid(),
            error: error instanceof Error ? error.name : "UNKNOWN",
          });
          responder({ ok: false, error: ERRORES.general });
        }
      });
    }

    // 1. Entrar a la videollamada de una sala en la que ya se está por «unirse».
    escuchar("webrtc:entrar", (datos, responder) => {
      const pedido = leerEstadoDeMedios(datos);
      if (!pedido) return rechazar(responder, "webrtc:entrar", "datos inválidos", ERRORES.datosInvalidos);
      const { roomId, camara, microfono } = pedido;

      const persona = personaEnSala(socket.id, roomId);
      if (!persona) {
        return rechazar(responder, "webrtc:entrar", "no está en la sala", ERRORES.fueraDeLaSala, roomId);
      }

      const participantes = videoPorSala.get(roomId) ?? new Map<string, Par>();
      const otros = () => [...participantes.values()].filter((p) => p.socketId !== socket.id).map((p) => ({ ...p }));
      const yaEstaba = participantes.get(socket.id);

      // Ya estaba (por ejemplo, el navegador reintentó): solo se actualiza su estado.
      if (yaEstaba) {
        if (yaEstaba.camara !== camara || yaEstaba.microfono !== microfono) {
          Object.assign(yaEstaba, { camara, microfono });
          enviarA([...participantes.keys()], "medios:estado", { roomId, socketId: socket.id, camara, microfono });
        }
        return responder({ ok: true, iceServers: config.iceServers, pares: otros() });
      }

      if (participantes.size >= config.maxParticipantes) {
        const error = ERRORES.salaLlena(config.maxParticipantes);
        return rechazar(responder, "webrtc:entrar", "videollamada llena", error, roomId);
      }

      const pares = otros(); // los que ya estaban, sin incluir a quien entra
      const par: Par = { socketId: socket.id, ...persona, camara, microfono };
      participantes.set(socket.id, par);
      videoPorSala.set(roomId, participantes);

      // Los que ya estaban se enteran; quien entra es el que les enviará la oferta.
      enviarA(pares.map((p) => p.socketId), "webrtc:par-entro", { roomId, par: { ...par } });
      registro.info("[video] Entró a la videollamada.", {
        sala: roomId,
        socketId: socket.id,
        uid: par.uid,
        participantes: participantes.size,
      });
      responder({ ok: true, iceServers: config.iceServers, pares });
    });

    // 2. Pasar una oferta, respuesta o candidato ICE a UNA persona de la misma videollamada.
    escuchar("webrtc:senal", (datos, responder) => {
      const limite = puedeEnviarSenal(socket.id);
      if (!limite.permitido) {
        // Solo se escribe en el log la primera vez en cada ventana, para no llenarlo.
        if (limite.primerRechazo) {
          return rechazar(responder, "webrtc:senal", "demasiadas señales", ERRORES.demasiadasSenales);
        }
        return responder({ ok: false, error: ERRORES.demasiadasSenales });
      }

      const pedido = leerSenal(datos);
      if ("error" in pedido) return rechazar(responder, "webrtc:senal", pedido.motivo, pedido.error);
      const { roomId, para, senal } = pedido;

      const participantes = videoPorSala.get(roomId);
      if (!participantes?.has(socket.id) || !participantes.has(para) || para === socket.id) {
        const motivo = "remitente o destinatario fuera de la videollamada";
        return rechazar(responder, "webrtc:senal", motivo, ERRORES.parAusente, roomId);
      }

      // Solo al destinatario.
      io.to(para).emit("webrtc:senal", { roomId, de: socket.id, senal });
      responder({ ok: true });
    });

    // 3. Encender o apagar la cámara o el micrófono.
    escuchar("medios:estado", (datos, responder) => {
      const pedido = leerEstadoDeMedios(datos);
      if (!pedido) return rechazar(responder, "medios:estado", "datos inválidos", ERRORES.datosInvalidos);
      const { roomId, camara, microfono } = pedido;

      const participantes = videoPorSala.get(roomId);
      const propio = participantes?.get(socket.id);
      if (!participantes || !propio) {
        return rechazar(responder, "medios:estado", "no está en la videollamada", ERRORES.noEstasEnVideo, roomId);
      }

      Object.assign(propio, { camara, microfono });
      // A todos los de la videollamada, incluido quien lo envía (así confirma su propio estado).
      enviarA([...participantes.keys()], "medios:estado", { roomId, socketId: socket.id, camara, microfono });
      responder({ ok: true });
    });

    // 4. Empezar o dejar de compartir la pantalla (US-14). La imagen viaja por la misma conexión P2P (el navegador
    // cambia la pista de video); aquí solo se avisa quién comparte. Una persona a la vez en cada videollamada.
    // Si quien comparte sale o se desconecta, «webrtc:par-salio» libera el turno.
    escuchar("pantalla:estado", (datos, responder) => {
      const pedido = leerEstadoDePantalla(datos);
      if (!pedido) return rechazar(responder, "pantalla:estado", "datos inválidos", ERRORES.datosInvalidos);
      const { roomId, compartiendo } = pedido;

      const participantes = videoPorSala.get(roomId);
      const propio = participantes?.get(socket.id);
      if (!participantes || !propio) {
        return rechazar(responder, "pantalla:estado", "no está en la videollamada", ERRORES.noEstasEnVideo, roomId);
      }

      if (compartiendo) {
        const otra = [...participantes.values()].find((p) => p.pantalla && p.socketId !== socket.id);
        if (otra) {
          const error = ERRORES.yaHayPantalla(otra.username);
          return rechazar(responder, "pantalla:estado", "ya hay una pantalla compartida", error, roomId);
        }
        propio.pantalla = true;
      } else {
        delete propio.pantalla;
      }

      enviarA([...participantes.keys()], "pantalla:estado", { roomId, socketId: socket.id, compartiendo });
      responder({ ok: true });
    });

    // 5. Salir solo de la videollamada (se sigue en el chat).
    escuchar("webrtc:salir", (datos, responder) => {
      const pedido = leerSala(datos);
      if (!pedido) return rechazar(responder, "webrtc:salir", "datos inválidos", ERRORES.datosInvalidos);
      quitar(socket.id, pedido.roomId, "webrtc:salir");
      responder({ ok: true }); // si no estaba, también es ok
    });
  }

  return {
    // Registra los eventos de la videollamada en una conexión nueva.
    registrar,

    // La conexión salió de la sala (evento «salir» del chat): también sale de su videollamada.
    salirDeSala(socketId: string, sala: string) {
      quitar(socketId, sala, "salió de la sala");
    },

    // Conexiones de una persona en la videollamada (una por pestaña).
    conexionesDe(sala: string, uid: string): string[] {
      return [...(videoPorSala.get(sala)?.values() ?? [])].filter((p) => p.uid === uid).map((p) => p.socketId);
    },

    // El anfitrión detiene la pantalla compartida: se libera el turno y se avisa a todos. Devuelve la conexión que
    // compartía, o undefined si no había ninguna.
    detenerPantalla(sala: string, uid: string): string | undefined {
      const participantes = videoPorSala.get(sala);
      const par = [...(participantes?.values() ?? [])].find((p) => p.pantalla && p.uid === uid);
      if (!participantes || !par) return undefined;
      delete par.pantalla;
      const { socketId } = par;
      enviarA([...participantes.keys()], "pantalla:estado", { roomId: sala, socketId, compartiendo: false });
      return socketId;
    },

    // La conexión se cerró: sale de todas sus videollamadas y se olvida su conteo de señales.
    olvidarConexion(socketId: string) {
      for (const sala of [...videoPorSala.keys()]) quitar(socketId, sala, "desconexión");
      senalesPorConexion.delete(socketId);
    },

    // La sala fue eliminada: todos salen de su videollamada.
    cerrarSala(sala: string) {
      for (const socketId of [...(videoPorSala.get(sala)?.keys() ?? [])]) quitar(socketId, sala, "sala eliminada");
    },

    // Foto del estado en memoria, para pruebas y diagnóstico.
    resumen() {
      return {
        salas: Object.fromEntries([...videoPorSala].map(([sala, participantes]) => [sala, [...participantes.keys()]])),
        conexionesConConteo: senalesPorConexion.size,
      };
    },
  };
}
