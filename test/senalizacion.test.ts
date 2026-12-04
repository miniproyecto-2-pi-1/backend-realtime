// Pruebas de la señalización WebRTC (TS-03) contra un servidor Socket.IO real de prueba.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ERRORES, MAXIMO_BYTES_SENAL, MAXIMO_SENALES, VENTANA_SENALES_MS } from "../src/senalizacion.js";
import { crearServidorDePrueba, ICE_DE_PRUEBA, pausa, type Cliente } from "./ayudas.js";

type Servidor = Awaited<ReturnType<typeof crearServidorDePrueba>>;

let servidor: Servidor;

// Conecta, une a la sala y entra a la videollamada.
async function participante(uid: string, sala = "sala-1"): Promise<Cliente> {
  const cliente = await servidor.conectar(uid);
  expect(await cliente.unirse(sala)).toEqual({ ok: true });
  const acuse = await cliente.entrar(sala);
  expect(acuse.ok).toBe(true);
  return cliente;
}

const OFERTA = { type: "offer", sdp: "v=0 contenido-secreto-de-prueba" };

// Envía una señal de «de» a «para» y devuelve el acuse.
function enviar(de: Cliente, para: string, senal: unknown = OFERTA, sala = "sala-1") {
  return de.pedir("webrtc:senal", { roomId: sala, para, senal });
}

const rechazo = (error: string) => ({ ok: false, error });

beforeEach(async () => {
  servidor = await crearServidorDePrueba();
});

afterEach(async () => {
  await servidor.cerrar();
  vi.useRealTimers();
});

