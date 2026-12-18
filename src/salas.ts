// Aquí está todo lo que pasa dentro de una sala: unirse, escribir mensajes, salir, ver quién está, participar y moderar.
//
// Cómo se lee este archivo:
//   socket.on("nombre", ...)  = "cuando el navegador envíe el evento «nombre», haz esto"
//   socket.join(sala)         = meter a esta persona en una sala
//   io.to(sala).emit(...)     = enviar un evento a TODAS las personas de esa sala

import type { Server, Socket } from "socket.io";
import { env } from "./config/env.js";
import { FieldValue } from "firebase-admin/firestore";
import { db } from "./config/firebase.js";
import { crearLimitador } from "./limites.js";
import { crearModeracion, type Persona } from "./moderacion.js";
import { crearParticipacion, REACCIONES } from "./participacion.js";
import { crearSenalizacion, type Senalizacion } from "./senalizacion.js";

// «codigo» le dice al navegador qué pantalla mostrar cuando no pudo entrar.
type Resultado = { ok: boolean; error?: string; codigo?: "EN_ESPERA" | "EXPULSADO" };
type Respuesta = (resultado: Resultado) => void;

const MAXIMO_TEXTO = 1000;
export const MAXIMO_MENSAJES = 10; // por persona, en cada ventana de tiempo
export const VENTANA_MENSAJES_MS = 10_000;
const ERROR_GENERAL = "No pudimos completar la acción. Intenta de nuevo.";
const ERROR_DEMASIADOS_MENSAJES = "Estás enviando mensajes muy rápido. Espera unos segundos e intenta de nuevo.";
const ERROR_SOLO_ANFITRION = "Solo el anfitrión puede hacer esto.";
const ERROR_NO_ESTA = "Esa persona ya no está en la sala.";
const ERROR_DATOS = "Los datos enviados no son válidos.";
const ERROR_MENSAJE_NO_EXISTE = "Ese mensaje ya no existe.";
const MAXIMO_CITA = 120; // cuánto del mensaje original se guarda al responderle

// Lo que se guarda de un mensaje para citarlo al responder: quién lo escribió y el inicio del texto.
// Se copia dentro del mensaje nuevo, así se ve aunque el original quede lejos en el historial.
function citaDe(id: string, datos: Record<string, unknown>) {
  return {
    id,
    uid: String(datos.uid ?? ""),
    username: String(datos.username ?? "Sin nombre"),
    texto: String(datos.texto ?? "").slice(0, MAXIMO_CITA),
  };
}

// El mensaje fijado como se guarda en la sala. Si el dato no tiene la forma esperada, se trata como «sin mensaje fijado».
type MensajeFijado = ReturnType<typeof citaDe> & { creadoEn: string };
function leerFijado(valor: unknown): MensajeFijado | null {
  if (typeof valor !== "object" || valor === null) return null;
  const { id, uid, username, texto, creadoEn } = valor as Record<string, unknown>;
  if (![id, uid, username, texto, creadoEn].every((campo) => typeof campo === "string")) return null;
  return { id, uid, username, texto, creadoEn } as MensajeFijado;
}

// El ID de un mensaje que llega del navegador: un texto corto, sin «/» (no puede apuntar a otra ruta de Firestore).
function leerIdDeMensaje(valor: unknown): string | null {
  return typeof valor === "string" && valor.length > 0 && valor.length <= 100 && !valor.includes("/") ? valor : null;
}

// Quién está en cada sala ahora mismo. Se guarda en memoria (se pierde si el servidor se reinicia).
// sala -> (conexión -> persona)
const personasPorSala = new Map<string, Map<string, Persona>>();
const dejarEscuchaPorSala = new Map<string, () => void>();
// Cuántos mensajes lleva cada persona (por uid, así que varias pestañas suman) en la ventana actual.
const limiteMensajes = crearLimitador(MAXIMO_MENSAJES, VENTANA_MENSAJES_MS);

