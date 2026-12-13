import tls from "node:tls";

// Supplying `ca` replaces Node's roots. Keep public trust for pass-through hosts.
export function proxyTlsOptions(caPem) {
  if (!caPem) return {};
  const ca = [...(tls.getCACertificates?.("default") ?? tls.rootCertificates), caPem];
  const trust = { ca, rejectUnauthorized: true };
  return { requestTls: trust, proxyTls: trust };
}