describe("webrtc:entrar", () => {
  it("1. tres personas entran en orden: cada una recibe los pares previos y los anteriores se enteran", async () => {
    const a = await servidor.conectar("uid-a");
    const b = await servidor.conectar("uid-b");
    const c = await servidor.conectar("uid-c");
    for (const cliente of [a, b, c]) await cliente.unirse("sala-1");

    const acuseA = await a.entrar("sala-1", true, false);
    expect(acuseA).toEqual({ ok: true, iceServers: ICE_DE_PRUEBA, pares: [] });

    const acuseB = await b.entrar("sala-1", false, true);
    expect(acuseB.pares).toEqual([
      { socketId: a.id, uid: "uid-a", username: "nombre-uid-a", avatar: 3, camara: true, microfono: false },
    ]);

    const acuseC = await c.entrar("sala-1");
    expect(acuseC.pares.map((p: { socketId: string }) => p.socketId)).toEqual([a.id, b.id]);

    // A se entera de B y de C; B solo de C; C de nadie (él es quien ofrece).
    await vi.waitFor(() => {
      expect(a.recibidos("webrtc:par-entro").map((d) => d.par.socketId)).toEqual([b.id, c.id]);
      expect(b.recibidos("webrtc:par-entro").map((d) => d.par.socketId)).toEqual([c.id]);
    });
    expect(a.recibidos("webrtc:par-entro")[0]).toEqual({
      roomId: "sala-1",
      par: { socketId: b.id, uid: "uid-b", username: "nombre-uid-b", avatar: 3, camara: false, microfono: true },
    });
    await pausa();
    expect(c.recibidos("webrtc:par-entro")).toEqual([]);
    expect(servidor.video.resumen().salas).toEqual({ "sala-1": [a.id, b.id, c.id] });
  });

  it("2. no se puede entrar sin haber hecho «unirse» a esa sala", async () => {
    const a = await servidor.conectar("uid-a");
    expect(await a.entrar("sala-1")).toEqual(rechazo(ERRORES.fueraDeLaSala));

    // Estar en OTRA sala tampoco sirve.
    await a.unirse("sala-2");
    expect(await a.entrar("sala-1")).toEqual(rechazo(ERRORES.fueraDeLaSala));
    expect(servidor.video.resumen().salas).toEqual({});
    expect(servidor.registro.warn).toHaveBeenCalledWith(
      "[video] webrtc:entrar rechazado: no está en la sala.",
      expect.objectContaining({ sala: "sala-1", socketId: a.id, uid: "uid-a" }),
    );
  });

  it("rechaza datos con tipos incorrectos", async () => {
    const a = await servidor.conectar("uid-a");
    await a.unirse("sala-1");
    const invalidos = [
      null,
      "sala-1",
      { roomId: "sala-1" },
      { roomId: "sala-1", camara: "si", microfono: true },
      { roomId: 5, camara: true, microfono: true },
      { roomId: "   ", camara: true, microfono: true },
    ];
    for (const datos of invalidos) {
      expect(await a.pedir("webrtc:entrar", datos)).toEqual(rechazo(ERRORES.datosInvalidos));
    }
  });

  it("entrar dos veces es idempotente: actualiza el estado y no repite «par-entro»", async () => {
    const a = await participante("uid-a");
    const b = await participante("uid-b");
    await vi.waitFor(() => expect(a.recibidos("webrtc:par-entro")).toHaveLength(1));

    const otraVez = await b.entrar("sala-1", false, false);
    expect(otraVez).toEqual({
      ok: true,
      iceServers: ICE_DE_PRUEBA,
      pares: [expect.objectContaining({ socketId: a.id })],
    });
    await vi.waitFor(() =>
      expect(a.recibidos("medios:estado")).toEqual([
        { roomId: "sala-1", socketId: b.id, camara: false, microfono: false },
      ]),
    );
    expect(a.recibidos("webrtc:par-entro")).toHaveLength(1);
  });

  it("6. con la videollamada llena se rechaza, pero se puede entrar cuando alguien sale", async () => {
    await servidor.cerrar();
    servidor = await crearServidorDePrueba({ maxParticipantes: 2 });

    await participante("uid-a");
    const b = await participante("uid-b");
    const c = await servidor.conectar("uid-c");
    await c.unirse("sala-1");

    expect(await c.entrar("sala-1")).toEqual({
      ok: false,
      error: "La videollamada está llena (máximo 2 personas). Puedes seguir usando el chat.",
    });
    expect(servidor.video.resumen().salas["sala-1"]).toHaveLength(2);

    // Otra sala tiene su propio cupo.
    const d = await servidor.conectar("uid-d");
    await d.unirse("sala-2");
    expect((await d.entrar("sala-2")).ok).toBe(true);

    await b.pedir("webrtc:salir", { roomId: "sala-1" });
    expect((await c.entrar("sala-1")).ok).toBe(true);
  });

  it("9. dos pestañas del mismo uid son dos pares distintos", async () => {
    const pestana1 = await participante("uid-a");
    const pestana2 = await servidor.conectar("uid-a");
    await pestana2.unirse("sala-1");
    const acuse = await pestana2.entrar("sala-1");

    expect(pestana1.id).not.toBe(pestana2.id);
    expect(acuse.pares).toEqual([expect.objectContaining({ socketId: pestana1.id, uid: "uid-a" })]);
    await vi.waitFor(() =>
      expect(pestana1.recibidos("webrtc:par-entro")).toEqual([
        { roomId: "sala-1", par: expect.objectContaining({ socketId: pestana2.id, uid: "uid-a" }) },
      ]),
    );

    // Se pueden mandar señales entre ellas y al cerrar una, la otra sigue.
    expect(await enviar(pestana2, pestana1.id)).toEqual({ ok: true });
    pestana2.socket.disconnect();
    await vi.waitFor(() =>
      expect(pestana1.recibidos("webrtc:par-salio")).toEqual([{ roomId: "sala-1", socketId: pestana2.id }]),
    );
    expect(servidor.video.resumen().salas).toEqual({ "sala-1": [pestana1.id] });
  });
});

