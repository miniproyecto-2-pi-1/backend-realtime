import { afterEach, describe, expect, it, vi } from "vitest";
import { crearLimitador } from "../src/limites.js";

afterEach(() => vi.restoreAllMocks());

describe("crearLimitador", () => {
  it("deja hacer hasta el máximo y rechaza lo que sobra", () => {
    const limitador = crearLimitador(3, 1000);
    expect([1, 2, 3, 4, 5].map(() => limitador.permitir("a"))).toEqual([true, true, true, false, false]);
  });

  it("cuenta por separado a cada persona", () => {
    const limitador = crearLimitador(1, 1000);
    expect(limitador.permitir("a")).toBe(true);
    expect(limitador.permitir("a")).toBe(false);
    expect(limitador.permitir("b")).toBe(true);
  });

  it("vuelve a dejar hacer cuando pasa la ventana", () => {
    const ahora = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const limitador = crearLimitador(1, 1000);
    expect(limitador.permitir("a")).toBe(true);
    expect(limitador.permitir("a")).toBe(false);
    ahora.mockReturnValue(2_000);
    expect(limitador.permitir("a")).toBe(true);
  });

  it("olvidar borra el conteo de esa persona", () => {
    const limitador = crearLimitador(1, 1000);
    limitador.permitir("a");
    limitador.olvidar("a");
    expect(limitador.permitir("a")).toBe(true);
  });
});
