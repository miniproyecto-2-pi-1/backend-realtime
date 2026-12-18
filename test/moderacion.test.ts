// Participación (manos y reacciones) y acciones del anfitrión, con salas.ts REAL.
// Firestore y la autenticación se reemplazan SOLO en este archivo, con un Firestore falso en memoria.

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "socket.io";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { conectarCliente, pausa, type Cliente } from "./ayudas.js";

type Datos = Record<string, unknown>;

const firestore = vi.hoisted(() => ({
  salas: new Map<string, Record<string, unknown>>(),
  oyentes: new Map<string, () => void>(),
  fallaAlGuardar: false,
}));

vi.mock("../src/config/env.js", () => ({
  env: { video: { iceServers: [], maxParticipantes: 6, advertencias: [] } },
}));

vi.mock("../src/config/firebase.js", () => {
  const foto = (id: string) => {
    const datos = firestore.salas.get(id);
    return { exists: datos !== undefined, get: (campo: string) => datos?.[campo], data: () => datos };
  };
  return {
    auth: {},
    db: {
      collection: (coleccion: string) => ({
        doc: (id: string) => ({
          get: async () => (coleccion === "users" ? { data: () => ({ username: `nombre-${id}`, avatar: 2 }) } : foto(id)),
          update: async (cambios: Datos) => {
            if (firestore.fallaAlGuardar) throw new Error("sin conexión");
            firestore.salas.set(id, { ...firestore.salas.get(id), ...cambios });
          },
          onSnapshot: (alCambiar: (documento: unknown) => void) => {
            firestore.oyentes.set(id, () => alCambiar(foto(id)));
            queueMicrotask(() => alCambiar(foto(id)));
            return () => firestore.oyentes.delete(id);
          },
          collection: () => ({ add: async () => ({ id: "mensaje-1" }) }),
        }),
      }),
    },
  };
});

const { registrarSalas } = await import("../src/salas.js");
const { MAXIMO_REACCIONES } = await import("../src/participacion.js");

const SALA = "sala-1";
const SOLO_ANFITRION = { ok: false, error: "Solo el anfitrión puede hacer esto." };
const EN_ESPERA = expect.objectContaining({ ok: false, codigo: "EN_ESPERA" });
const EXPULSADO = expect.objectContaining({ ok: false, codigo: "EXPULSADO" });
const persona = (uid: string) => ({ uid, username: `nombre-${uid}`, avatar: 2 });

let io: Server;
let url: string;
const clientes: Cliente[] = [];

async function conectar(uid: string): Promise<Cliente> {
  const cliente = await conectarCliente(url, uid);
  clientes.push(cliente);
  return cliente;
}
async function entrar(uid: string): Promise<Cliente> {
  const cliente = await conectar(uid);
  expect(await cliente.unirse(SALA)).toEqual({ ok: true });
  return cliente;
}
async function enVideo(uid: string): Promise<Cliente> {
  const cliente = await entrar(uid);
  expect((await cliente.entrar(SALA)).ok).toBe(true);
  return cliente;
}
const pedir = (cliente: Cliente, evento: string, datos: Datos = {}) => cliente.pedir(evento, { roomId: SALA, ...datos });
const ultimo = (cliente: Cliente, evento: string) => cliente.recibidos(evento).at(-1);

async function levantarServidor() {
  const http = createServer();
  io = new Server(http);
  io.use((socket, siguiente) => {
    socket.data.uid = socket.handshake.auth.uid;
    siguiente();
  });
  registrarSalas(io);
  await new Promise<void>((listo) => http.listen(0, "127.0.0.1", listo));
  url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
}

async function vaciar() {
  clientes.splice(0).forEach((cliente) => cliente.socket.disconnect());
  await vi.waitFor(() => expect(firestore.oyentes.size).toBe(0)); // la sala vacía se olvida
}

beforeEach(async () => {
  for (const metodo of ["info", "warn", "error"] as const) vi.spyOn(console, metodo).mockImplementation(() => {});
  firestore.salas.clear();
  firestore.oyentes.clear();
  firestore.fallaAlGuardar = false;
  firestore.salas.set(SALA, { nombre: "Sala", ownerUid: "jefe" });
  await levantarServidor();
});

afterEach(async () => {
  await vaciar();
  await io.close();
  vi.restoreAllMocks();
});