describe("webrtc:senal", () => {
  it("3. la señal llega solo al destinatario y con el «de» correcto", async () => {
    const a = await participante("uid-a");
    const b = await participante("uid-b");
    const c = await participante("uid-c");

    expect(await enviar(a, b.id)).toEqual({ ok: true });
    await vi.waitFor(() =>
      expect(b.recibidos("webrtc:senal")).toEqual([{ roomId: "sala-1", de: a.id, senal: OFERTA }]),
    );

    const respuesta = { type: "answer", sdp: "v=0 respuesta" };
    expect(await enviar(b, a.id, respuesta)).toEqual({ ok: true });
    const candidato = { candidate: { candidate: "candidate:1 1 udp 2122 192.168.0.2 5000 typ host", sdpMid: "0" } };
    expect(await enviar(b, a.id, candidato)).toEqual({ ok: true });
    await vi.waitFor(() =>
      expect(a.recibidos("webrtc:senal")).toEqual([
        { roomId: "sala-1", de: b.id, senal: respuesta },
        { roomId: "sala-1", de: b.id, senal: candidato },
      ]),
    );

    await pausa();
    expect(c.recibidos("webrtc:senal")).toEqual([]);
    expect(b.recibidos("webrtc:senal")).toHaveLength(1);

    // El log nunca lleva el contenido de las señales.
    const log = JSON.stringify([servidor.registro.info.mock.calls, servidor.registro.warn.mock.calls]);
    expect(log).not.toContain("contenido-secreto-de-prueba");
  });

  it("4. no se puede enviar a alguien de otra sala, a alguien que salió, ni sin estar en la videollamada", async () => {
    const a = await participante("uid-a", "sala-1");
    const b = await participante("uid-b", "sala-1");
    const x = await participante("uid-x", "sala-2");

    // X está en otra sala (aunque A use el roomId de X, A no está en esa videollamada).
    expect(await enviar(a, x.id)).toEqual(rechazo(ERRORES.parAusente));
    expect(await enviar(a, x.id, OFERTA, "sala-2")).toEqual(rechazo(ERRORES.parAusente));

    // B salió de la videollamada.
    await b.pedir("webrtc:salir", { roomId: "sala-1" });
    expect(await enviar(a, b.id)).toEqual(rechazo(ERRORES.parAusente));
    // ...y B, que ya no está, tampoco puede enviar.
    expect(await enviar(b, a.id)).toEqual(rechazo(ERRORES.parAusente));
    // Ni a sí mismo, ni a un id que no existe.
    expect(await enviar(a, a.id)).toEqual(rechazo(ERRORES.parAusente));
    expect(await enviar(a, "no-existe")).toEqual(rechazo(ERRORES.parAusente));

    await pausa();
    expect(x.recibidos("webrtc:senal")).toEqual([]);
    expect(b.recibidos("webrtc:senal")).toEqual([]);
  });

  it("5a. rechaza señales que no son objeto o que pesan más de 64 KB", async () => {
    const a = await participante("uid-a");
    const b = await participante("uid-b");

    for (const senal of ["texto", 42, null, [OFERTA], undefined]) {
      const acuse = await a.pedir("webrtc:senal", { roomId: "sala-1", para: b.id, senal });
      expect(acuse).toEqual(rechazo(ERRORES.senalNoEsObjeto));
    }
    const sinDestinatario = await a.pedir("webrtc:senal", { roomId: "sala-1", senal: OFERTA });
    expect(sinDestinatario).toEqual(rechazo(ERRORES.datosInvalidos));

    // {"sdp":"..."} ocupa 10 bytes además del texto.
    const justo = { sdp: "x".repeat(MAXIMO_BYTES_SENAL - 10) };
    const grande = { sdp: "x".repeat(MAXIMO_BYTES_SENAL - 9) };
    expect(await enviar(a, b.id, justo)).toEqual({ ok: true });
    expect(await enviar(a, b.id, grande)).toEqual(rechazo(ERRORES.senalMuyGrande));
    // Los bytes cuentan, no los caracteres: «ñ» ocupa 2 bytes.
    const conTildes = { sdp: "ñ".repeat(MAXIMO_BYTES_SENAL / 2) };
    expect(await enviar(a, b.id, conTildes)).toEqual(rechazo(ERRORES.senalMuyGrande));

    await vi.waitFor(() => expect(b.recibidos("webrtc:senal")).toHaveLength(1));
  });

  it("5b. limita a 300 señales cada 10 segundos por conexión", async () => {
    vi.useFakeTimers({ toFake: ["Date"] }); // solo se controla el reloj; Socket.IO sigue con sus timers reales
    const a = await participante("uid-a");
    const b = await participante("uid-b");

    const envio = () => a.pedir("webrtc:senal", { roomId: "sala-1", para: b.id, senal: { candidate: null } });
    const acuses = await Promise.all(Array.from({ length: MAXIMO_SENALES + 5 }, envio));

    expect(acuses.filter((acuse) => acuse.ok)).toHaveLength(MAXIMO_SENALES);
    expect(acuses.slice(MAXIMO_SENALES)).toEqual(Array(5).fill(rechazo(ERRORES.demasiadasSenales)));
    await vi.waitFor(() => expect(b.recibidos("webrtc:senal")).toHaveLength(MAXIMO_SENALES));
    // En el log solo queda un aviso por ventana, no uno por cada señal rechazada.
    const avisos = servidor.registro.warn.mock.calls.filter(([texto]) => String(texto).includes("demasiadas"));
    expect(avisos).toHaveLength(1);

    // B no se ve afectado por el límite de A.
    expect(await enviar(b, a.id)).toEqual({ ok: true });

    // Pasada la ventana, A puede volver a enviar.
    vi.setSystemTime(Date.now() + VENTANA_SENALES_MS);
    expect(await envio()).toEqual({ ok: true });
  });
});

