// Runs before every request (Next 16 "proxy", formerly middleware): only the loopback console origin is served.
import { NextResponse, type NextRequest } from "next/server";
import { allowedHost } from "./lib/host";

export function proxy(request: NextRequest) {
  if (!allowedHost(request.headers.get("host"))) {
    return new NextResponse("Misdirected request: the QuakeStop console answers only on 127.0.0.1:4310 or localhost:4310.\n", {
      status: 421,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }
  return NextResponse.next();
}