describe("levantar la mano", () => {
  it("respeta el orden de llegada y quien entra tarde las ve", async () => {
    const a = await entrar("a");
    const b = await entrar("b");
    await pedir(b, "mano:estado", { levantada: true });
    await pedir(a, "mano:estado", { levantada: true });
    await pedir(b, "mano:estado", { levantada: true }); // repetido: no pierde su turno
    await vi.waitFor(() => expect(ultimo(a, "manos")).toEqual({ roomId: SALA, manos: ["b", "a"] }));

    expect(a.recibidos("manos")[0]).toEqual({ roomId: SALA, manos: [] }); // al entrar llega aunque no haya ninguna
    const tarde = await entrar("c");
    await vi.waitFor(() => expect(ultimo(tarde, "manos")).toEqual({ roomId: SALA, manos: ["b", "a"] }));
  });

  it("al salir se baja, salvo que tenga otra pestaña abierta", async () => {
    const a = await entrar("a");
    const b1 = await entrar("b");
    const b2 = await entrar("b");
    await pedir(b1, "mano:estado", { levantada: true });
    b1.socket.disconnect();
    await pausa();
    expect(ultimo(a, "manos").manos).toEqual(["b"]);
    b2.socket.disconnect();
    await vi.waitFor(() => expect(ultimo(a, "manos").manos).toEqual([]));
  });

  it("el anfitrión puede bajarla; otra persona no", async () => {
    const jefe = await entrar("jefe");
    const a = await entrar("a");
    const b = await entrar("b");
    await pedir(a, "mano:estado", { levantada: true });
    expect(await pedir(b, "anfitrion:bajar-mano", { uid: "a" })).toEqual(SOLO_ANFITRION);
    expect(await pedir(jefe, "anfitrion:bajar-mano", { uid: "a" })).toEqual({ ok: true });
    await vi.waitFor(() => expect(ultimo(a, "manos").manos).toEqual([]));
  });
});

describe("reacciones", () => {
  it("llegan a la sala con el nombre, y solo se aceptan las de la lista", async () => {
    const a = await entrar("a");
    const b = await entrar("b");
    expect(await pedir(a, "reaccion", { emoji: "👏" })).toEqual({ ok: true });
    await vi.waitFor(() =>
      expect(b.recibidos("reaccion")).toEqual([{ roomId: SALA, uid: "a", username: "nombre-a", emoji: "👏" }]),
    );
    expect((await pedir(a, "reaccion", { emoji: "<b>hola</b>" })).ok).toBe(false);
  });

  it("tiene un límite por persona", async () => {
    const a = await entrar("a");
    for (let i = 0; i < MAXIMO_REACCIONES; i++) expect((await pedir(a, "reaccion", { emoji: "👍" })).ok).toBe(true);
    expect((await pedir(a, "reaccion", { emoji: "👍" })).ok).toBe(false);
  });
});