describe("medios:estado", () => {
  it("7. llega a todos los participantes de video de la sala (incluido quien lo envía) y a nadie más", async () => {
    const a = await participante("uid-a", "sala-1");
    const b = await participante("uid-b", "sala-1");
    const soloChat = await servidor.conectar("uid-chat");
    await soloChat.unirse("sala-1");
    const otraSala = await participante("uid-x", "sala-2");

    expect(await a.pedir("medios:estado", { roomId: "sala-1", camara: false, microfono: true })).toEqual({ ok: true });
    const esperado = [{ roomId: "sala-1", socketId: a.id, camara: false, microfono: true }];
    await vi.waitFor(() => {
      expect(a.recibidos("medios:estado")).toEqual(esperado);
      expect(b.recibidos("medios:estado")).toEqual(esperado);
    });
    await pausa();
    expect(soloChat.recibidos("medios:estado")).toEqual([]);
    expect(otraSala.recibidos("medios:estado")).toEqual([]);

    // Quien entra después ve el estado guardado.
    const c = await servidor.conectar("uid-c");
    await c.unirse("sala-1");
    const acuse = await c.entrar("sala-1");
    expect(acuse.pares).toContainEqual(expect.objectContaining({ socketId: a.id, camara: false, microfono: true }));
  });

  it("solo lo pueden enviar participantes de video y con datos válidos", async () => {
    const a = await participante("uid-a");
    const soloChat = await servidor.conectar("uid-chat");
    await soloChat.unirse("sala-1");

    const estado = (roomId: string, camara: unknown) => ({ roomId, camara, microfono: true });
    expect(await soloChat.pedir("medios:estado", estado("sala-1", true))).toEqual(rechazo(ERRORES.noEstasEnVideo));
    expect(await a.pedir("medios:estado", estado("sala-2", true))).toEqual(rechazo(ERRORES.noEstasEnVideo));
    expect(await a.pedir("medios:estado", estado("sala-1", 1))).toEqual(rechazo(ERRORES.datosInvalidos));
  });
});

