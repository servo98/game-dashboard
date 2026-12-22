import { connect } from "node:net";
import { hasReadyPattern } from "./joinable-status";

/**
 * Qué habla el puerto de un servidor: HTTPS, HTTP sin cifrar, o nada que se
 * abra en un navegador.
 *
 * El panel lo suponía por el tipo de juego ("todo lo que no es Minecraft ni
 * Valheim va con https://"), y la suposición fallaba con cualquier app propia
 * que sirve HTTP plano: el botón de abrir llevaba a un error de SSL. El tipo es
 * una etiqueta libre que no dice nada del protocolo, así que aquí se le
 * pregunta al puerto.
 */
export type WebScheme = "https" | "http";

/** Lo que contestó un puerto al probarlo. */
export type ProbeResult = WebScheme | "closed" | "other";

/**
 * Host donde escuchan los juegos. Sus contenedores usan red host y el backend
 * vive en la red bridge del compose, así que hay que salir por la gateway
 * (docker-compose mapea `host.docker.internal` a `host-gateway`). Pasa por el
 * firewall del host igual que alguien de fuera: un puerto sin abrir tampoco
 * contesta aquí.
 */
const GAME_HOST = process.env.GAME_HOST ?? "host.docker.internal";

const PROBE_TIMEOUT_MS = 2000;

const u16 = (n: number) => Buffer.from([n >> 8, n & 0xff]);

/**
 * ClientHello mínimo de TLS 1.2, escrito a mano. Un servidor TLS le contesta
 * con su ServerHello o con una alerta (por ejemplo si solo acepta TLS 1.3), y
 * las dos cosas se reconocen por el primer byte. No se usa `node:tls` porque en
 * Bun `secureConnect` salta aunque el otro lado hable HTTP plano.
 */
function buildClientHello(): Buffer {
  const suites = [0xc02f, 0xc030, 0xc02b, 0xc02c, 0x009c, 0x009d, 0x002f, 0x0035];
  const body = Buffer.concat([
    Buffer.from([0x03, 0x03]), // versión: TLS 1.2
    Buffer.alloc(32, 0x5a), // "random": aquí no hace falta que lo sea
    Buffer.from([0x00]), // sin id de sesión
    u16(suites.length * 2),
    ...suites.map(u16),
    Buffer.from([0x01, 0x00]), // compresión: ninguna
  ]);
  const handshake = Buffer.concat([Buffer.from([0x01, 0x00]), u16(body.length), body]);
  return Buffer.concat([Buffer.from([0x16, 0x03, 0x01]), u16(handshake.length), handshake]);
}

const CLIENT_HELLO = buildClientHello();
const HTTP_GET = Buffer.from("GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");

/** Registro TLS de handshake (0x16) o de alerta (0x15), versión 3.x. */
function looksLikeTls(head: Buffer): boolean {
  return head.length >= 2 && (head[0] === 0x16 || head[0] === 0x15) && head[1] === 0x03;
}

function looksLikeHttp(head: Buffer): boolean {
  return head.subarray(0, 5).toString("latin1") === "HTTP/";
}

/**
 * Abre una conexión, manda `payload` y devuelve los primeros bytes que
 * conteste. Nunca rechaza: si el puerto no abre, `opened` es false.
 *
 * El tope de tiempo es un temporizador propio y no el `timeout` del socket,
 * que en Bun no cubre la fase de conexión: contra un puerto que el firewall
 * descarta se quedaba colgado dos minutos.
 */
function exchange(
  host: string,
  port: number,
  payload: Buffer,
  timeoutMs: number,
): Promise<{ opened: boolean; head: Buffer }> {
  return new Promise((resolve) => {
    let opened = false;
    let head = Buffer.alloc(0);
    let finished = false;

    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      socket?.destroy();
      resolve({ opened, head });
    };

    const timer = setTimeout(finish, timeoutMs);

    let socket: ReturnType<typeof connect> | undefined;
    try {
      socket = connect({ host, port });
    } catch {
      // Puerto fuera de rango y similares: cuenta como cerrado.
      finish();
      return;
    }

    socket.once("connect", () => {
      opened = true;
      socket?.write(payload);
    });
    socket.on("data", (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      if (head.length >= 5) finish();
    });
    socket.once("error", finish);
    socket.once("close", finish);
  });
}

/**
 * Prueba un puerto. Primero el saludo TLS, porque al revés engaña: nginx y Go
 * contestan en HTTP plano ("mandaste HTTP a un puerto HTTPS") cuando les llega
 * un GET sin cifrar a su puerto TLS.
 */
