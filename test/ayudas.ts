// Ayudas para las pruebas: un servidor Socket.IO de verdad (en un puerto libre) con la señalización
// montada, y clientes socket.io-client que guardan todo lo que reciben.
//
// IMPORTANTE: la autenticación con Firebase se reemplaza SOLO aquí, en las pruebas: el cliente manda
// su uid en el handshake. El código de la app (src/) no tiene ningún atajo para saltarse el token.

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "socket.io";
import { io as crearCliente, type Socket as SocketCliente } from "socket.io-client";
import { vi } from "vitest";
import type { ServidorIce } from "../src/config/video.js";
import { crearSenalizacion, type Persona } from "../src/senalizacion.js";

export type Acuse = { ok: boolean; error?: string; [campo: string]: any };
export type Recibido = { nombre: string; datos: any };

export type Cliente = {
  socket: SocketCliente;
  id: string;
  uid: string;
  eventos: Recibido[];
  pedir: (evento: string, datos: unknown) => Promise<Acuse>;
  recibidos: (nombre: string) => any[];
  unirse: (sala: string) => Promise<Acuse>;
  entrar: (sala: string, camara?: boolean, microfono?: boolean) => Promise<Acuse>;
  limpiar: () => void;
};

export const ICE_DE_PRUEBA: ServidorIce[] = [{ urls: ["stun:stun.prueba.local:3478"] }];

// Espera un momento para comprobar que algo NO llegó.
export const pausa = (ms = 100) => new Promise((listo) => setTimeout(listo, ms));

export async function crearServidorDePrueba(opciones: { maxParticipantes?: number } = {}) {
  const http = createServer();
  const io = new Server(http);

  // Reemplazo de la autenticación, solo para pruebas.
  io.use((socket, siguiente) => {
    const uid = socket.handshake.auth.uid;
    if (typeof uid !== "string" || uid === "") return siguiente(new Error("Falta el uid de prueba."));
    socket.data.uid = uid;
    siguiente();
  });

  // Personas en cada sala por «unirse» (lo mismo que guarda salas.ts, pero sin Firestore).
  const personasPorSala = new Map<string, Map<string, Persona>>();
  const registro = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

  const video = crearSenalizacion({
    io,
    config: { iceServers: ICE_DE_PRUEBA, maxParticipantes: opciones.maxParticipantes ?? 6 },
    personaEnSala: (socketId, sala) => personasPorSala.get(sala)?.get(socketId),
    registro,
  });

  function sacarDeLaSala(socketId: string, sala: string) {
    video.salirDeSala(socketId, sala);
    const conexiones = personasPorSala.get(sala);
    conexiones?.delete(socketId);
    if (conexiones?.size === 0) personasPorSala.delete(sala);
  }

  io.on("connection", (socket) => {
    // Versión mínima de «unirse» y «salir» de salas.ts, conectada a la señalización igual que allá.
    socket.on("unirse", ({ roomId }: { roomId: string }, responder: (a: Acuse) => void) => {
      socket.join(roomId);
      const uid = socket.data.uid as string;
      if (!personasPorSala.has(roomId)) personasPorSala.set(roomId, new Map());
      personasPorSala.get(roomId)!.set(socket.id, { uid, username: `nombre-${uid}`, avatar: 3 });
      responder({ ok: true });
    });
    socket.on("salir", ({ roomId }: { roomId: string }, responder: (a: Acuse) => void) => {
      sacarDeLaSala(socket.id, roomId);
      socket.leave(roomId);
      responder({ ok: true });
    });
    socket.on("disconnecting", () => {
      for (const sala of socket.rooms) if (sala !== socket.id) sacarDeLaSala(socket.id, sala);
      video.olvidarConexion(socket.id);
    });
    video.registrar(socket);
  });

  await new Promise<void>((listo) => http.listen(0, "127.0.0.1", listo));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  const clientes: SocketCliente[] = [];

  return {
    io,
    video,
    registro,
    url,
    conectar: (uid: string) => conectarCliente(url, uid, clientes),
    async cerrar() {
      clientes.forEach((cliente) => cliente.disconnect());
      await io.close();
    },
  };
}

// Conecta un cliente y guarda todos los eventos que le llegan, en orden.
export async function conectarCliente(url: string, uid: string, clientes: SocketCliente[] = []): Promise<Cliente> {
  const socket = crearCliente(url, { auth: { uid }, transports: ["websocket"], forceNew: true, reconnection: false });
  clientes.push(socket);
  await new Promise<void>((listo, fallo) => {
    socket.once("connect", () => listo());
    socket.once("connect_error", fallo);
  });

  const eventos: Recibido[] = [];
  socket.onAny((nombre: string, datos: unknown) => eventos.push({ nombre, datos }));

  const pedir = (evento: string, datos: unknown) => socket.timeout(2000).emitWithAck(evento, datos) as Promise<Acuse>;
  return {
    socket,
    id: socket.id!,
    uid,
    eventos,
    pedir,
    recibidos: (nombre) => eventos.filter((e) => e.nombre === nombre).map((e) => e.datos),
    unirse: (sala) => pedir("unirse", { roomId: sala }),
    entrar: (sala, camara = true, microfono = true) => pedir("webrtc:entrar", { roomId: sala, camara, microfono }),
    limpiar: () => {
      eventos.length = 0;
    },
  };
}
