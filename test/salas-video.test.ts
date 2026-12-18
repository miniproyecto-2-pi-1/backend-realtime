// Prueba de integración: salas.ts REAL con la videollamada conectada.
// Comprueba que «salir», la desconexión y la eliminación de la sala sacan a la persona de la
// videollamada, y que el chat sigue funcionando igual.
//
// Firestore y las variables de entorno se reemplazan SOLO en este archivo, con un Firestore falso
// en memoria. La autenticación también se reemplaza aquí (uid en el handshake).

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "socket.io";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { conectarCliente, ICE_DE_PRUEBA, pausa, type Cliente } from "./ayudas.js";

type DocumentoFalso = { exists: boolean; get: (campo: string) => unknown; data: () => Record<string, unknown> };

// Estado del Firestore falso (vi.hoisted: debe existir antes de que se carguen los módulos simulados).
const firestore = vi.hoisted(() => ({
  salas: new Set<string>(),
  oyentes: new Map<string, (documento: DocumentoFalso) => void>(),
}));

function documento(existe: boolean): DocumentoFalso {
  return { exists: existe, get: (campo) => (campo === "nombre" ? "Sala de prueba" : undefined), data: () => ({}) };
}

vi.mock("../src/config/env.js", () => ({
  env: { video: { iceServers: [{ urls: ["stun:stun.prueba.local:3478"] }], maxParticipantes: 6, advertencias: [] } },
}));

vi.mock("../src/config/firebase.js", () => ({
  auth: {},
  db: {
    collection: (coleccion: string) => ({
      doc: (id: string) => ({
        get: async () =>
          coleccion === "users"
            ? { data: () => ({ username: `nombre-${id}`, avatar: 2 }) }
            : documento(firestore.salas.has(id)),
        onSnapshot: (alCambiar: (documento: DocumentoFalso) => void) => {
          firestore.oyentes.set(id, alCambiar);
          queueMicrotask(() => alCambiar(documento(firestore.salas.has(id))));
          return () => firestore.oyentes.delete(id);
        },
        collection: () => ({ add: async () => ({ id: "mensaje-1" }) }),
      }),
    }),
  },
}));

const { registrarSalas, MAXIMO_MENSAJES, VENTANA_MENSAJES_MS } = await import("../src/salas.js");

let io: Server;
let url: string;
const clientes: Cliente[] = [];

async function conectar(uid: string): Promise<Cliente> {
  const cliente = await conectarCliente(url, uid);
  clientes.push(cliente);
  return cliente;
}

async function enVideo(uid: string, sala = "sala-1"): Promise<Cliente> {
  const cliente = await conectar(uid);
  expect(await cliente.unirse(sala)).toEqual({ ok: true });
  expect((await cliente.entrar(sala)).ok).toBe(true);
  return cliente;
}

beforeEach(async () => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  firestore.salas.clear();
  firestore.salas.add("sala-1");
  firestore.oyentes.clear();

  const http = createServer();
  io = new Server(http);
  io.use((socket, siguiente) => {
    socket.data.uid = socket.handshake.auth.uid;
    siguiente();
  });
  registrarSalas(io);
  await new Promise<void>((listo) => http.listen(0, "127.0.0.1", listo));
  url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});

afterEach(async () => {
  clientes.splice(0).forEach((cliente) => cliente.socket.disconnect());
  await io.close();
  vi.restoreAllMocks();
});

