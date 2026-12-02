/**
 * Network proxy support for Skills Sync.
 *
 * Node's built-in `fetch` ignores the proxy environment variables unless the
 * process was started with `--use-env-proxy`, and `undici` is not resolvable
 * from a plugin directory (the profile's node_modules sits beside the plugin,
 * not above it). So everything here is implemented on `node:http`,
 * `node:https` and `node:tls` — no dependencies at all.
 *
 * Two consumers:
 *   1. `gitProxyConfig()` → `-c http.proxy=…` arguments for git subprocesses.
 *   2. `proxyFetch()`      → HTTPS-over-CONNECT requests for the hosting APIs.
 */

import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'

/** Ports commonly used by local proxy clients (Clash, v2rayN, Surge, …). */
export const CANDIDATE_HOSTS = ['127.0.0.1', 'localhost']
export const CANDIDATE_PORTS = [7890, 7897, 10809, 10808, 7891, 1080, 8889]

/**
 * Parse `http://host:port`, `host:port`, `socks5://host:port`.
 * Returns undefined when the text is not a usable proxy address.
 * Credentials, when present, are kept out of `url` so they never reach logs.
 */
export function parseProxyUrl(raw) {
  let text = String(raw ?? '').trim()
  if (text.length === 0) return undefined

  // A bare port number is shorthand for the same port on localhost.
  const barePort = /^(\d{1,5})$/.exec(text)
  if (barePort) {
    const port = Number(barePort[1])
    if (port <= 0 || port > 65535) return undefined
    text = `http://127.0.0.1:${port}`
  }

  const match = /^(?:(https?|socks5h?|socks4):\/\/)?(?:([^:@/\s]+)(?::([^@/\s]*))?@)?(\[[^\]]+\]|[^:/\s@]+)(?::(\d{1,5}))?\/?$/i.exec(text)
  if (!match) return undefined
  const protocol = (match[1] ?? 'http').toLowerCase()
  const host = match[4].replace(/^\[|\]$/g, '')
  const port = Number(match[5] ?? (protocol.startsWith('socks') ? 1080 : 8080))
  if (!host || !Number.isFinite(port) || port <= 0 || port > 65535) return undefined
  // IPv6 literals must stay bracketed inside a URL.
  const urlHost = host.includes(':') ? `[${host}]` : host
  return {
    protocol,
    host,
    port,
    username: match[2] === undefined ? '' : decodeURIComponent(match[2]),
    password: match[3] === undefined ? '' : decodeURIComponent(match[3]),
    /** Credential-free form, safe for logs, UI and `.git/config`. */
    url: `${protocol}://${urlHost}:${port}`,
    /** `socks*` cannot be tunnelled by this module; git can still use them. */
    tunnelable: protocol === 'http' || protocol === 'https',
  }
}

/** Build the Proxy-Authorization header, if the proxy needs one. */
export function proxyAuthHeader(proxy) {
  if (!proxy?.username) return undefined
  const raw = `${proxy.username}:${proxy.password ?? ''}`
  return `Basic ${Buffer.from(raw, 'utf8').toString('base64')}`
}

/**
 * Open a CONNECT tunnel through an HTTP proxy.
 * Resolves with a raw socket that can be handed to `tls.connect`.
 */
export function connectTunnel(proxy, host, port, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const authority = `${host}:${port}`
    const headers = { host: authority }
    const auth = proxyAuthHeader(proxy)
    if (auth) headers['proxy-authorization'] = auth

    const request = http.request({
      host: proxy.host,
      port: proxy.port,
      method: 'CONNECT',
      path: authority,
      headers,
      timeout: timeoutMs,
    })

    const fail = (error) => {
      request.destroy()
      reject(error)
    }

    request.on('connect', (response, socket) => {
      if (response.statusCode !== 200) {
        socket.destroy()
        reject(new Error(`代理拒绝连接（CONNECT ${response.statusCode}）`))
        return
      }
      resolve(socket)
    })
    request.on('timeout', () => fail(new Error(`连接代理超时（${timeoutMs}ms）`)))
    request.on('error', fail)
    request.end()
  })
}

/** Collect a response body into a string. */
function readAll(stream) {
  return new Promise((resolve, reject) => {
    const chunks = []
    stream.on('data', (chunk) => chunks.push(chunk))
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    stream.on('error', reject)
  })
}

/**
 * `fetch`-shaped request that honours an optional proxy.
 *
 * @param {string} url absolute http(s) URL
 * @param {{ proxy?: object, method?: string, headers?: object, body?: string, timeoutMs?: number }} options
 * @returns {Promise<{ ok: boolean, status: number, text: string, json: () => any }>}
 */
