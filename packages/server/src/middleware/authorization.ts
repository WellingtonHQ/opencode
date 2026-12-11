import { Database } from "@opencode/core/database/database"
import { UnauthorizedError } from "@opencode/protocol/errors"
import { Authorization } from "@opencode/protocol/middleware/authorization"
export { Authorization } from "@opencode/protocol/middleware/authorization"
import { hasPtyConnectTicketURL, PTY_CONNECT_PATH, PTY_CONNECT_TICKET_QUERY } from "@opencode/protocol/groups/pty"
import {
  hasPersistentPtyConnectTicketURL,
  PERSISTENT_PTY_CONNECT_PATH,
} from "@opencode/protocol/groups/persistent-pty"
import { MCP_CLIENT_PATH, hasMcpClientTicketURL } from "@opencode/protocol/groups/mcp"
import { isPairingConnectURL, PAIRING_CONNECT_PATH } from "@opencode/protocol/groups/server"
import { BROWSER_TUNNEL_PATH, hasBrowserTunnelUpgrade } from "@opencode/protocol/groups/experimental/browser-tunnel"
import { Clock, Effect, Layer, Redacted } from "effect"
import {
  isWebSocketUpgrade,
  MACHINE_FILE_READ_PATH,
  MACHINE_FILE_TICKET_QUERY,
  MACHINE_LINK_PATH,
} from "@opencode/protocol/groups/machine"
import { Base64 } from "effect/encoding"
import { HttpEffect, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { ServerAuth } from "../auth"
import { ServerRateLimit } from "../auth/rate-limit"
import { ServerSession } from "../auth/session"

export const AUTH_TOKEN_QUERY = "auth_token"
const WWW_AUTHENTICATE = 'Basic realm="Secure Area"'
const UNAUTHORIZED_MESSAGE = "Authentication required"

function emptyCredential() {
  return { username: "", password: Redacted.make("") }
}

function decodeCredential(input: string) {
  return Effect.fromResult(Base64.decodeString(input)).pipe(
    Effect.match({
      onFailure: emptyCredential,
      onSuccess: (header) => {
        const separator = header.indexOf(":")
        if (separator === -1) return emptyCredential()
        return { username: header.slice(0, separator), password: Redacted.make(header.slice(separator + 1)) }
      },
    }),
  )
}

function queryParam(url: string, name: string) {
  const start = url.indexOf("?")
  if (start === -1) return undefined
  const end = url.indexOf("#", start + 1)
  const value = new URLSearchParams(end === -1 ? url.slice(start + 1) : url.slice(start + 1, end)).get(name)
  return value || undefined
}

export function singleSearchParam(
  params: Readonly<Record<string, string | ReadonlyArray<string> | undefined>>,
  key: string,
) {
  const value = params[key]
  return typeof value === "string" && value !== "" ? value : undefined
}

function credentialFromRequest(request: HttpServerRequest.HttpServerRequest, username: string) {
  const token = queryParam(request.url, AUTH_TOKEN_QUERY)
  if (token) return decodeCredential(token)
  const basic = /^Basic\s+(.+)$/i.exec(request.headers.authorization ?? "")
  if (basic) return decodeCredential(basic[1])
  const bearer = /^Bearer\s+(.+)$/i.exec(request.headers.authorization ?? "")
  return Effect.succeed(bearer ? { username, password: Redacted.make(bearer[1]) } : emptyCredential())
}

function challengeRequest(request: HttpServerRequest.HttpServerRequest) {
  return request.headers["sec-fetch-mode"] === undefined && !(request.headers.accept ?? "").includes("text/html")
}

export function unauthorizedResponse(request: HttpServerRequest.HttpServerRequest, retryAfter = 0) {
  const url = new URL(request.url, "http://localhost")
  const api = url.pathname === "/api" || url.pathname.startsWith("/api/") || url.pathname === "/openapi.json"
  if (!api && request.method === "GET" && (request.headers.accept ?? "").includes("text/html") && retryAfter === 0)
    return HttpServerResponse.redirect(
      url.pathname === "/" ? "/sign-in" : `/sign-in?next=${encodeURIComponent(url.pathname + url.search)}`,
    )
  if (!api && retryAfter > 0)
    return HttpServerResponse.text("Too many sign-in attempts. Try again later.", {
      status: 429,
      headers: { "retry-after": String(retryAfter), "cache-control": "no-store" },
    })
  return HttpServerResponse.jsonUnsafe(
    { _tag: "UnauthorizedError", message: UNAUTHORIZED_MESSAGE },
    {
      status: 401,
      headers: {
        "cache-control": "no-store",
        ...(challengeRequest(request) ? { "www-authenticate": WWW_AUTHENTICATE } : {}),
        ...(retryAfter > 0 ? { "retry-after": String(retryAfter) } : {}),
      },
    },
  )
}

export const authorizedRequest = Effect.fnUntraced(function* (
  request: HttpServerRequest.HttpServerRequest,
  config: ServerAuth.Info,
  rateLimit: ServerRateLimit.RateLimit,
  db?: Database.Interface["db"],
) {
  if (!ServerAuth.required(config)) return { authorized: true, retryAfter: 0 }
  const token = ServerSession.tokenFromCookies(request.cookies, ServerAuth.requestHost(request))
  if (token && ServerAuth.sameOrigin(request)) {
    if (ServerAuth.verifySession(token, config) || (db && (yield* ServerSession.isValid(db, token, config))))
      return { authorized: true, retryAfter: 0 }
  }
  const credential = yield* credentialFromRequest(request, config.username)
  // Pairing clients carry their existing session through Basic or Bearer as well.
  if (
    credential.username === config.username &&
    db &&
    (yield* ServerSession.isValid(db, Redacted.value(credential.password), config))
  )
    return { authorized: true, retryAfter: 0 }
  const attempted =
    token !== undefined ||
    /^(Basic|Bearer)\s+/i.test(request.headers.authorization ?? "") ||
    new URL(request.url, "http://localhost").searchParams.has(AUTH_TOKEN_QUERY)
  if (!attempted) return { authorized: false, retryAfter: 0 }
  const now = yield* Clock.currentTimeMillis
  const retryAfter = rateLimit.retryAfterSeconds(now)
  if (retryAfter > 0) return { authorized: false, retryAfter }
  if (ServerAuth.authorized(credential, config)) {
    rateLimit.reset()
    return { authorized: true, retryAfter: 0 }
  }
  rateLimit.recordFailure(now)
  return { authorized: false, retryAfter: 0 }
})

export function isPublicAuthPath(method: string, pathname: string) {
  return (method === "GET" || method === "POST") && (pathname === "/sign-in" || pathname === "/sign-out")
}

export function isPublicUIPath(method: string, pathname: string) {
  return (
    (method === "GET" || method === "HEAD") &&
    (pathname.startsWith("/_assets/") ||
      pathname.startsWith("/assets/") ||
      pathname.startsWith("/icons/") ||
      [
        "/sw.js",
        "/registerSW.js",
        "/favicon.ico",
        "/favicon.svg",
        "/site.webmanifest",
        "/web-app-manifest-192x192.png",
        "/web-app-manifest-512x512.png",
      ].includes(pathname))
  )
}

function ticketed(request: HttpServerRequest.HttpServerRequest) {
  const url = new URL(request.url, "http://localhost")
  return (
    hasPtyConnectTicketURL(url) ||
    hasPersistentPtyConnectTicketURL(url) ||
    hasMcpClientTicketURL(url) ||
    isPairingConnectURL(url)
  )
}

/** Whether the request signs in with a session a pairing link issued rather than the server password, which wins. */
export function pairedRequest(request: HttpServerRequest.HttpServerRequest, config: ServerAuth.Info) {
  return credentialFromRequest(request, config.username).pipe(
    Effect.map((credential) => {
      const session = ServerAuth.verifySession(Redacted.value(credential.password), config)
      if (!session && ServerAuth.authorized(credential, config)) return false
      return session || authorizedSessionCookie(request, config)
    }),
  )
}

function authorizedSessionCookie(request: HttpServerRequest.HttpServerRequest, config: ServerAuth.Info) {
  const token = request.cookies[ServerAuth.sessionCookieName(request.headers.host)]
  if (!token) return false
  // Same-site pages on other ports still send this cookie, so only same-origin requests may use it.
  const origin = request.headers.origin
  if (origin !== undefined && URL.parse(origin)?.host !== request.headers.host) return false
  return ServerAuth.verifySession(token, config)
}

export const authorizationRouterMiddleware = HttpRouter.middleware()(
  Effect.gen(function* () {
    const config = yield* ServerAuth.Config
    const rateLimit = yield* ServerRateLimit.Service
    const database = yield* Database.Service
    return (effect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const pathname = new URL(request.url, "http://localhost").pathname
        if (isPublicAuthPath(request.method, pathname) || isPublicUIPath(request.method, pathname) || ticketed(request))
          return yield* effect
        const result = yield* authorizedRequest(request, config, rateLimit, database.db)
        if (result.authorized) return yield* effect
        return unauthorizedResponse(request, result.retryAfter)
      })
  }),
)

