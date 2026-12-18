// Responder a un mensaje concreto y fijar un mensaje (solo el anfitrión), con salas.ts REAL y un Firestore falso en memoria.

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "socket.io";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { conectarCliente, pausa, type Cliente } from "./ayudas.js";

type Datos = Record<string, unknown>;
type Documento = { exists: boolean; get: (campo: string) => unknown; data: () => Datos };

const firestore = vi.hoisted(() => ({
  salas: new Map<string, Record<string, unknown>>(),
  mensajes: new Map<string, Record<string, unknown>>(), // "sala/idMensaje"
  oyentes: new Map<string, (documento: Documento) => void>(),
  siguiente: 1,
}));

function documento(datos: Datos | undefined): Documento {
  return { exists: datos !== undefined, get: (campo) => datos?.[campo], data: () => ({ ...datos }) };
}

vi.mock("../src/config/env.js", () => ({
  env: { video: { iceServers: [], maxParticipantes: 6, advertencias: [] } },
}));

vi.mock("../src/config/firebase.js", () => ({
  auth: {},
  db: {
    collection: (coleccion: string) => ({
      doc: (id: string) => ({
        get: async () =>
          coleccion === "users" ? { data: () => ({ username: `nombre-${id}`, avatar: 2 }) } : documento(firestore.salas.get(id)),
        update: async (cambios: Datos) => {
          const sala = firestore.salas.get(id)!;
          for (const [campo, valor] of Object.entries(cambios)) {
            // FieldValue.delete() es un objeto con «isEqual»; un mensaje fijado es un objeto simple.
            if (typeof (valor as { isEqual?: unknown } | null)?.isEqual === "function") delete sala[campo];
            else sala[campo] = valor;
          }
          firestore.oyentes.get(id)?.(documento(sala));
        },
        onSnapshot: (alCambiar: (documento: Documento) => void) => {
          firestore.oyentes.set(id, alCambiar);
          queueMicrotask(() => alCambiar(documento(firestore.salas.get(id))));
          return () => firestore.oyentes.delete(id);
        },
        collection: () => ({
          add: async (datos: Datos) => {
            const idMensaje = `m${firestore.siguiente++}`;
            firestore.mensajes.set(`${id}/${idMensaje}`, datos);
            return { id: idMensaje };
          },
          doc: (idMensaje: string) => ({ get: async () => documento(firestore.mensajes.get(`${id}/${idMensaje}`)) }),
        }),
      }),
    }),
  },
}));

const { registrarSalas } = await import("../src/salas.js");

let io: Server;
let url: string;
const clientes: Cliente[] = [];

async function entrar(uid: string): Promise<Cliente> {
  const cliente = await conectarCliente(url, uid);
  clientes.push(cliente);
  expect(await cliente.unirse("sala-1")).toEqual({ ok: true });
  return cliente;
}