describe("solo el anfitrión modera", () => {
  it("rechaza todas las acciones de otra persona, y no cambian nada", async () => {
    await enVideo("jefe");
    const a = await enVideo("a");
    const b = await enVideo("b");
    for (const [evento, datos] of [
      ["anfitrion:silenciar", { uid: "b" }],
      ["anfitrion:apagar-camara", { uid: "b" }],
      ["anfitrion:detener-pantalla", { uid: "b" }],
      ["anfitrion:expulsar", { uid: "b" }],
      ["anfitrion:readmitir", { uid: "b" }],
      ["anfitrion:sala-espera", { activa: true }],
      ["anfitrion:admitir", { uid: "b", aceptar: true }],
    ] as const) {
      expect(await pedir(a, evento, datos), evento).toEqual(SOLO_ANFITRION);
    }
    await pausa();
    expect(b.recibidos("anfitrion:silenciado")).toEqual([]);
    expect(b.recibidos("anfitrion:camara-apagada")).toEqual([]);
    expect(b.recibidos("expulsado")).toEqual([]);
    expect(a.recibidos("moderacion:estado")).toEqual([]); // ni se entera de quién espera
    expect(firestore.salas.get(SALA)).toEqual({ nombre: "Sala", ownerUid: "jefe" });
  });

  it("hay que estar en la sala, aunque se sea el anfitrión", async () => {
    const jefe = await conectar("jefe");
    expect((await pedir(jefe, "anfitrion:expulsar", { uid: "a" })).ok).toBe(false);
  });

  it("silencia solo a la persona elegida", async () => {
    const jefe = await enVideo("jefe");
    const a = await enVideo("a");
    const b = await enVideo("b");
    expect(await pedir(jefe, "anfitrion:silenciar", { uid: "a" })).toEqual({ ok: true });
    await vi.waitFor(() => expect(a.recibidos("anfitrion:silenciado")).toEqual([{ roomId: SALA }]));
    await pausa();
    expect(b.recibidos("anfitrion:silenciado")).toEqual([]);
    expect((await pedir(jefe, "anfitrion:silenciar", { uid: "nadie" })).ok).toBe(false);
  });

  it("apaga la cámara solo de la persona elegida", async () => {
    const jefe = await enVideo("jefe");
    const a = await enVideo("a");
    const b = await enVideo("b");
    expect(await pedir(jefe, "anfitrion:apagar-camara", { uid: "a" })).toEqual({ ok: true });
    await vi.waitFor(() => expect(a.recibidos("anfitrion:camara-apagada")).toEqual([{ roomId: SALA }]));
    await pausa();
    expect(b.recibidos("anfitrion:camara-apagada")).toEqual([]);
    expect(a.recibidos("anfitrion:silenciado")).toEqual([]); // no toca el micrófono
    expect((await pedir(jefe, "anfitrion:apagar-camara", { uid: "nadie" })).ok).toBe(false);
  });

  it("detiene la pantalla de otro y el turno queda libre", async () => {
    const jefe = await enVideo("jefe");
    const a = await enVideo("a");
    const b = await enVideo("b");
    await pedir(a, "pantalla:estado", { compartiendo: true });
    expect(await pedir(jefe, "anfitrion:detener-pantalla", { uid: "a" })).toEqual({ ok: true });
    await vi.waitFor(() => {
      expect(ultimo(b, "pantalla:estado")).toEqual({ roomId: SALA, socketId: a.id, compartiendo: false });
      expect(a.recibidos("anfitrion:pantalla-detenida")).toHaveLength(1);
    });
    expect(await pedir(b, "pantalla:estado", { compartiendo: true })).toEqual({ ok: true });
    expect((await pedir(jefe, "anfitrion:detener-pantalla", { uid: "a" })).ok).toBe(false);
  });
});

describe("sacar de la sala", () => {
  it("saca todas sus pestañas del chat y del video, y no puede volver ni tras un reinicio", async () => {
    const jefe = await enVideo("jefe");
    const a1 = await enVideo("a");
    const a2 = await entrar("a");
    expect(await pedir(jefe, "anfitrion:expulsar", { uid: "a" })).toEqual({ ok: true });
    await vi.waitFor(() => {
      for (const c of [a1, a2]) expect(c.recibidos("expulsado")).toEqual([{ roomId: SALA }]);
      expect(jefe.recibidos("webrtc:par-salio")).toEqual([{ roomId: SALA, socketId: a1.id }]);
      expect(ultimo(jefe, "presencia").personas).toEqual([persona("jefe")]);
      expect(ultimo(jefe, "moderacion:estado").expulsados).toEqual([persona("a")]);
    });
    expect((await a1.pedir("mensaje", { roomId: SALA, texto: "hola" })).ok).toBe(false);
    expect(await a1.unirse(SALA)).toEqual(EXPULSADO);

    // Todos salen: la memoria de la sala se borra y solo queda lo guardado en Firestore.
    await vaciar();
    expect(await (await conectar("a")).unirse(SALA)).toEqual(EXPULSADO);
  });

  it("el anfitrión puede dejarlo volver", async () => {
    const jefe = await entrar("jefe");
    const a = await entrar("a");
    await pedir(jefe, "anfitrion:expulsar", { uid: "a" });
    expect(await pedir(jefe, "anfitrion:readmitir", { uid: "a" })).toEqual({ ok: true });
    expect(await a.unirse(SALA)).toEqual({ ok: true });
  });

  it("no puede sacarse a sí mismo, y si no se puede guardar no saca a nadie", async () => {
    const jefe = await entrar("jefe");
    const a = await entrar("a");
    expect((await pedir(jefe, "anfitrion:expulsar", { uid: "jefe" })).ok).toBe(false);
    firestore.fallaAlGuardar = true;
    expect((await pedir(jefe, "anfitrion:expulsar", { uid: "a" })).ok).toBe(false);
    await pausa();
    expect(a.recibidos("expulsado")).toEqual([]);
    expect((await a.pedir("mensaje", { roomId: SALA, texto: "sigo aquí" })).ok).toBe(true);
  });
});

