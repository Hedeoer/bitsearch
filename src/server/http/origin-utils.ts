import { isIP } from "node:net";
import type { Request } from "express";

const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1"]);
const PRIVATE_LAN_DOMAIN_SUFFIXES = [".local", ".lan", ".internal", ".home.arpa"];
const SINGLE_LABEL_HOSTNAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function normalizeHostname(rawHostname: string): string {
  const trimmed = rawHostname.trim().toLowerCase().replace(/\.$/, "");
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function isPrivateIpv4(hostname: string): boolean {
  const octets = hostname.split(".").map((segment) => Number.parseInt(segment, 10));
  if (
    octets.length !== 4
    || octets.some((value) => !Number.isInteger(value) || value < 0 || value > 255)
  ) {
    return false;
  }
  const [first, second] = octets;
  if (first === 10 || first === 127) {
    return true;
  }
  if (first === 172 && second >= 16 && second <= 31) {
    return true;
  }
  if (first === 192 && second === 168) {
    return true;
  }
  if (first === 169 && second === 254) {
    return true;
  }
  return false;
}

function isPrivateIpv6(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (lower === "::1") {
    return true;
  }
  if (lower.startsWith("::ffff:")) {
    const tail = lower.slice("::ffff:".length);
    if (isIP(tail) === 4) {
      return isPrivateIpv4(tail);
    }
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
    if (hexMatch) {
      const hi = Number.parseInt(hexMatch[1], 16);
      const lo = Number.parseInt(hexMatch[2], 16);
      const mappedV4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isPrivateIpv4(mappedV4);
    }
  }
  return /^f[cd][0-9a-f]{2}:/.test(lower) || /^fe[89ab][0-9a-f]:/.test(lower);
}

export function isLocalHostname(hostname: string): boolean {
  return LOCAL_HOSTNAMES.has(normalizeHostname(hostname));
}

export function isPrivateOrLanHostname(hostname: string): boolean {
  const normalized = normalizeHostname(hostname);
  if (!normalized) {
    return false;
  }
  if (LOCAL_HOSTNAMES.has(normalized) || normalized === "host.docker.internal") {
    return true;
  }
  const ipVersion = isIP(normalized);
  if (ipVersion === 4) {
    return isPrivateIpv4(normalized);
  }
  if (ipVersion === 6) {
    return isPrivateIpv6(normalized);
  }
  if (!normalized.includes(".")) {
    return SINGLE_LABEL_HOSTNAME_PATTERN.test(normalized);
  }
  const labels = normalized.split(".");
  if (labels.some((label) => !SINGLE_LABEL_HOSTNAME_PATTERN.test(label))) {
    return false;
  }
  return PRIVATE_LAN_DOMAIN_SUFFIXES.some(
    (suffix) => normalized.length > suffix.length && normalized.endsWith(suffix),
  );
}

export function normalizeOrigin(value: string, allowPrivateHttp: boolean): string {
  const parsed = parseUrl(value.trim());
  if (!parsed) {
    throw new Error("invalid_origin");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("invalid_origin");
  }
  if (parsed.pathname !== "/") {
    throw new Error("invalid_origin");
  }
  if (
    parsed.protocol !== "https:" &&
    !(allowPrivateHttp && parsed.protocol === "http:" && isPrivateOrLanHostname(parsed.hostname))
  ) {
    throw new Error("invalid_origin");
  }
  return parsed.origin;
}

function isSafeFetchSite(req: Request): boolean {
  const fetchSite = req.header("sec-fetch-site");
  return !fetchSite || fetchSite === "none" || fetchSite === "same-origin" || fetchSite === "same-site";
}

function getExpectedHost(req: Request, trustProxy: boolean): string | null {
  const forwardedHost = trustProxy
    ? req.header("x-forwarded-host")?.split(",")[0]?.trim()
    : null;
  return forwardedHost || req.header("host") || null;
}

export function isRequestOriginAllowed(
  req: Request,
  allowedOrigins: string[],
  trustProxy: boolean,
): boolean {
  const rawOrigin = req.header("origin");
  if (!rawOrigin) {
    return isSafeFetchSite(req);
  }

  const parsed = parseUrl(rawOrigin);
  if (!parsed) {
    return false;
  }
  if (allowedOrigins.includes(parsed.origin)) {
    return true;
  }

  const expectedHost = getExpectedHost(req, trustProxy);
  if (expectedHost && parsed.host.toLowerCase() === expectedHost.toLowerCase()) {
    return true;
  }

  return isLocalHostname(parsed.hostname);
}
