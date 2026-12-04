// Configuración de la videollamada (TS-03), leída de las variables de entorno.
//
// Los navegadores necesitan "servidores ICE" para encontrarse por internet:
//   - STUN: le dice a cada navegador cuál es su dirección pública. Es gratis y basta en la mayoría
//     de redes de casa.
//   - TURN: si una red bloquea la conexión directa (por ejemplo, una red universitaria o de empresa),
//     el video pasa por este servidor como intermediario. Pide usuario y contraseña.
//
// Esta función no depende de Firebase: recibe las variables por parámetro y así se puede probar sola.

// Mismo formato que RTCIceServer del navegador (Node no trae ese tipo).
export type ServidorIce = {
  urls: string[];
  username?: string;
  credential?: string;
};

export type ConfigVideo = {
  iceServers: ServidorIce[];
  maxParticipantes: number;
  // Avisos para mostrar en el log al arrancar (por ejemplo, que no hay TURN). Nunca llevan credenciales.
  advertencias: string[];
};

const STUN_POR_DEFECTO = "stun:stun.l.google.com:19302";
const MAX_PARTICIPANTES_POR_DEFECTO = 6;

type Variables = Record<string, string | undefined>;

// "a, b,,c" -> ["a", "b", "c"]
function lista(valor: string | undefined): string[] {
  return (valor ?? "")
    .split(",")
    .map((parte) => parte.trim())
    .filter(Boolean);
}

function texto(valor: string | undefined): string {
  return (valor ?? "").trim();
}

// Revisa que cada dirección empiece como debe (stun:, turn:...). Si no, el servidor no arranca:
// es mejor enterarse al desplegar que cuando la gente ya está en una llamada.
function revisarUrls(nombre: string, urls: string[], prefijos: string[]) {
  for (const url of urls) {
    if (!prefijos.some((prefijo) => url.startsWith(prefijo))) {
      throw new Error(`${nombre} tiene una dirección no válida: debe empezar con ${prefijos.join(" o ")}`);
    }
  }
}

function leerMaxParticipantes(valor: string | undefined): number {
  if (texto(valor) === "") return MAX_PARTICIPANTES_POR_DEFECTO;
  const numero = Number(valor);
  if (!Number.isInteger(numero) || numero < 2) {
    throw new Error("MAX_PARTICIPANTES_VIDEO debe ser un número entero mayor o igual a 2.");
  }
  return numero;
}

export function leerConfigVideo(variables: Variables): ConfigVideo {
  const advertencias: string[] = [];

  const stun = lista(variables.ICE_STUN_URLS);
  const urlsStun = stun.length > 0 ? stun : [STUN_POR_DEFECTO];
  revisarUrls("ICE_STUN_URLS", urlsStun, ["stun:", "stuns:"]);
  const iceServers: ServidorIce[] = [{ urls: urlsStun }];

  // TURN solo se usa si están las tres variables.
  const urlsTurn = lista(variables.ICE_TURN_URLS);
  const usuario = texto(variables.ICE_TURN_USERNAME);
  const clave = texto(variables.ICE_TURN_CREDENTIAL);
  if (urlsTurn.length > 0 && usuario && clave) {
    revisarUrls("ICE_TURN_URLS", urlsTurn, ["turn:", "turns:"]);
    iceServers.push({ urls: urlsTurn, username: usuario, credential: clave });
  } else {
    const faltan = [
      urlsTurn.length === 0 && "ICE_TURN_URLS",
      !usuario && "ICE_TURN_USERNAME",
      !clave && "ICE_TURN_CREDENTIAL",
    ].filter(Boolean);
    advertencias.push(
      `Videollamada sin servidor TURN (falta ${faltan.join(", ")}): solo se usará STUN y ` +
        "puede que no conecte en redes que bloquean conexiones directas.",
    );
  }

  return { iceServers, maxParticipantes: leerMaxParticipantes(variables.MAX_PARTICIPANTES_VIDEO), advertencias };
}
