export function isSocks5Url(value) {
  return /^socks5h?:/i.test(value?.trim() || "");
}

export function parseSocks5Proxy(value) {
  try {
    const url = new URL(value);
    if (!isSocks5Url(value) || !url.hostname || url.port === "0" ||
        (url.pathname && url.pathname !== "/") || url.search || url.hash) throw new Error();
    const userId = decodeURIComponent(url.username);
    const password = decodeURIComponent(url.password);
    // RFC 1929 uses one byte for each credential length.
    const encoder = new TextEncoder();
    if (encoder.encode(userId).length > 255 || encoder.encode(password).length > 255) throw new Error();
    return {
      type: 5,
      host: url.hostname.replace(/^\[|\]$/g, ""),
      port: Number(url.port || 1080),
      userId,
      password,
    };
  } catch {
    throw new Error("Invalid SOCKS5 proxy URL. Use socks5://[user:password@]host:port or socks5h://host:port");
  }
}