// Responde al navegador. Si el navegador no pidió respuesta, no hace nada.
function responder(respuesta: Respuesta | undefined, resultado: Resultado) {
  if (typeof respuesta === "function") respuesta(resultado);
}

function codigoErrorSeguro(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const codigo = error.code;
    if (typeof codigo === "string" || typeof codigo === "number") return String(codigo);
  }
  return error instanceof Error ? error.name : "UNKNOWN";
}

// Saca el ID de sala de los datos que mandó el navegador (o nada si vienen mal).
function leerIdDeSala(datos: unknown): string {
  const id = (datos as { roomId?: unknown } | null)?.roomId;
  return typeof id === "string" ? id.trim() : "";
}

function leerUid(datos: unknown): string {
  const uid = (datos as { uid?: unknown } | null)?.uid;
  return typeof uid === "string" && uid.length <= 200 ? uid : "";
}

// Busca el nombre de usuario y el avatar de la persona en Firestore.
async function buscarPersona(uid: string): Promise<Persona> {
  const documento = await db.collection("users").doc(uid).get();
  const datos = documento.data() ?? {};
  return {
    uid,
    username: typeof datos.username === "string" ? datos.username : "Sin nombre",
    avatar: typeof datos.avatar === "number" ? datos.avatar : 0,
  };
}

// Envía a toda la sala la lista de personas que están conectadas.
function avisarPresencia(io: Server, sala: string) {
  const conexiones = personasPorSala.get(sala);
  const todas = conexiones ? [...conexiones.values()] : [];
  // Si alguien tiene dos pestañas abiertas, solo se muestra una vez.
  const personas = todas.filter((p, i) => todas.findIndex((otra) => otra.uid === p.uid) === i);
  io.to(sala).emit("presencia", { roomId: sala, personas });
}

type Modulos = {
  video: Senalizacion;
  participacion: ReturnType<typeof crearParticipacion>;
  moderacion: ReturnType<typeof crearModeracion>;
};

const conexionesDe = (sala: string, uid: string) =>
  [...(personasPorSala.get(sala) ?? [])].filter(([, p]) => p.uid === uid).map(([socketId]) => socketId);

// Si ya no queda nadie adentro ni esperando, se olvida todo lo de la sala.
function olvidarSiQuedaVacia({ participacion, moderacion }: Modulos, sala: string) {
  if (personasPorSala.has(sala) || moderacion.hayEsperando(sala)) return;
  dejarEscuchaPorSala.get(sala)?.();
  dejarEscuchaPorSala.delete(sala);
  participacion.olvidarSala(sala);
  moderacion.olvidarSala(sala);
}

// Saca a una conexión de una sala y avisa a los demás.
// Si estaba en la videollamada de esa sala, también sale de ella.
function sacarDeLaSala(io: Server, modulos: Modulos, socket: Pick<Socket, "id" | "leave">, sala: string) {
  modulos.video.salirDeSala(socket.id, sala);
  socket.leave(sala);
  const conexiones = personasPorSala.get(sala);
  const persona = conexiones?.get(socket.id);
  if (!conexiones || !persona) return;
  conexiones.delete(socket.id);
  if (conexiones.size === 0) personasPorSala.delete(sala);
  // Con otra pestaña abierta sigue en la sala, y su mano sigue levantada.
  if (conexionesDe(sala, persona.uid).length === 0) modulos.participacion.cambiarMano(sala, persona.uid, false);
  olvidarSiQuedaVacia(modulos, sala);
  avisarPresencia(io, sala);
}

function notificarSalaEliminada(io: Server, modulos: Modulos, sala: string) {
  modulos.video.cerrarSala(sala);
  io.to([sala, ...modulos.moderacion.conexionesEsperando(sala)]).emit("sala-eliminada", { roomId: sala });
  io.in(sala).socketsLeave(sala);
  personasPorSala.delete(sala);
  dejarEscuchaPorSala.get(sala)?.();
  dejarEscuchaPorSala.delete(sala);
  modulos.participacion.olvidarSala(sala);
  modulos.moderacion.olvidarSala(sala);
}

