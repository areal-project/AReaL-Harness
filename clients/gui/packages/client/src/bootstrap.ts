import type { LocalWebTicketResult } from "./protocol.js";
export type HostBootstrap = LocalWebTicketResult;

export function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function readHostBootstrap(value: unknown): HostBootstrap {
  if (
    !record(value) ||
    "pageOrigin" in value ||
    "surfaceProtocol" in value ||
    value.version !== 1 ||
    typeof value.hostId !== "string" ||
    !value.hostId ||
    typeof value.generation !== "string" ||
    !value.generation ||
    typeof value.origin !== "string" ||
    typeof value.websocketUrl !== "string" ||
    typeof value.ticket !== "string" ||
    !value.ticket ||
    value.ticket.length > 1024 ||
    (value.preferredSourceId !== undefined &&
      (typeof value.preferredSourceId !== "string" || !value.preferredSourceId)) ||
    typeof value.expiresAt !== "number" ||
    !Number.isSafeInteger(value.expiresAt) ||
    value.expiresAt <= Date.now()
  )
    throw new Error("Invalid Host bootstrap");
  const endpoint = new URL(value.websocketUrl);
  if (
    endpoint.protocol !== "ws:" ||
    endpoint.hostname !== "127.0.0.1" ||
    !endpoint.port ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash ||
    (value.origin !== "areal-ui://app" && value.origin !== `http://${endpoint.host}`)
  )
    throw new Error("Invalid Host endpoint");
  return value as unknown as HostBootstrap;
}

function canonicalLoopback(origin: unknown): origin is string {
  return (
    typeof origin === "string" &&
    /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(origin) &&
    Number(origin.slice(origin.lastIndexOf(":") + 1)) <= 65535 &&
    new URL(origin).origin === origin
  );
}

export function readScopedV2Bootstrap(value: unknown, expectedPageOrigin: string) {
  if (
    !record(value) ||
    value.surfaceProtocol !== "surface-v2" ||
    !canonicalLoopback(value.pageOrigin) ||
    value.pageOrigin !== expectedPageOrigin ||
    !canonicalLoopback(value.origin) ||
    value.origin === expectedPageOrigin ||
    value.websocketUrl !== `ws${value.origin.slice(4)}/host/socket` ||
    Object.keys(value).some(
      (k) =>
        ![
          "version",
          "hostId",
          "generation",
          "origin",
          "websocketUrl",
          "preferredSourceId",
          "expiresAt",
          "surfaceProtocol",
          "pageOrigin",
          "scopedWsTicket",
        ].includes(k),
    )
  )
    throw new Error("Invalid scoped endpoint");
  const { pageOrigin, surfaceProtocol, scopedWsTicket, ...host } = value;
  const validated = readHostBootstrap({ ...host, ticket: scopedWsTicket });
  const { ticket, ...endpoint } = validated;
  return { ...endpoint, scopedWsTicket: ticket, pageOrigin, surfaceProtocol } as const;
}
