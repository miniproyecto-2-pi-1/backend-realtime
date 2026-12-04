// 11. Configuración de los servidores ICE y del máximo de personas, desde variables de entorno.

import { describe, expect, it } from "vitest";
import { leerConfigVideo } from "../src/config/video.js";

const TURN = {
  ICE_TURN_URLS: "turn:turn.ejemplo.com:3478?transport=udp, turns:turn.ejemplo.com:5349",
  ICE_TURN_USERNAME: "usuario-de-prueba",
  ICE_TURN_CREDENTIAL: "clave-de-prueba",
};

describe("leerConfigVideo", () => {
  it("sin variables usa el STUN de Google, 6 personas y avisa que no hay TURN", () => {
    const config = leerConfigVideo({});
    expect(config.iceServers).toEqual([{ urls: ["stun:stun.l.google.com:19302"] }]);
    expect(config.maxParticipantes).toBe(6);
    expect(config.advertencias).toHaveLength(1);
    expect(config.advertencias[0]).toContain("sin servidor TURN");
  });

  it("lee varias direcciones STUN separadas por coma", () => {
    const config = leerConfigVideo({ ICE_STUN_URLS: " stun:uno.com:3478 ,, stun:dos.com:19302 " });
    expect(config.iceServers[0]).toEqual({ urls: ["stun:uno.com:3478", "stun:dos.com:19302"] });
  });

  it("con las tres variables de TURN agrega el servidor TURN y no avisa nada", () => {
    const config = leerConfigVideo({ ...TURN, MAX_PARTICIPANTES_VIDEO: "4" });
    expect(config.iceServers).toEqual([
      { urls: ["stun:stun.l.google.com:19302"] },
      {
        urls: ["turn:turn.ejemplo.com:3478?transport=udp", "turns:turn.ejemplo.com:5349"],
        username: "usuario-de-prueba",
        credential: "clave-de-prueba",
      },
    ]);
    expect(config.maxParticipantes).toBe(4);
    expect(config.advertencias).toEqual([]);
  });

  it("si falta una variable de TURN usa solo STUN, dice cuál falta y no muestra la clave", () => {
    const config = leerConfigVideo({ ...TURN, ICE_TURN_USERNAME: " " });
    expect(config.iceServers).toEqual([{ urls: ["stun:stun.l.google.com:19302"] }]);
    expect(config.advertencias[0]).toContain("ICE_TURN_USERNAME");
    expect(config.advertencias.join(" ")).not.toContain("clave-de-prueba");
  });

  it("rechaza direcciones mal escritas y un máximo inválido", () => {
    expect(() => leerConfigVideo({ ICE_STUN_URLS: "stun.l.google.com:19302" })).toThrow("ICE_STUN_URLS");
    expect(() => leerConfigVideo({ ...TURN, ICE_TURN_URLS: "stun:no-es-turn.com" })).toThrow("ICE_TURN_URLS");
    for (const malo of ["uno", "1", "2.5", "-3"]) {
      expect(() => leerConfigVideo({ MAX_PARTICIPANTES_VIDEO: malo })).toThrow("MAX_PARTICIPANTES_VIDEO");
    }
  });
});