function escucharCambiosDeSala(io: Server, modulos: Modulos, sala: string) {
  if (dejarEscuchaPorSala.has(sala)) return;

  let primerSnapshot = true;
  let nombreAnterior: unknown;
  let fijadoAnterior = "";
  const dejarEscucha = db.collection("rooms").doc(sala).onSnapshot(
    (documento) => {
      if (primerSnapshot) {
        primerSnapshot = false;
        if (!documento.exists) {
          notificarSalaEliminada(io, modulos, sala);
          return;
        }
        nombreAnterior = documento.get("nombre");
        fijadoAnterior = JSON.stringify(leerFijado(documento.get("mensajeFijado")));
        return;
      }

      if (!documento.exists) {
        notificarSalaEliminada(io, modulos, sala);
        return;
      }

      const nombre = documento.get("nombre");
      if (typeof nombre === "string" && nombre !== nombreAnterior) {
        io.to(sala).emit("sala-actualizada", { roomId: sala, nombre });
      }
      nombreAnterior = nombre;

      // El anfitrión fijó, cambió o quitó el mensaje fijado: se avisa a toda la sala.
      const fijado = leerFijado(documento.get("mensajeFijado"));
      if (JSON.stringify(fijado) !== fijadoAnterior) {
        fijadoAnterior = JSON.stringify(fijado);
        io.to(sala).emit("mensaje-fijado", { roomId: sala, mensaje: fijado });
      }
    },
    (error) => {
      console.error(`[salas] No se pudo escuchar cambios en la sala ${sala}:`, error);
      if (dejarEscuchaPorSala.get(sala) === dejarEscucha) {
        dejarEscuchaPorSala.delete(sala);
        dejarEscucha();
      }
    },
  );
  dejarEscuchaPorSala.set(sala, dejarEscucha);
}