beforeEach(async () => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  firestore.salas.clear();
  firestore.mensajes.clear();
  firestore.oyentes.clear();
  firestore.siguiente = 1;
  firestore.salas.set("sala-1", { nombre: "Sala", ownerUid: "uid-anfitrion" });
  firestore.salas.set("sala-2", { nombre: "Otra", ownerUid: "uid-anfitrion" });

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

describe("responder a un mensaje", () => {
  it("guarda y reenvía a quién se responde, con el texto cortado", async () => {
    const ana = await entrar("uid-ana");
    const beto = await entrar("uid-beto");
    const largo = "x".repeat(300);
    await ana.pedir("mensaje", { roomId: "sala-1", texto: largo });

    expect(await beto.pedir("mensaje", { roomId: "sala-1", texto: "de acuerdo", respondeA: "m1" })).toEqual({ ok: true });

    const guardado = firestore.mensajes.get("sala-1/m2")!;
    expect(guardado.respondeA).toEqual({ id: "m1", uid: "uid-ana", username: "nombre-uid-ana", texto: "x".repeat(120) });
    await vi.waitFor(() =>
      expect(ana.recibidos("mensaje").at(-1)).toMatchObject({ id: "m2", texto: "de acuerdo", respondeA: { id: "m1", uid: "uid-ana" } }),
    );
  });

  it("un mensaje normal no lleva «respondeA»", async () => {
    const ana = await entrar("uid-ana");
    await ana.pedir("mensaje", { roomId: "sala-1", texto: "hola" });
    expect(firestore.mensajes.get("sala-1/m1")).not.toHaveProperty("respondeA");
  });

  it("no deja responder a un mensaje que no existe o que es de otra sala", async () => {
    const ana = await entrar("uid-ana");
    firestore.mensajes.set("sala-2/m9", { uid: "x", username: "x", texto: "otra sala", creadoEn: "2026-01-01T00:00:00.000Z" });

    expect(await ana.pedir("mensaje", { roomId: "sala-1", texto: "hola", respondeA: "no-existe" })).toEqual({ ok: false, error: "Ese mensaje ya no existe." });
    expect(await ana.pedir("mensaje", { roomId: "sala-1", texto: "hola", respondeA: "m9" })).toEqual({ ok: false, error: "Ese mensaje ya no existe." });
    expect(firestore.mensajes.size).toBe(1);
  });

  it("rechaza un identificador con «/» o que no es texto", async () => {
    const ana = await entrar("uid-ana");
    for (const respondeA of ["a/b", 42, "", "y".repeat(101)]) {
      expect(await ana.pedir("mensaje", { roomId: "sala-1", texto: "hola", respondeA })).toEqual({ ok: false, error: "Los datos enviados no son válidos." });
    }
  });
});
describe("fijar un mensaje", () => {
  it("solo el anfitrión puede fijar y quitar; todos ven el cambio", async () => {
    const anfitrion = await entrar("uid-anfitrion");
    const ana = await entrar("uid-ana");
    await ana.pedir("mensaje", { roomId: "sala-1", texto: "Entrega el viernes" });

    expect(await ana.pedir("anfitrion:fijar-mensaje", { roomId: "sala-1", mensajeId: "m1" })).toEqual({ ok: false, error: "Solo el anfitrión puede hacer esto." });
    expect(firestore.salas.get("sala-1")).not.toHaveProperty("mensajeFijado");

    expect(await anfitrion.pedir("anfitrion:fijar-mensaje", { roomId: "sala-1", mensajeId: "m1" })).toEqual({ ok: true });
    const fijado = { id: "m1", uid: "uid-ana", username: "nombre-uid-ana", texto: "Entrega el viernes" };
    for (const cliente of [anfitrion, ana]) {
      await vi.waitFor(() => expect(cliente.recibidos("mensaje-fijado").at(-1)).toEqual({ roomId: "sala-1", mensaje: expect.objectContaining(fijado) }));
    }

    expect(await anfitrion.pedir("anfitrion:fijar-mensaje", { roomId: "sala-1" })).toEqual({ ok: true });
    await vi.waitFor(() => expect(ana.recibidos("mensaje-fijado").at(-1)).toEqual({ roomId: "sala-1", mensaje: null }));
    expect(firestore.salas.get("sala-1")).not.toHaveProperty("mensajeFijado");
  });

  it("quien llega después recibe el mensaje que ya estaba fijado", async () => {
    const anfitrion = await entrar("uid-anfitrion");
    await anfitrion.pedir("mensaje", { roomId: "sala-1", texto: "Reglas del grupo" });
    await anfitrion.pedir("anfitrion:fijar-mensaje", { roomId: "sala-1", mensajeId: "m1" });
    await pausa(50);

    const tarde = await entrar("uid-tarde");
    await vi.waitFor(() => expect(tarde.recibidos("mensaje-fijado").at(-1)).toEqual({ roomId: "sala-1", mensaje: expect.objectContaining({ id: "m1", texto: "Reglas del grupo" }) }));
  });

  it("no fija un mensaje que no existe", async () => {
    const anfitrion = await entrar("uid-anfitrion");
    expect(await anfitrion.pedir("anfitrion:fijar-mensaje", { roomId: "sala-1", mensajeId: "no-existe" })).toEqual({ ok: false, error: "Ese mensaje ya no existe." });
    expect(await anfitrion.pedir("anfitrion:fijar-mensaje", { roomId: "sala-1", mensajeId: "a/b" })).toEqual({ ok: false, error: "Los datos enviados no son válidos." });
  });
});
