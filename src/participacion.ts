// Participación en la sala: levantar la mano y reaccionar.
//
// Todo vive en memoria: son cosas del momento, no hace falta guardarlas en Firestore.
// Las manos son de la persona (uid), no de la conexión: con dos pestañas hay una sola mano.

import type { Server } from "socket.io";

export const REACCIONES = ["👍", "👏", "❤️", "😂", "😮", "🎉"];
export const MAXIMO_REACCIONES = 10; // por persona, en cada ventana de tiempo
export const VENTANA_REACCIONES_MS = 10_000;

export function crearParticipacion(io: Server) {
  const manosPorSala = new Map<string, string[]>(); // sala -> uids, en orden de llegada
  const reaccionesPorPersona = new Map<string, { inicio: number; cuenta: number }>();

  const manos = (sala: string) => [...(manosPorSala.get(sala) ?? [])];
  const avisarManos = (sala: string) => io.to(sala).emit("manos", { roomId: sala, manos: manos(sala) });

  return {
    manos,

    cambiarMano(sala: string, uid: string, levantada: boolean) {
      const actuales = manos(sala);
      if (actuales.includes(uid) === levantada) return; // ya estaba así: conserva su turno
      const nuevas = levantada ? [...actuales, uid] : actuales.filter((otro) => otro !== uid);
      if (nuevas.length > 0) manosPorSala.set(sala, nuevas);
      else manosPorSala.delete(sala);
      avisarManos(sala);
    },

    // Ventana fija por persona, para que nadie llene la pantalla de los demás.
    puedeReaccionar(uid: string): boolean {
      const ahora = Date.now();
      const conteo = reaccionesPorPersona.get(uid);
      if (!conteo || ahora - conteo.inicio >= VENTANA_REACCIONES_MS) {
        reaccionesPorPersona.set(uid, { inicio: ahora, cuenta: 1 });
        return true;
      }
      conteo.cuenta += 1;
      return conteo.cuenta <= MAXIMO_REACCIONES;
    },

    olvidarPersona(uid: string) {
      reaccionesPorPersona.delete(uid);
    },
    olvidarSala(sala: string) {
      manosPorSala.delete(sala);
    },
  };
}