export function registrarSalas(io: Server) {
  // Videollamada (TS-03). Solo puede entrar quien ya está en la sala por «unirse».
  const video = crearSenalizacion({
    io,
    config: env.video,
    personaEnSala: (socketId, sala) => personasPorSala.get(sala)?.get(socketId),
  });
  const participacion = crearParticipacion(io);
  const moderacion = crearModeracion({
    io,
    guardar: (sala, cambios) => db.collection("rooms").doc(sala).update(cambios),
    buscarPersona,
    conexionesDe,
    personasEn: (sala) => [...(personasPorSala.get(sala)?.values() ?? [])],
  });
  const modulos: Modulos = { video, participacion, moderacion };

  io.on("connection", (socket) => {
    // 1. Unirse a una sala
    socket.on("unirse", async (datos: unknown, respuesta?: Respuesta) => {
      try {
        const sala = leerIdDeSala(datos);
        if (!sala) {
          console.warn("[salas] unirse rechazado: falta roomId.");
          return responder(respuesta, { ok: false, error: "Falta el ID de la sala." });
        }

        const documento = await db.collection("rooms").doc(sala).get();
        if (!documento.exists) {
          console.warn("[salas] unirse rechazado: sala inexistente.");
          socket.emit("sala-eliminada", { roomId: sala });
          return responder(respuesta, { ok: false, error: "Sala no encontrada. Revisa el ID." });
        }

        const persona = await buscarPersona(socket.data.uid);
        if (!socket.connected) return; // cerró la pestaña mientras se consultaba

        // Expulsados y sala de espera. Desde aquí no hay «await»: nada puede cambiar entre revisar y entrar.
        moderacion.cargar(sala, documento.data() ?? {});
        const entrada = moderacion.entrada(sala, persona.uid);
        if (entrada === "expulsado") {
          olvidarSiQuedaVacia(modulos, sala);
          return responder(respuesta, { ok: false, codigo: "EXPULSADO", error: "El anfitrión te sacó de esta sala." });
        }
        if (entrada === "espera") {
          moderacion.esperar(sala, socket.id, persona);
          escucharCambiosDeSala(io, modulos, sala);
          return responder(respuesta, { ok: false, codigo: "EN_ESPERA", error: "Espera a que el anfitrión te acepte." });
        }

        socket.join(sala);
        if (!personasPorSala.has(sala)) personasPorSala.set(sala, new Map());
        personasPorSala.get(sala)!.set(socket.id, persona);
        escucharCambiosDeSala(io, modulos, sala);

        avisarPresencia(io, sala);
        responder(respuesta, { ok: true });
        // Quien llega tarde ve también el mensaje fijado (o «ninguno», por si tenía en pantalla uno que ya no vale).
        socket.emit("mensaje-fijado", { roomId: sala, mensaje: leerFijado(documento.get("mensajeFijado")) });
        // Quien llega tarde ve las manos levantadas, y el anfitrión, quién espera. La lista va aunque esté vacía: quien
        // vuelve tras una caída puede tener en pantalla una que ya no vale.
        socket.emit("manos", { roomId: sala, manos: participacion.manos(sala) });
        if (moderacion.esAnfitrion(sala, persona.uid)) await moderacion.avisarAnfitrion(sala);
      } catch (error) {
        console.error("[salas] Falló el manejo de unirse.", { code: codigoErrorSeguro(error) });
        responder(respuesta, { ok: false, error: ERROR_GENERAL });
      }
    });

    // 2. Enviar un mensaje
    socket.on("mensaje", async (datos: unknown, respuesta?: Respuesta) => {
      try {
        const sala = leerIdDeSala(datos);
        const texto = String((datos as { texto?: unknown } | null)?.texto ?? "").trim();

        if (!socket.rooms.has(sala)) {
          return responder(respuesta, { ok: false, error: "Primero únete a la sala." });
        }
        if (!limiteMensajes.permitir(socket.data.uid as string)) {
          return responder(respuesta, { ok: false, error: ERROR_DEMASIADOS_MENSAJES });
        }
        if (!texto) return responder(respuesta, { ok: false, error: "Escribe un mensaje." });
        if (texto.length > MAXIMO_TEXTO) {
          return responder(respuesta, {
            ok: false,
            error: `El mensaje es muy largo (máximo ${MAXIMO_TEXTO} caracteres).`,
          });
        }

        // Responder a un mensaje concreto: debe existir en ESTA sala. Se guarda quién lo escribió y el inicio del texto.
        let respondeA: ReturnType<typeof citaDe> | undefined;
        const pedida = (datos as { respondeA?: unknown } | null)?.respondeA;
        if (pedida !== undefined && pedida !== null) {
          const idOriginal = leerIdDeMensaje(pedida);
          if (!idOriginal) return responder(respuesta, { ok: false, error: ERROR_DATOS });
          const original = await db.collection("rooms").doc(sala).collection("messages").doc(idOriginal).get();
          if (!original.exists) return responder(respuesta, { ok: false, error: ERROR_MENSAJE_NO_EXISTE });
          respondeA = citaDe(idOriginal, original.data() ?? {});
        }

        const persona = personasPorSala.get(sala)?.get(socket.id);
        const mensaje = {
          uid: socket.data.uid as string,
          username: persona?.username ?? "Sin nombre",
          texto,
          creadoEn: new Date().toISOString(),
          ...(respondeA ? { respondeA } : {}), // Firestore no acepta campos «undefined»
        };

        // Se guarda para el historial y luego se envía a todos los de la sala (incluido quien lo escribió).
        const guardado = await db.collection("rooms").doc(sala).collection("messages").add(mensaje);
        io.to(sala).emit("mensaje", { id: guardado.id, ...mensaje });
        responder(respuesta, { ok: true });
      } catch {
        responder(respuesta, { ok: false, error: ERROR_GENERAL });
      }
    });

    // 3. Salir de una sala (la conexión sigue abierta)
    socket.on("salir", (datos: unknown, respuesta?: Respuesta) => {
      const sala = leerIdDeSala(datos);
      if (sala) {
        sacarDeLaSala(io, modulos, socket, sala);
        moderacion.dejarDeEsperar(socket.id, sala).forEach((s) => olvidarSiQuedaVacia(modulos, s));
      }
      responder(respuesta, { ok: true });
    });

    // 4. Se cerró la pestaña o se cayó internet: sacarlo de todas sus salas.
    socket.on("disconnecting", () => {
      for (const sala of socket.rooms) {
        if (sala !== socket.id) sacarDeLaSala(io, modulos, socket, sala);
      }
      moderacion.dejarDeEsperar(socket.id).forEach((sala) => olvidarSiQuedaVacia(modulos, sala));
      video.olvidarConexion(socket.id);
      participacion.olvidarPersona(socket.data.uid);
      limiteMensajes.olvidar(socket.data.uid);
    });

    // 5. Videollamada: entrar, señales WebRTC, cámara/micrófono, pantalla y salir (ver senalizacion.ts).
    video.registrar(socket);

    // Registra un evento de la sala: solo para quien ya entró, y siempre con respuesta.
    // «manejar» devuelve un texto si algo no se pudo hacer, o nada si todo salió bien.
    function escuchar(evento: string, manejar: (sala: string, datos: unknown) => Promise<string | void> | string | void) {
      socket.on(evento, async (datos: unknown, respuesta?: Respuesta) => {
        const sala = leerIdDeSala(datos);
        if (!personasPorSala.get(sala)?.has(socket.id)) {
          return responder(respuesta, { ok: false, error: "Primero debes entrar a la sala." });
        }
        try {
          const error = await manejar(sala, datos);
          responder(respuesta, error ? { ok: false, error } : { ok: true });
        } catch (error) {
          console.error(`[salas] Falló el manejo de ${evento}.`, { code: codigoErrorSeguro(error) });
          responder(respuesta, { ok: false, error: ERROR_GENERAL });
        }
      });
    }

    // Igual, pero solo para el anfitrión. Que el botón esté escondido en la pantalla no basta.
    function escucharAnfitrion(evento: string, manejar: (sala: string, datos: unknown) => Promise<string | void> | string | void) {
      escuchar(evento, (sala, datos) => {
        if (!moderacion.esAnfitrion(sala, socket.data.uid)) {
          console.warn(`[salas] ${evento} rechazado: no es el anfitrión.`, { sala, uid: socket.data.uid });
          return ERROR_SOLO_ANFITRION;
        }
        return manejar(sala, datos);
      });
    }

    // Fijar un mensaje arriba del chat (solo el anfitrión). Sin «mensajeId» se quita el que estaba fijado. Se guarda en la
    // sala y el aviso a todos sale de escuchar los cambios de la sala (escucharCambiosDeSala), así también llega por otras vías.
    escucharAnfitrion("anfitrion:fijar-mensaje", async (sala, datos) => {
      const pedido = (datos as { mensajeId?: unknown }).mensajeId;
      const referencia = db.collection("rooms").doc(sala);
      if (pedido === undefined || pedido === null) {
        await referencia.update({ mensajeFijado: FieldValue.delete() });
        return;
      }
      const idMensaje = leerIdDeMensaje(pedido);
      if (!idMensaje) return ERROR_DATOS;
      const original = await referencia.collection("messages").doc(idMensaje).get();
      if (!original.exists) return ERROR_MENSAJE_NO_EXISTE;
      const datosOriginal = original.data() ?? {};
      await referencia.update({ mensajeFijado: { ...citaDe(idMensaje, datosOriginal), creadoEn: String(datosOriginal.creadoEn ?? "") } });
    });

    // 6. Participación: levantar la mano y reaccionar.
    escuchar("mano:estado", (sala, datos) => {
      const levantada = (datos as { levantada?: unknown }).levantada;
      if (typeof levantada !== "boolean") return ERROR_DATOS;
      participacion.cambiarMano(sala, socket.data.uid, levantada);
    });

    escuchar("reaccion", (sala, datos) => {
      const emoji = (datos as { emoji?: unknown }).emoji;
      if (typeof emoji !== "string" || !REACCIONES.includes(emoji)) return ERROR_DATOS;
      if (!participacion.puedeReaccionar(socket.data.uid)) return "Vas muy rápido. Espera unos segundos.";
      const username = personasPorSala.get(sala)!.get(socket.id)!.username;
      io.to(sala).emit("reaccion", { roomId: sala, uid: socket.data.uid, username, emoji });
    });

    // 7. Acciones del anfitrión.
    // Silenciar: el servidor se lo pide al navegador de esa persona, que apaga su micrófono y avisa con «medios:estado».
    // No existe lo contrario (encender el micrófono de otro), por privacidad.
    escucharAnfitrion("anfitrion:silenciar", (sala, datos) => {
      const conexiones = video.conexionesDe(sala, leerUid(datos));
      if (conexiones.length === 0) return "Esa persona no está en la videollamada.";
      io.to(conexiones).emit("anfitrion:silenciado", { roomId: sala });
    });

    // Igual que silenciar: el servidor solo avisa; el navegador de esa persona apaga su cámara.
    // Nadie puede encender la cámara de otra persona, por privacidad.
    escucharAnfitrion("anfitrion:apagar-camara", (sala, datos) => {
      const conexiones = video.conexionesDe(sala, leerUid(datos));
      if (conexiones.length === 0) return "Esa persona no está en la videollamada.";
      io.to(conexiones).emit("anfitrion:camara-apagada", { roomId: sala });
    });
    escucharAnfitrion("anfitrion:detener-pantalla", (sala, datos) => {
      const socketId = video.detenerPantalla(sala, leerUid(datos));
      if (!socketId) return "Esa persona ya no está compartiendo su pantalla.";
      io.to(socketId).emit("anfitrion:pantalla-detenida", { roomId: sala });
    });

    escucharAnfitrion("anfitrion:bajar-mano", (sala, datos) => participacion.cambiarMano(sala, leerUid(datos), false));

    escucharAnfitrion("anfitrion:expulsar", async (sala, datos) => {
      const uid = leerUid(datos);
      if (moderacion.esAnfitrion(sala, uid)) return "No puedes sacarte a ti de la sala.";
      if (conexionesDe(sala, uid).length === 0) return ERROR_NO_ESTA;
      await moderacion.expulsar(sala, uid); // primero se guarda: si falla, no se saca a nadie
      for (const socketId of conexionesDe(sala, uid)) {
        io.to(socketId).emit("expulsado", { roomId: sala });
        const conexion = io.sockets.sockets.get(socketId);
        if (conexion) sacarDeLaSala(io, modulos, conexion, sala);
      }
      await moderacion.avisarAnfitrion(sala);
    });

    escucharAnfitrion("anfitrion:readmitir", (sala, datos) => moderacion.readmitir(sala, leerUid(datos)));

    escucharAnfitrion("anfitrion:sala-espera", (sala, datos) => {
      const activa = (datos as { activa?: unknown }).activa;
      if (typeof activa !== "boolean") return ERROR_DATOS;
      return moderacion.cambiarSalaEspera(sala, activa);
    });

    escucharAnfitrion("anfitrion:admitir", (sala, datos) => {
      const aceptar = (datos as { aceptar?: unknown }).aceptar;
      const uid = leerUid(datos);
      if (typeof aceptar !== "boolean" || !uid) return ERROR_DATOS;
      return moderacion.resolverEspera(sala, uid, aceptar);
    });
  });
}
