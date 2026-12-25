import { isSocks5Url, parseSocks5Proxy } from "./socks5.js";

export async function connectSocks5(proxy, host, port, { timeout = 15_000, signal } = {}) {
  const { SocksClient } = await import("socks");
  signal?.throwIfAborted();
  if (Buffer.byteLength(host) > 255) throw new Error("SOCKS5 destination name too long");
  try {
    // Send the hostname to the proxy so local DNS never sees the destination.
    const { socket } = await SocksClient.createConnection({
      command: "connect", proxy, destination: { host, port }, timeout,
      socket_options: { signal },
    });
    return socket;
  } catch (error) {
    // SocksClientError.options includes the proxy credentials.
    throw new Error(`SOCKS5 connection failed: ${error.message}`);
  }
}

export async function createProxyDispatcher(uri, options = {}) {
  const undici = await import("undici");
  if (!isSocks5Url(uri)) return new undici.ProxyAgent({ uri, ...options });

  const proxy = parseSocks5Proxy(uri);
  const { requestTls, keepAliveTimeout, keepAliveMaxTimeout, connectTimeout } = options;
  const upgrade = undici.buildConnector({ ...requestTls, timeout: connectTimeout });
  return new undici.Agent({
    keepAliveTimeout,
    keepAliveMaxTimeout,
    async connect(target, done) {
      const secure = target.protocol === "https:";
      const port = Number(target.port || (secure ? 443 : 80));
      let socket;
      try {
        socket = await connectSocks5(proxy, target.hostname, port, { timeout: connectTimeout });
        if (secure) return upgrade({ ...target, httpSocket: socket }, done);
      } catch (error) {
        socket?.destroy();
        return done(error);
      }
      done(null, socket);
    },
  });
}
