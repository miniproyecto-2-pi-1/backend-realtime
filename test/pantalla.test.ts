// Pantalla compartida (US-14) y estado de quien llega tarde (US-13).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ERRORES } from "../src/senalizacion.js";
import { crearServidorDePrueba, pausa, type Cliente } from "./ayudas.js";

type Servidor = Awaited<ReturnType<typeof crearServidorDePrueba>>;

let servidor: Servidor;

async function participante(uid: string, sala = "sala-1"): Promise<Cliente> {
  const cliente = await servidor.conectar(uid);
  await cliente.unirse(sala);
  expect((await cliente.entrar(sala)).ok).toBe(true);
  return cliente;
}

const compartir = (cliente: Cliente, compartiendo: boolean, sala = "sala-1") =>
  cliente.pedir("pantalla:estado", { roomId: sala, compartiendo });

beforeEach(async () => {
  servidor = await crearServidorDePrueba();
});

afterEach(async () => {
  await servidor.cerrar();
});

describe("pantalla:estado", () => {
  it("avisa a toda la videollamada cuando alguien empieza y cuando deja de compartir", async () => {
    const a = await participante("uid-a");
    const b = await participante("uid-b");

    expect(await compartir(a, true)).toEqual({ ok: true });
    expect(await compartir(a, false)).toEqual({ ok: true });

    await vi.waitFor(() =>
      expect(b.recibidos("pantalla:estado")).toEqual([
        { roomId: "sala-1", socketId: a.id, compartiendo: true },
        { roomId: "sala-1", socketId: a.id, compartiendo: false },
      ]),
    );
    expect(a.recibidos("pantalla:estado")).toHaveLength(2);
  });

  it("solo deja compartir a una persona a la vez", async () => {
    const a = await participante("uid-a");
    const b = await participante("uid-b");
    await compartir(a, true);

    expect(await compartir(b, true)).toEqual({ ok: false, error: ERRORES.yaHayPantalla("nombre-uid-a") });

    await compartir(a, false);
    expect(await compartir(b, true)).toEqual({ ok: true });
  });

  it("quien llega tarde sabe quién comparte y el estado de cada persona", async () => {
    const a = await participante("uid-a");
    await a.pedir("medios:estado", { roomId: "sala-1", camara: true, microfono: false });
    await compartir(a, true);

    const b = await servidor.conectar("uid-b");
    await b.unirse("sala-1");
    const acuse = await b.entrar("sala-1");

    expect(acuse.pares).toEqual([expect.objectContaining({ socketId: a.id, microfono: false, pantalla: true })]);
  });

  it("al salir o desconectarse quien comparte, el turno queda libre", async () => {
    const a = await participante("uid-a");
    const b = await participante("uid-b");
    await compartir(a, true);

    a.socket.disconnect();
    await vi.waitFor(() => expect(b.recibidos("webrtc:par-salio")).toHaveLength(1));

    expect(await compartir(b, true)).toEqual({ ok: true });
  });

  it("rechaza datos incorrectos y a quien no está en la videollamada", async () => {
    const a = await participante("uid-a");
    for (const datos of [null, {}, { roomId: "sala-1" }, { roomId: "sala-1", compartiendo: "si" }]) {
      expect(await a.pedir("pantalla:estado", datos)).toEqual({ ok: false, error: ERRORES.datosInvalidos });
    }
    expect(await compartir(a, true, "sala-2")).toEqual({ ok: false, error: ERRORES.noEstasEnVideo });
  });

  it("no avisa a otras salas", async () => {
    const a = await participante("uid-a");
    const otra = await participante("uid-c", "sala-2");
    await compartir(a, true);

    await pausa();
    expect(otra.recibidos("pantalla:estado")).toEqual([]);
  });
});
