import { createServer } from 'node:net';

export type PortCheck = { ok: true } | { ok: false; reason: string };

/** Whole number from 1 to 65535 (0 means "any port" to the OS, which is no answer for a tunnel). */
export function parsePort(input: string): { ok: true; port: number } | { ok: false; reason: string } {
  const text = input.trim();
  const port = Number(text);
  if (!/^\d+$/.test(text) || port < 1 || port > 65535) return { ok: false, reason: 'a port is a whole number from 1 to 65535' };
  return { ok: true, port };
}

/** Whether this machine lets us listen on host:port right now: binds it and lets go again. */
export function checkPort(port: number, host: string): Promise<PortCheck> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once('error', (err: NodeJS.ErrnoException) => {
      const reason =
        err.code === 'EADDRINUSE' ? `port ${port} is already in use on ${host}` : err.code === 'EACCES' ? `port ${port} needs elevated privileges: pick one from 1024 up` : `port ${port} cannot be used on ${host}: ${err.message}`;
      resolve({ ok: false, reason });
    });
    server.listen({ port, host, exclusive: true }, () => server.close(() => resolve({ ok: true })));
  });
}

/** The first free port at or after from, wrapping nothing: a machine with every port above it taken is not a case to plan for. */
export async function nextFreePort(from: number, host: string, available: (port: number) => Promise<PortCheck> = (p) => checkPort(p, host)): Promise<number> {
  for (let port = Math.max(from, 1024); port <= 65535; port += 1) if ((await available(port)).ok) return port;
  throw new Error(`no free port found from ${from} up`);
}
