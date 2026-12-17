// Límite de uso por persona: cuántas veces se puede hacer algo en una ventana de tiempo.
//
// Es una ventana fija: se cuenta desde el primer intento; al pasar la ventana, vuelve a cero.
// Todo vive en memoria (se pierde si el servidor se reinicia), igual que las reacciones.

export function crearLimitador(maximo: number, ventanaMs: number) {
  const conteos = new Map<string, { inicio: number; cuenta: number }>();

  return {
    // Cuenta un intento. Devuelve false si esa persona ya pasó el máximo en la ventana actual.
    permitir(clave: string): boolean {
      const ahora = Date.now();
      const conteo = conteos.get(clave);
      if (!conteo || ahora - conteo.inicio >= ventanaMs) {
        conteos.set(clave, { inicio: ahora, cuenta: 1 });
        return true;
      }
      conteo.cuenta += 1;
      return conteo.cuenta <= maximo;
    },

    olvidar(clave: string) {
      conteos.delete(clave);
    },
  };
}
