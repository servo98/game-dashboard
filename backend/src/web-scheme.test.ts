import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import {
  type AddressInfo,
  createServer as createTcpServer,
  type Server,
  type Socket,
} from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// joinable-status arrastra Docker y la base; aquí solo interesa hasReadyPattern.
vi.mock("./docker", () => ({
  streamContainerLogs: vi.fn(),
  getContainerStatus: vi.fn(),
  getRunningGameServers: vi.fn(),
}));
vi.mock("./db", () => ({ serverQueries: { getAll: { all: () => [] } } }));

import { clearWebScheme, type ProbeResult, probePort, resolveWebScheme } from "./web-scheme";

const HOST = "127.0.0.1";
const open: Server[] = [];

function listen(server: Server): Promise<number> {
  open.push(server);
  return new Promise((resolve) => {
    server.listen(0, HOST, () => resolve((server.address() as AddressInfo).port));
  });
}

/** Servidor TCP crudo: `onData` decide qué contestar a lo primero que llegue. */
function rawServer(onData: (socket: Socket, data: Buffer) => void): Promise<number> {
  return listen(
    createTcpServer((socket) => {
      socket.on("error", () => {});
      socket.once("data", (data) => onData(socket, data));
    }),
  );
}

const startsWithGet = (data: Buffer) => data.subarray(0, 4).toString("latin1") === "GET ";

afterEach(async () => {
  await Promise.all(
    open.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          (server as Server & { closeAllConnections?: () => void }).closeAllConnections?.();
          server.close(() => resolve());
        }),
    ),
  );
});

describe("probePort", () => {
  // Certificado de usar y tirar para levantar un HTTPS de verdad.
  let certDir: string | undefined;
  let tlsOptions: { key: Buffer; cert: Buffer } | undefined;

  beforeAll(() => {
    try {
      certDir = mkdtempSync(join(tmpdir(), "web-scheme-"));
      const key = join(certDir, "key.pem");
      const cert = join(certDir, "cert.pem");
      const subject = ["-subj", "/CN=localhost", "-days", "1"];
      const output = ["-keyout", key, "-out", cert];
      execFileSync(
        "openssl",
        ["req", "-x509", "-newkey", "rsa:2048", "-nodes", ...subject, ...output],
        { stdio: "ignore" },
      );
      tlsOptions = { key: readFileSync(key), cert: readFileSync(cert) };
    } catch {
      tlsOptions = undefined; // sin openssl en la máquina: esas pruebas se saltan
    }
  });

  afterAll(() => {
    if (certDir) rmSync(certDir, { recursive: true, force: true });
  });

  it("reconoce un servidor HTTP plano", async () => {
    const port = await listen(createHttpServer((_req, res) => res.end("hola")));
    expect(await probePort(HOST, port)).toBe("http");
  });

  it("reconoce un servidor HTTPS de verdad", async (ctx) => {
    if (!tlsOptions) return ctx.skip();
    const port = await listen(createHttpsServer(tlsOptions, (_req, res) => res.end("hola")));
    expect(await probePort(HOST, port)).toBe("https");
  });

  it("reconoce un HTTPS que solo acepta TLS 1.3 (contesta con una alerta)", async (ctx) => {
    if (!tlsOptions) return ctx.skip();
    const port = await listen(
      createHttpsServer({ ...tlsOptions, minVersion: "TLSv1.3" }, (_req, res) => res.end("hola")),
    );
    expect(await probePort(HOST, port)).toBe("https");
  });

  it("da HTTPS aunque el puerto TLS conteste en HTTP plano a un GET sin cifrar", async () => {
    // Lo que hacen nginx y Go: alerta TLS al saludo, y un 400 legible al GET.
    const port = await rawServer((socket, data) => {
      if (startsWithGet(data)) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
      else socket.end(Buffer.from([0x15, 0x03, 0x03, 0x00, 0x02, 0x02, 0x28]));
    });
    expect(await probePort(HOST, port)).toBe("https");
  });

  it("reconoce un HTTP que corta la conexión ante el saludo TLS", async () => {
    const port = await rawServer((socket, data) => {
      if (startsWithGet(data)) socket.end("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n");
      else socket.destroy();
    });
    expect(await probePort(HOST, port)).toBe("http");
  });

  it("reconoce un HTTP que se queda esperando ante el saludo TLS", async () => {
    const port = await rawServer((socket, data) => {
      if (startsWithGet(data)) socket.end("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n");
      // al saludo TLS no contesta nada
    });
    expect(await probePort(HOST, port, 150)).toBe("http");
  });

  it("da 'closed' si nadie escucha en el puerto", async () => {
    const port = await listen(createTcpServer());
    await new Promise<void>((resolve) => open.pop()?.close(() => resolve()));
    expect(await probePort(HOST, port)).toBe("closed");
  });

  it("da 'closed' si el puerto no es válido", async () => {
    expect(await probePort(HOST, 70000)).toBe("closed");
  });

  it("da 'other' si el puerto abre pero no contesta", async () => {
    const port = await rawServer(() => {});
    expect(await probePort(HOST, port, 150)).toBe("other");
  });

  it("da 'other' si el puerto habla otro protocolo", async () => {
    const port = await rawServer((socket) => socket.end("SSH-2.0-OpenSSH_9.9\r\n"));
    expect(await probePort(HOST, port)).toBe("other");
  });
});