describe("sala de espera", () => {
  it("quien llega espera, no recibe nada de la sala, y entra cuando lo aceptan", async () => {
    const jefe = await entrar("jefe");
    await pedir(jefe, "anfitrion:sala-espera", { activa: true });
    const a = await conectar("a");
    expect(await a.unirse(SALA)).toEqual(EN_ESPERA);
    await vi.waitFor(() => expect(ultimo(jefe, "moderacion:estado").esperando).toEqual([persona("a")]));

    await pedir(jefe, "mensaje", { texto: "privado" });
    await pausa();
    expect(a.eventos).toEqual([]);
    expect((await a.entrar(SALA)).ok).toBe(false);

    expect(await pedir(jefe, "anfitrion:admitir", { uid: "a", aceptar: true })).toEqual({ ok: true });
    await vi.waitFor(() => expect(a.recibidos("espera:resuelta")).toEqual([{ roomId: SALA, admitida: true }]));
    expect(await a.unirse(SALA)).toEqual({ ok: true });
    expect(ultimo(jefe, "moderacion:estado").esperando).toEqual([]);

    // Se le cae internet: vuelve sin esperar otra vez.
    a.socket.disconnect();
    expect(await (await conectar("a")).unirse(SALA)).toEqual({ ok: true });
  });

  it("si no lo aceptan sigue afuera, y puede volver a pedirlo", async () => {
    const jefe = await entrar("jefe");
    await pedir(jefe, "anfitrion:sala-espera", { activa: true });
    const a = await conectar("a");
    await a.unirse(SALA);
    await pedir(jefe, "anfitrion:admitir", { uid: "a", aceptar: false });
    await vi.waitFor(() => expect(a.recibidos("espera:resuelta")).toEqual([{ roomId: SALA, admitida: false }]));
    expect(await a.unirse(SALA)).toEqual(EN_ESPERA);
  });

  it("no hace esperar al anfitrión ni a quienes ya estaban adentro", async () => {
    const jefe = await entrar("jefe");
    const a = await entrar("a");
    await pedir(jefe, "anfitrion:sala-espera", { activa: true });
    for (const c of [jefe, a]) c.socket.disconnect();
    expect(await (await conectar("a")).unirse(SALA)).toEqual({ ok: true });
    expect(await (await conectar("jefe")).unirse(SALA)).toEqual({ ok: true });
  });

  it("al desactivarla entran todos los que esperaban", async () => {
    const jefe = await entrar("jefe");
    await pedir(jefe, "anfitrion:sala-espera", { activa: true });
    const a = await conectar("a");
    const b = await conectar("b");
    await a.unirse(SALA);
    await b.unirse(SALA);
    await pedir(jefe, "anfitrion:sala-espera", { activa: false });
    await vi.waitFor(() => {
      for (const c of [a, b]) expect(c.recibidos("espera:resuelta")).toEqual([{ roomId: SALA, admitida: true }]);
    });
    expect(await a.unirse(SALA)).toEqual({ ok: true });
  });

  it("espera aunque el anfitrión no esté, y este lo ve al llegar", async () => {
    firestore.salas.set(SALA, { nombre: "Sala", ownerUid: "jefe", salaEspera: true });
    const a = await conectar("a");
    expect(await a.unirse(SALA)).toEqual(EN_ESPERA);
    const jefe = await entrar("jefe");
    await vi.waitFor(() => expect(ultimo(jefe, "moderacion:estado").esperando).toEqual([persona("a")]));
    a.socket.disconnect(); // se cansó de esperar
    await vi.waitFor(() => expect(ultimo(jefe, "moderacion:estado").esperando).toEqual([]));
  });

  it("si eliminan la sala, quien espera también se entera", async () => {
    firestore.salas.set(SALA, { nombre: "Sala", ownerUid: "jefe", salaEspera: true });
    const a = await conectar("a");
    await a.unirse(SALA);
    firestore.salas.delete(SALA);
    firestore.oyentes.get(SALA)!();
    await vi.waitFor(() => expect(a.recibidos("sala-eliminada")).toEqual([{ roomId: SALA }]));
  });
});