export const authorizationLayer = Layer.effect(
  Authorization,
  Effect.gen(function* () {
    const config = yield* ServerAuth.Config
    const rateLimit = yield* ServerRateLimit.Service
    const database = yield* Database.Service
    return Authorization.of((effect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const route = yield* HttpRouter.RouteContext
        const params = yield* HttpServerRequest.ParsedSearchParams
        // Ticketed PTY and client MCP connects (browsers cannot set headers on WebSocket upgrades) and pairing links
        // skip credential checks here; their handlers consume and validate the ticket or code. Use the route and
        // ParsedSearchParams selected by Effect so authorization and handlers cannot disagree about the path or query.
        if (
          (request.method === "GET" &&
            (route.route.path === PTY_CONNECT_PATH ||
              route.route.path === PERSISTENT_PTY_CONNECT_PATH ||
              route.route.path === MCP_CLIENT_PATH) &&
            singleSearchParam(params, PTY_CONNECT_TICKET_QUERY) !== undefined) ||
          route.route.path === PAIRING_CONNECT_PATH
        )
          return yield* effect
        // Machine links authenticate their own handshake before carrying traffic.
        if (route.route.path === MACHINE_LINK_PATH && isWebSocketUpgrade(request)) return yield* effect
        // Media elements cannot send credentials, so a machine file read may carry a signed ticket instead. Verify the
        // ticket against the router's parsed path here so authorization and handler see the exact same parameters.
        if (
          route.route.path === MACHINE_FILE_READ_PATH &&
          (request.method === "GET" || request.method === "HEAD")
        ) {
          const ticket = singleSearchParam(params, MACHINE_FILE_TICKET_QUERY)
          const path = singleSearchParam(params, "path")
          if (ticket !== undefined && path !== undefined && ServerAuth.verifyFileTicket(ticket, path, config))
            return yield* effect
        }
        // Browser stream tunnel upgrades authenticate with a short-lived, single-use attachment-bound ticket
        // in the x-opencode-browser-ticket header, consumed atomically by the handler.
        if (route.route.path === BROWSER_TUNNEL_PATH && hasBrowserTunnelUpgrade(request)) return yield* effect
        const result = yield* authorizedRequest(request, config, rateLimit, database.db)
        if (result.authorized) return yield* effect
        yield* HttpEffect.appendPreResponseHandler((_request, response) =>
          Effect.succeed(
            HttpServerResponse.setHeaders(response, unauthorizedResponse(request, result.retryAfter).headers),
          ),
        )
        return yield* new UnauthorizedError({ message: UNAUTHORIZED_MESSAGE })
      }),
    )
  }),
)