describe("salidas", () => {
  it("8a. «webrtc:salir» avisa a los demás, limpia el estado y deja a la persona en el chat", async () => {
    const a = await participante("uid-a");
    const b = await participante("uid-b");
    const c = await participante("uid-c");
    await enviar(b, a.id); // crea su conteo de señales
    expect(servidor.video.resumen().conexionesConConteo).toBe(1);

    expect(await b.pedir("webrtc:salir", { roomId: "sala-1" })).toEqual({ ok: true });
    await vi.waitFor(() => {
      expect(a.recibidos("webrtc:par-salio")).toEqual([{ roomId: "sala-1", socketId: b.id }]);
      expect(c.recibidos("webrtc:par-salio")).toEqual([{ roomId: "sala-1", socketId: b.id }]);
    });
    expect(b.recibidos("webrtc:par-salio")).toEqual([]);
    expect(servidor.video.resumen()).toEqual({ salas: { "sala-1": [a.id, c.id] }, conexionesConConteo: 0 });

    // Salir otra vez (o de una videollamada en la que no estaba) también responde ok.
    expect(await b.pedir("webrtc:salir", { roomId: "sala-1" })).toEqual({ ok: true });
    expect(await b.pedir("webrtc:salir", { roomId: "otra" })).toEqual({ ok: true });
    expect(await b.pedir("webrtc:salir", {})).toEqual(rechazo(ERRORES.datosInvalidos));

    // Sigue en la sala: puede volver a la videollamada sin «unirse» otra vez.
    expect((await b.entrar("sala-1")).pares.map((p: { socketId: string }) => p.socketId)).toEqual([a.id, c.id]);
  });

  it("8b. «salir» del chat también lo saca de la videollamada", async () => {
    const a = await participante("uid-a");
    const b = await participante("uid-b");

    await b.pedir("salir", { roomId: "sala-1" });
    await vi.waitFor(() => expect(a.recibidos("webrtc:par-salio")).toEqual([{ roomId: "sala-1", socketId: b.id }]));
    expect(servidor.video.resumen().salas).toEqual({ "sala-1": [a.id] });
    expect(await b.entrar("sala-1")).toEqual(rechazo(ERRORES.fueraDeLaSala));
  });

  it("8c. al desconectarse sale de todas sus videollamadas y no quedan entradas huérfanas", async () => {
    const a = await participante("uid-a", "sala-1");
    const b = await participante("uid-b", "sala-1");
    await b.unirse("sala-2");
    await b.entrar("sala-2");
    const x = await participante("uid-x", "sala-2");
    await enviar(b, a.id); // crea su conteo de señales

    b.socket.disconnect();
    await vi.waitFor(() => {
      expect(a.recibidos("webrtc:par-salio")).toEqual([{ roomId: "sala-1", socketId: b.id }]);
      expect(x.recibidos("webrtc:par-salio")).toEqual([{ roomId: "sala-2", socketId: b.id }]);
    });

    a.socket.disconnect();
    x.socket.disconnect();
    await vi.waitFor(() => expect(servidor.video.resumen()).toEqual({ salas: {}, conexionesConConteo: 0 }));
  });

  it("10. entradas y salidas en desorden dejan el estado correcto", async () => {
    // A, B y C entran.
    const a = await participante("uid-a");
    const b = await participante("uid-b");
    const c = await participante("uid-c");

    // B sale.
    await b.pedir("webrtc:salir", { roomId: "sala-1" });

    // D entra: debe ver solo a A y C.
    const d = await servidor.conectar("uid-d");
    await d.unirse("sala-1");
    const acuseD = await d.entrar("sala-1");
    expect(acuseD.pares.map((p: { socketId: string }) => p.socketId)).toEqual([a.id, c.id]);

    // A se desconecta.
    a.socket.disconnect();
    await vi.waitFor(() => {
      expect(c.recibidos("webrtc:par-salio").map((e) => e.socketId)).toEqual([b.id, a.id]);
      expect(d.recibidos("webrtc:par-salio").map((e) => e.socketId)).toEqual([a.id]);
    });
    expect(c.recibidos("webrtc:par-entro").map((e) => e.par.socketId)).toEqual([d.id]);
    expect(b.recibidos("webrtc:par-entro").map((e) => e.par.socketId)).toEqual([c.id]); // C entró cuando B aún estaba
    expect(servidor.video.resumen().salas).toEqual({ "sala-1": [c.id, d.id] });

    // Las señales siguen funcionando entre los que quedan, y no hacia los que se fueron.
    expect(await enviar(d, c.id)).toEqual({ ok: true });
    expect(await enviar(d, a.id)).toEqual(rechazo(ERRORES.parAusente));
    expect(await enviar(d, b.id)).toEqual(rechazo(ERRORES.parAusente));
  });

  it("cerrarSala (sala eliminada) saca a todos y avisa a cada uno de los que quedan", async () => {
    const a = await participante("uid-a");
    const b = await participante("uid-b");
    const otra = await participante("uid-x", "sala-2");

    servidor.video.cerrarSala("sala-1");
    // El primero en salir le avisa al segundo; cuando sale el segundo ya no queda nadie a quien avisar.
    await vi.waitFor(() => expect(b.recibidos("webrtc:par-salio")).toEqual([{ roomId: "sala-1", socketId: a.id }]));
    expect(servidor.video.resumen().salas).toEqual({ "sala-2": [otra.id] });
    await pausa();
    expect(otra.recibidos("webrtc:par-salio")).toEqual([]);
  });
});
