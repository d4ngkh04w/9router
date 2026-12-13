import { X509Certificate } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { isLocalRequest } from "@/dashboardGuard";

// Import once on local save. Requests and restored databases never trigger file reads.
export async function applyPoolCa(request, body, updates, existing = {}) {
  if ((updates.type || existing.type || "http") !== "http") {
    if (body.caPath) return "CA certificates require an HTTP proxy pool";
    if (existing.caPath) Object.assign(updates, { caPath: "", caPem: "" });
    return;
  }
  if (body.caPath === undefined) return;
  if (typeof body.caPath !== "string") return "Invalid CA path";
  const caPath = body.caPath.trim();
  if (!caPath && !existing.caPath) return;
  if (!isLocalRequest(request)) {
    if (caPath === existing.caPath) return;
    return "Edit the CA certificate from the local dashboard";
  }
  if (!caPath) {
    Object.assign(updates, { caPath: "", caPem: "" });
    return;
  }
  if (!path.isAbsolute(caPath) || /[\r\n\0]/.test(caPath) ||
      (process.platform === "win32" && !/^[a-z]:[\\/]/i.test(caPath))) {
    return "Enter an absolute local CA path";
  }
  try {
    const info = await stat(caPath);
    if (!info.isFile() || info.size > 64 * 1024) return "Expected a CA certificate file up to 64 KiB";
    const pem = (await readFile(caPath, "utf8")).trim();
    const cert = new X509Certificate(pem);
    const caPem = cert.toString();
    if (!cert.ca || caPem.replace(/[\r\n]/g, "") !== pem.replace(/[\r\n]/g, "")) {
      return "Expected one public CA certificate (PEM, no private key)";
    }
    Object.assign(updates, { caPath, caPem });
  } catch {
    return "Cannot read a valid PEM certificate at that path";
  }
}