describe("resolveWebScheme", () => {
  const IMAGE = "ghcr.io/alguien/app-propia:latest";

  beforeEach(() => {
    vi.useFakeTimers();
    clearWebScheme("srv");
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Sonda de mentira que contesta, en orden, lo que se le diga. */
  function fakeProbe(...results: ProbeResult[]) {
    return vi.fn(async () => results.shift() ?? "closed");
  }

  it("devuelve el esquema en la primera llamada si el puerto contesta enseguida", async () => {
    const probe = fakeProbe("http");
    expect(await resolveWebScheme("srv", 8620, IMAGE, probe)).toBe("http");
    expect(probe).toHaveBeenCalledWith(expect.any(String), 8620);
  });

  it("no vuelve a probar un puerto que ya contestó", async () => {
    const probe = fakeProbe("https");
    await resolveWebScheme("srv", 3400, IMAGE, probe);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await resolveWebScheme("srv", 3400, IMAGE, probe)).toBe("https");
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("no prueba los juegos con cliente propio", async () => {
    const probe = fakeProbe("http");
    expect(await resolveWebScheme("srv", 25565, "itzg/minecraft-server:java21", probe)).toBeNull();
    expect(await resolveWebScheme("srv", 2456, "lloesche/valheim-server:latest", probe)).toBeNull();
    expect(probe).not.toHaveBeenCalled();
  });

  it("no hace esperar al listado si la prueba tarda, y recoge el resultado después", async () => {
    let finish: (result: ProbeResult) => void = () => {};
    const probe = vi.fn(() => new Promise<ProbeResult>((resolve) => (finish = resolve)));

    const first = resolveWebScheme("srv", 8620, IMAGE, probe);
    await vi.advanceTimersByTimeAsync(300);
    expect(await first).toBeNull();

    // Mientras sigue en curso no se lanza otra.
    const second = resolveWebScheme("srv", 8620, IMAGE, probe);
    finish("http");
    expect(await second).toBe("http");
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("reintenta un puerto cerrado, cada vez más espaciado, hasta que abre", async () => {
    const probe = fakeProbe("closed", "closed", "http");

    expect(await resolveWebScheme("srv", 8620, IMAGE, probe)).toBeNull();
    // Antes de 2 s no toca todavía.
    await vi.advanceTimersByTimeAsync(1900);
    expect(await resolveWebScheme("srv", 8620, IMAGE, probe)).toBeNull();
    expect(probe).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(100);
    expect(await resolveWebScheme("srv", 8620, IMAGE, probe)).toBeNull();
    expect(probe).toHaveBeenCalledTimes(2);

    // El segundo fallo pide 4 s.
    await vi.advanceTimersByTimeAsync(3900);
    await resolveWebScheme("srv", 8620, IMAGE, probe);
    expect(probe).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(100);
    expect(await resolveWebScheme("srv", 8620, IMAGE, probe)).toBe("http");
    expect(probe).toHaveBeenCalledTimes(3);
  });

  it("nunca espacia los reintentos más de un minuto", async () => {
    const probe = fakeProbe();
    for (let i = 0; i < 12; i++) {
      await resolveWebScheme("srv", 8620, IMAGE, probe);
      await vi.advanceTimersByTimeAsync(60_000);
    }
    expect(probe).toHaveBeenCalledTimes(12);
  });

  it("pasado el arranque, a un puerto que no abre lo prueba una vez por minuto", async () => {
    const probe = fakeProbe();
    // 2 + 4 + 8 + 16 + 32 s de reintentos rápidos, y de ahí en adelante 60 s.
    for (let i = 0; i < 6; i++) {
      await resolveWebScheme("srv", 8620, IMAGE, probe);
      await vi.advanceTimersByTimeAsync(60_000);
    }
    probe.mockClear();

    // Diez minutos con el panel abierto (un listado cada 5 s).
    for (let i = 0; i < 120; i++) {
      await resolveWebScheme("srv", 8620, IMAGE, probe);
      await vi.advanceTimersByTimeAsync(5000);
    }
    expect(probe.mock.calls.length).toBeLessThanOrEqual(10);
  });

  it("deja de probar un puerto abierto que no es web tras tres intentos", async () => {
    const probe = fakeProbe("other", "other", "other", "http");
    for (let i = 0; i < 6; i++) {
      expect(await resolveWebScheme("srv", 7777, IMAGE, probe)).toBeNull();
      await vi.advanceTimersByTimeAsync(10_000);
    }
    expect(probe).toHaveBeenCalledTimes(3);
  });

  it("da otra oportunidad a una app que aún no contestaba web", async () => {
    const probe = fakeProbe("other", "http");
    expect(await resolveWebScheme("srv", 8620, IMAGE, probe)).toBeNull();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await resolveWebScheme("srv", 8620, IMAGE, probe)).toBe("http");
  });

  it("vuelve a probar tras clearWebScheme (nuevo arranque)", async () => {
    const probe = fakeProbe("http", "https");
    expect(await resolveWebScheme("srv", 8620, IMAGE, probe)).toBe("http");
    clearWebScheme("srv");
    expect(await resolveWebScheme("srv", 8620, IMAGE, probe)).toBe("https");
  });

  it("una prueba que termina después del reinicio no pisa lo nuevo", async () => {
    let finishOld: (result: ProbeResult) => void = () => {};
    const slow = vi.fn(() => new Promise<ProbeResult>((resolve) => (finishOld = resolve)));
    const pending = resolveWebScheme("srv", 8620, IMAGE, slow);
    await vi.advanceTimersByTimeAsync(300);
    await pending;

    clearWebScheme("srv");
    expect(await resolveWebScheme("srv", 8620, IMAGE, fakeProbe("https"))).toBe("https");

    finishOld("http");
    await vi.advanceTimersByTimeAsync(0);
    expect(await resolveWebScheme("srv", 8620, IMAGE, fakeProbe())).toBe("https");
  });

  it("trata una sonda que revienta como puerto cerrado", async () => {
    const probe = vi.fn(async (): Promise<ProbeResult> => {
      throw new Error("boom");
    });
    expect(await resolveWebScheme("srv", 8620, IMAGE, probe)).toBeNull();
    expect(probe).toHaveBeenCalledTimes(1);
  });
});
