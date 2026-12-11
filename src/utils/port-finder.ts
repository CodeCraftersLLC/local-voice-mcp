import * as net from "net";

/**
 * Probe whether a specific port is available on the given host, falling back to
 * an OS-assigned ephemeral port on that host when the preferred port is occupied.
 * Uses Node's built-in `net` module so both CommonJS and ESM environments work
 * across Node 18+ without external ESM-only dependencies.
 */
function tryListen(port: number, host: string): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();

    server.once("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE" || err.code === "EACCES") {
        resolve(null);
      } else {
        reject(err);
      }
    });

    server.listen(port, host, () => {
      const address = server.address();
      const boundPort =
        address && typeof address === "object" ? address.port : port;
      server.close((closeErr) => {
        if (closeErr) {
          reject(closeErr);
        } else {
          resolve(boundPort);
        }
      });
    });
  });
}

export async function findAvailablePort(
  preferredPort: number = 59125,
  host: string = "127.0.0.1"
): Promise<number> {
  const preferred = await tryListen(preferredPort, host);
  if (preferred !== null) {
    return preferred;
  }

  const ephemeral = await tryListen(0, host);
  if (ephemeral === null) {
    throw new Error(`Unable to find an available port on host ${host}`);
  }
  return ephemeral;
}
