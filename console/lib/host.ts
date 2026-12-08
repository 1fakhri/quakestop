// Host-header allow-list for the console (DNS-rebinding guard). The console binds 127.0.0.1 only, but a
// browser tricked into resolving another name to 127.0.0.1 would still send that name as Host: refuse it.
export const CONSOLE_PORT = Number(process.env.QS_CONSOLE_PORT ?? 4310);

export function allowedHost(host: string | null | undefined, port: number = CONSOLE_PORT): boolean {
  if (!host) return false;
  const h = host.toLowerCase();
  return h === `127.0.0.1:${port}` || h === `localhost:${port}`;
}
