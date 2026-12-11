// Quién puede estar en cada sala y qué puede hacer el anfitrión.
//
//   - Expulsados: no pueden volver a entrar hasta que el anfitrión lo permita.
//   - Sala de espera: si está activa, quien llega espera a que el anfitrión lo acepte.
//
// Se guarda en el documento de la sala (rooms/{id}) para que sobreviva a un reinicio del servidor y para que
// backend-api también lo respete al entregar el historial del chat:
//   salaEspera: boolean, admitidos: uid[], expulsados: uid[]
// Solo este servidor escribe esos campos. En memoria queda una copia mientras haya alguien en la sala.
//
// El permiso se revisa siempre AQUÍ: que el navegador esconda un botón no impide enviar el evento.

import type { Server } from "socket.io";

export type Persona = { uid: string; username: string; avatar: number };

type Acceso = {
  anfitrion: string;
  salaEspera: boolean;
  admitidos: Set<string>;
  expulsados: Set<string>;
};

export type Entrada = "permitida" | "espera" | "expulsado";

type Dependencias = {
  io: Server;
  guardar: (sala: string, cambios: Record<string, unknown>) => Promise<unknown>;
  buscarPersona: (uid: string) => Promise<Persona>;
  // Conexiones de una persona dentro de la sala (puede tener varias pestañas).
  conexionesDe: (sala: string, uid: string) => string[];
  personasEn: (sala: string) => Persona[];
};

const listaDeUids = (valor: unknown) =>
  new Set(Array.isArray(valor) ? valor.filter((uid): uid is string => typeof uid === "string") : []);

export function crearModeracion({ io, guardar, buscarPersona, conexionesDe, personasEn }: Dependencias) {
  const accesos = new Map<string, Acceso>();
  // Quién espera que lo acepten. sala -> (conexión -> persona)
  const esperando = new Map<string, Map<string, Persona>>();

  const acceso = (sala: string) => {
    const actual = accesos.get(sala);
    if (!actual) throw new Error("La sala no está cargada.");
    return actual;
  };

  const sinRepetir = (personas: Persona[]) =>
    personas.filter((p, i) => personas.findIndex((otra) => otra.uid === p.uid) === i);

  // Solo el anfitrión recibe quién espera y quién fue expulsado.
  async function avisarAnfitrion(sala: string) {
    const actual = accesos.get(sala);
    if (!actual) return;
    // Si Firestore falla, es mejor no avisar ahora que tumbar el servidor; el siguiente cambio vuelve a avisar.
    const expulsados = await Promise.all([...actual.expulsados].map(buscarPersona)).catch(() => null);
    if (!expulsados) return;
    const conexiones = conexionesDe(sala, actual.anfitrion);
    if (conexiones.length === 0) return; // io.to([]) le enviaría a todo el servidor
    io.to(conexiones).emit("moderacion:estado", {
      roomId: sala,
      salaEspera: actual.salaEspera,
      esperando: sinRepetir([...(esperando.get(sala)?.values() ?? [])]),
      expulsados: expulsados.filter((p) => actual.expulsados.has(p.uid)), // pudo cambiar mientras se buscaban
    });
  }

  function quitarDeEspera(sala: string, socketId: string): boolean {
    const conexiones = esperando.get(sala);
    if (!conexiones?.delete(socketId)) return false;
    if (conexiones.size === 0) esperando.delete(sala);
    return true;
  }

  // Responde a quienes esperan. Si se aceptan, su navegador vuelve a enviar «unirse».
  function resolver(sala: string, uid: string | null, admitida: boolean) {
    for (const [socketId, persona] of [...(esperando.get(sala) ?? [])]) {
      if (uid !== null && persona.uid !== uid) continue;
      quitarDeEspera(sala, socketId);
      io.to(socketId).emit("espera:resuelta", { roomId: sala, admitida });
    }
  }

  return {
    avisarAnfitrion,

    // Carga lo guardado en Firestore, si todavía no estaba en memoria.
    cargar(sala: string, datos: Record<string, unknown>) {
      if (accesos.has(sala)) return;
      accesos.set(sala, {
        anfitrion: typeof datos.ownerUid === "string" ? datos.ownerUid : "",
        salaEspera: datos.salaEspera === true,
        admitidos: listaDeUids(datos.admitidos),
        expulsados: listaDeUids(datos.expulsados),
      });
    },

    esAnfitrion: (sala: string, uid: string) => accesos.get(sala)?.anfitrion === uid,

    entrada(sala: string, uid: string): Entrada {
      const actual = acceso(sala);
      if (uid === actual.anfitrion) return "permitida";
      if (actual.expulsados.has(uid)) return "expulsado";
      return actual.salaEspera && !actual.admitidos.has(uid) ? "espera" : "permitida";
    },

    esperar(sala: string, socketId: string, persona: Persona) {
      if (!esperando.has(sala)) esperando.set(sala, new Map());
      esperando.get(sala)!.set(socketId, persona);
      void avisarAnfitrion(sala);
    },

    // La conexión dejó de esperar (canceló o se cerró). Devuelve las salas donde esperaba.
    dejarDeEsperar(socketId: string, soloSala?: string): string[] {
      const salas = (soloSala ? [soloSala] : [...esperando.keys()]).filter((sala) => quitarDeEspera(sala, socketId));
      salas.forEach((sala) => void avisarAnfitrion(sala));
      return salas;
    },

    hayEsperando: (sala: string) => esperando.has(sala),
    conexionesEsperando: (sala: string) => [...(esperando.get(sala)?.keys() ?? [])],

    async resolverEspera(sala: string, uid: string, aceptar: boolean) {
      const actual = acceso(sala);
      if (aceptar) {
        const admitidos = new Set(actual.admitidos).add(uid);
        await guardar(sala, { admitidos: [...admitidos] });
        actual.admitidos.add(uid);
      }
      resolver(sala, uid, aceptar);
      await avisarAnfitrion(sala);
    },

    async cambiarSalaEspera(sala: string, activa: boolean) {
      const actual = acceso(sala);
      // Al activarla, quienes ya están adentro quedan admitidos: si se les cae internet, no tienen que esperar.
      const dentro = activa ? personasEn(sala).map((p) => p.uid) : [];
      const admitidos = new Set([...actual.admitidos, ...dentro]);
      await guardar(sala, { salaEspera: activa, admitidos: [...admitidos] });
      actual.salaEspera = activa;
      admitidos.forEach((uid) => actual.admitidos.add(uid));
      if (!activa) resolver(sala, null, true);
      await avisarAnfitrion(sala);
    },

    async expulsar(sala: string, uid: string) {
      const actual = acceso(sala);
      const expulsados = new Set(actual.expulsados).add(uid);
      const admitidos = [...actual.admitidos].filter((otro) => otro !== uid);
      await guardar(sala, { expulsados: [...expulsados], admitidos });
      actual.expulsados.add(uid);
      actual.admitidos.delete(uid);
    },

    // Puede volver a entrar. Si hay sala de espera, vuelve a pasar por ella.
    async readmitir(sala: string, uid: string) {
      const actual = acceso(sala);
      const expulsados = [...actual.expulsados].filter((otro) => otro !== uid);
      await guardar(sala, { expulsados });
      actual.expulsados.delete(uid);
      await avisarAnfitrion(sala);
    },

    olvidarSala(sala: string) {
      accesos.delete(sala);
      esperando.delete(sala);
    },
  };
}
