import type { ServerConnection } from "./registry"

/**
 * The sign-in page of the server that serves this page. The app's fetches always carry the stored Basic
 * header, so the server answers 401 and never redirects a browser to its sign-in page; the session cookie
 * the page sets is checked before any Basic header on later fetches, so a stale stored password can no
 * longer lock the app out. A server on another origin cannot send the app back to this page, so it has no
 * sign-in URL and the edit dialog remains the sign-in surface.
 */
export function serverSignInUrl(conn: ServerConnection.Http): string | undefined {
  if (new URL(conn.http.url).origin !== window.location.origin) return
  const url = new URL(conn.http.url)
  url.pathname = "/sign-in"
  url.search = `?next=${encodeURIComponent(window.location.pathname + window.location.search)}`
  return url.toString()
}