export async function proxyFetch(url, options = {}) {
  const { proxy, method = 'GET', headers = {}, body, timeoutMs = 20000 } = options
  const target = new URL(url)

  if (!proxy) {
    const response = await fetch(url, {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await response.text()
    return {
      ok: response.ok,
      status: response.status,
      text,
      json: () => {
        try {
          return JSON.parse(text)
        } catch {
          return undefined
        }
      },
    }
  }

  const response = await new Promise((resolve, reject) => {
    const isHttps = target.protocol === 'https:'
    const port = Number(target.port || (isHttps ? 443 : 80))
    const requestHeaders = { ...headers, host: target.host }

    const send = (createConnection) => {
      const request = (isHttps ? https : http).request(
        {
          method,
          headers: requestHeaders,
          agent: false,
          ...(createConnection ? { createConnection } : {}),
          ...(isHttps ? {} : { path: target.href, host: proxy.host, port: proxy.port }),
          ...(isHttps ? { path: `${target.pathname}${target.search}`, hostname: target.hostname, port } : {}),
        },
        (res) => resolve({ status: res.statusCode ?? 0, stream: res }),
      )
      request.on('timeout', () => request.destroy(new Error(`请求超时（${timeoutMs}ms）`)))
      request.on('error', reject)
      if (body !== undefined) request.write(body)
      request.end()
    }

    if (!isHttps) {
      // Plain HTTP can be proxied by sending the absolute URL to the proxy.
      const auth = proxyAuthHeader(proxy)
      if (auth) requestHeaders['proxy-authorization'] = auth
      send(undefined)
      return
    }

    if (!proxy.tunnelable) {
      reject(new Error(`不支持的代理协议：${proxy.protocol}（仅支持 http/https 代理）`))
      return
    }

    connectTunnel(proxy, target.hostname, port, timeoutMs)
      .then((socket) => {
        send(() => tls.connect({ socket, servername: target.hostname }))
      })
      .catch(reject)
  })

  const text = await readAll(response.stream)
  return {
    ok: response.status >= 200 && response.status < 300,
    status: response.status,
    text,
    json: () => {
      try {
        return JSON.parse(text)
      } catch {
        return undefined
      }
    },
  }
}

/**
 * Check that a proxy really reaches the internet.
 * Returns latency in milliseconds, or a reason when it does not.
 */
export async function testProxy(proxy, { host = 'api.github.com', port = 443, timeoutMs = 6000 } = {}) {
  if (!proxy) return { ok: false, reason: '代理地址无法解析' }
  if (!proxy.tunnelable) {
    return { ok: true, tunnelable: false, url: proxy.url, note: 'socks 代理仅能用于 git，无法用于内置 API 请求' }
  }
  const started = Date.now()
  try {
    const socket = await connectTunnel(proxy, host, port, timeoutMs)
    socket.destroy()
    return { ok: true, url: proxy.url, latencyMs: Date.now() - started, target: `${host}:${port}` }
  } catch (error) {
    return {
      ok: false,
      url: proxy.url,
      latencyMs: Date.now() - started,
      target: `${host}:${port}`,
      reason: error instanceof Error ? error.message : String(error),
    }
  }
}

/**
 * Probe well-known local proxy ports and return the first that can reach the
 * internet. Used by the `auto` mode so a machine with Clash/v2rayN running on
 * a default port works without any configuration.
 */
export async function detectProxy({ hosts = CANDIDATE_HOSTS, ports = CANDIDATE_PORTS, timeoutMs = 1500 } = {}) {
  const candidates = []
  for (const host of hosts) {
    for (const port of ports) {
      const parsed = parseProxyUrl(`http://${host}:${port}`)
      if (parsed) candidates.push(parsed)
    }
  }

  // Race: first successful tunnel wins, the rest are abandoned.
  const attempts = candidates.map(async (candidate) => {
    const socket = await connectTunnel(candidate, 'api.github.com', 443, timeoutMs)
    socket.destroy()
    return candidate
  })

  try {
    return await Promise.any(attempts)
  } catch {
    return undefined
  }
}

/** Proxy address from the environment, if the process has one. */
export function proxyFromEnv(env = process.env) {
  const raw =
    env.HTTPS_PROXY ?? env.https_proxy ?? env.ALL_PROXY ?? env.all_proxy ?? env.HTTP_PROXY ?? env.http_proxy ?? ''
  return parseProxyUrl(raw)
}

/**
 * `git -c …` arguments that force (or disable) a proxy for one invocation.
 * An explicit empty value overrides both the environment and `.gitconfig`,
 * which is what makes `off` and `custom` deterministic. Passing `undefined`
 * leaves git to its own configuration; passing `null` disables the proxy.
 */
export function gitProxyConfig(proxy) {
  if (proxy === undefined) return []
  return ['-c', `http.proxy=${proxy?.url ?? ''}`, '-c', `https.proxy=${proxy?.url ?? ''}`]
}