export async function probePort(
  host: string,
  port: number,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<ProbeResult> {
  const hello = await exchange(host, port, CLIENT_HELLO, timeoutMs);
  if (!hello.opened) return "closed";
  if (looksLikeTls(hello.head)) return "https";
  // Muchos servidores HTTP contestan un 400 al saludo TLS: ya es respuesta.
  if (looksLikeHttp(hello.head)) return "http";

  // Los que no (cierran, o se quedan esperando más bytes) sí contestan a un GET.
  const get = await exchange(host, port, HTTP_GET, timeoutMs);
  if (!get.opened) return "closed";
  return looksLikeHttp(get.head) ? "http" : "other";
}

// ─── Seguimiento por servidor ────────────────────────────────────────────────

type Entry = {
  scheme: WebScheme | null;
  /** Ya hay respuesta definitiva: no se vuelve a probar hasta el próximo arranque. */
  settled: boolean;
  /** Veces que el puerto contestó algo que no es web. */
  strikes: number;
  /** Veces seguidas que el puerto no abrió; espacia los reintentos. */
  misses: number;
  nextAt: number;
  /** La prueba en curso, si hay una. */
  probing: Promise<void> | null;
};

const entries = new Map<string, Entry>();

/**
 * Un puerto abierto que no contesta web puede ser una app que aún no termina
 * de arrancar, así que se le dan unas cuantas oportunidades antes de darlo por
 * "no es web". Son pocas a propósito: si es un juego con protocolo propio, cada
 * prueba le llega como una conexión basura.
 */
const MAX_STRIKES = 3;
const STRIKE_RETRY_MS = 10_000;

/**
 * Puerto que no abre (arrancando, o cerrado en el firewall): 2 s, 4 s… hasta un
 * minuto. El tope no baja de ahí por Bun: si el firewall descarta la conexión,
 * `destroy()` no suelta el socket hasta que el kernel se rinde (unos 130 s,
 * medido en prod con Bun 1.1.45), así que cada prueba a un puerto así deja uno
 * colgado ese rato. A una por minuto son dos o tres a la vez por servidor.
 */
const CLOSED_RETRY_BASE_MS = 2000;
const CLOSED_RETRY_MAX_MS = 60_000;

/**
 * Cuánto espera un listado a la prueba en curso. Un puerto web contesta en
 * milisegundos, así que casi siempre alcanza para que la respuesta ya traiga
 * el esquema; si no, sale sin él y lo trae la siguiente.
 */
const LIST_WAIT_MS = 300;

type Probe = (host: string, port: number) => Promise<ProbeResult>;

/** Lanza una prueba si toca. No espera a que termine. */
function track(serverId: string, port: number, image: string | undefined, probe: Probe): Entry {
  let entry = entries.get(serverId);
  if (!entry) {
    entry = {
      scheme: null,
      // Minecraft y Valheim se juegan con su propio cliente: no hay nada que probar.
      settled: hasReadyPattern(image),
      strikes: 0,
      misses: 0,
      nextAt: 0,
      probing: null,
    };
    entries.set(serverId, entry);
  }
  if (entry.settled || entry.probing || Date.now() < entry.nextAt) return entry;

  const current = entry;
  current.probing = probe(GAME_HOST, port)
    .catch((): ProbeResult => "closed")
    .then((result) => {
      current.probing = null;
      if (result === "https" || result === "http") {
        current.scheme = result;
        current.settled = true;
      } else if (result === "other") {
        current.strikes++;
        if (current.strikes >= MAX_STRIKES) current.settled = true;
        else current.nextAt = Date.now() + STRIKE_RETRY_MS;
      } else {
        current.misses++;
        const wait = CLOSED_RETRY_BASE_MS * 2 ** (current.misses - 1);
        current.nextAt = Date.now() + Math.min(CLOSED_RETRY_MAX_MS, wait);
      }
    });
  return current;
}

/**
 * Qué habla el puerto de un servidor que está corriendo: null mientras no haya
 * contestado como web. Se puede llamar las veces que sea (lo hace cada
 * listado): solo prueba el puerto cuando toca, y una vez que hay respuesta ya
 * no lo vuelve a tocar hasta el próximo arranque.
 */
export async function resolveWebScheme(
  serverId: string,
  port: number,
  image: string | undefined,
  probe: Probe = probePort,
): Promise<WebScheme | null> {
  const entry = track(serverId, port, image, probe);
  if (entry.probing) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const giveUp = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, LIST_WAIT_MS);
    });
    await Promise.race([entry.probing, giveUp]);
    clearTimeout(timer);
  }
  return entry.scheme;
}

/** Olvida lo averiguado: el servidor va a arrancar de nuevo y puede hablar otra cosa. */
export function clearWebScheme(serverId: string): void {
  entries.delete(serverId);
}