describe("salas.ts + videollamada", () => {
  it("el acuse de entrar trae los ICE de la configuración y los datos de Firestore", async () => {
    const a = await enVideo("uid-a");
    const b = await conectar("uid-b");
    await b.unirse("sala-1");
    expect(await b.entrar("sala-1")).toEqual({
      ok: true,
      iceServers: ICE_DE_PRUEBA,
      pares: [{ socketId: a.id, uid: "uid-a", username: "nombre-uid-a", avatar: 2, camara: true, microfono: true }],
    });
  });

  it("no se puede entrar a la videollamada de una sala que no existe", async () => {
    const a = await conectar("uid-a");
    expect((await a.unirse("no-existe")).ok).toBe(false);
    expect(await a.entrar("no-existe")).toEqual({ ok: false, error: "Primero debes entrar a la sala." });
  });

  it("8. «salir» del chat emite «webrtc:par-salio» y la presencia se sigue enviando como antes", async () => {
    const a = await enVideo("uid-a");
    const b = await enVideo("uid-b");
    a.limpiar();

    expect(await b.pedir("salir", { roomId: "sala-1" })).toEqual({ ok: true });
    await vi.waitFor(() => {
      expect(a.recibidos("webrtc:par-salio")).toEqual([{ roomId: "sala-1", socketId: b.id }]);
      expect(a.recibidos("presencia")).toEqual([
        { roomId: "sala-1", personas: [{ uid: "uid-a", username: "nombre-uid-a", avatar: 2 }] },
      ]);
    });
  });

  it("8. la desconexión emite «webrtc:par-salio»", async () => {
    const a = await enVideo("uid-a");
    const b = await enVideo("uid-b");
    b.socket.disconnect();
    await vi.waitFor(() => expect(a.recibidos("webrtc:par-salio")).toEqual([{ roomId: "sala-1", socketId: b.id }]));
    // B ya no está: no se le pueden enviar señales.
    const oferta = { type: "offer", sdp: "v=0" };
    expect(await a.pedir("webrtc:senal", { roomId: "sala-1", para: b.id, senal: oferta })).toEqual({
      ok: false,
      error: "Esa persona ya no está en la videollamada.",
    });
  });

  it("al eliminar la sala, todos salen de la videollamada y reciben «sala-eliminada»", async () => {
    const a = await enVideo("uid-a");
    const b = await enVideo("uid-b");

    firestore.salas.delete("sala-1");
    firestore.oyentes.get("sala-1")!(documento(false));

    await vi.waitFor(() => {
      expect(a.recibidos("sala-eliminada")).toEqual([{ roomId: "sala-1" }]);
      expect(b.recibidos("sala-eliminada")).toEqual([{ roomId: "sala-1" }]);
      expect(b.recibidos("webrtc:par-salio")).toEqual([{ roomId: "sala-1", socketId: a.id }]);
    });
    // Ya no están en la sala ni en la videollamada.
    expect(await a.entrar("sala-1")).toEqual({ ok: false, error: "Primero debes entrar a la sala." });
    expect(await a.pedir("webrtc:senal", { roomId: "sala-1", para: b.id, senal: {} })).toEqual({
      ok: false,
      error: "Esa persona ya no está en la videollamada.",
    });
  });

  it("el chat funciona igual para quien no está en la videollamada", async () => {
    const a = await enVideo("uid-a");
    const soloChat = await conectar("uid-chat");
    await soloChat.unirse("sala-1");

    expect(await soloChat.pedir("mensaje", { roomId: "sala-1", texto: "hola" })).toEqual({ ok: true });
    await vi.waitFor(() =>
      expect(a.recibidos("mensaje")).toEqual([expect.objectContaining({ uid: "uid-chat", texto: "hola" })]),
    );
    await pausa();
    expect(soloChat.recibidos("webrtc:par-entro")).toEqual([]);
  });
});

describe("límite de mensajes del chat", () => {
  const escribir = (cliente: Cliente, texto = "hola") => cliente.pedir("mensaje", { roomId: "sala-1", texto });

  it("deja escribir hasta el máximo y rechaza los mensajes seguidos que sobran", async () => {
    const a = await conectar("uid-a");
    await a.unirse("sala-1");
    for (let i = 0; i < MAXIMO_MENSAJES; i++) expect(await escribir(a)).toEqual({ ok: true });

    expect(await escribir(a)).toEqual({
      ok: false,
      error: "Estás enviando mensajes muy rápido. Espera unos segundos e intenta de nuevo.",
    });
  });

  it("el límite es de cada persona: las demás siguen escribiendo", async () => {
    const a = await conectar("uid-a");
    const b = await conectar("uid-b");
    await a.unirse("sala-1");
    await b.unirse("sala-1");
    for (let i = 0; i <= MAXIMO_MENSAJES; i++) await escribir(a);

    expect(await escribir(b)).toEqual({ ok: true });
  });

  it("pasada la ventana, vuelve a poder escribir", async () => {
    const a = await conectar("uid-a");
    await a.unirse("sala-1");
    for (let i = 0; i <= MAXIMO_MENSAJES; i++) await escribir(a);
    expect((await escribir(a)).ok).toBe(false);

    const ahora = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(ahora + VENTANA_MENSAJES_MS + 1);
    expect(await escribir(a)).toEqual({ ok: true });
  });
});
