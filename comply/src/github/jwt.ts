/**
 * The GitHub App's own credential: a short-lived JWT signed with the app's private key (RS256),
 * which GitHub exchanges for a one-hour installation token. GitHub hands out the key as PKCS#1
 * ("BEGIN RSA PRIVATE KEY"); WebCrypto imports only PKCS#8, so a PKCS#1 key is wrapped first.
 */

const b64ToBytes = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

export const base64url = (bytes: Uint8Array | string) =>
  btoa(typeof bytes === "string" ? bytes : String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

/** DER length octets. */
function derLength(n: number): number[] {
  if (n < 0x80) return [n];
  const out: number[] = [];
  for (let v = n; v > 0; v >>= 8) out.unshift(v & 0xff);
  return [0x80 | out.length, ...out];
}

/** AlgorithmIdentifier { rsaEncryption (1.2.840.113549.1.1.1), NULL } */
const RSA_ALGORITHM = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];

/** PKCS#8 PrivateKeyInfo { version 0, rsaEncryption, OCTET STRING { the PKCS#1 key } }. */
export function pkcs1ToPkcs8(pkcs1: Uint8Array): Uint8Array {
  const body = [0x02, 0x01, 0x00, ...RSA_ALGORITHM, 0x04, ...derLength(pkcs1.length), ...pkcs1];
  return new Uint8Array([0x30, ...derLength(body.length), ...body]);
}

/**
 * A PEM private key (PKCS#1 or PKCS#8) as PKCS#8 DER. Accepts the key with real newlines or with
 * literal "\n" (how it often ends up in an env file).
 */
export function pemToPkcs8(pem: string): Uint8Array {
  const text = pem.replace(/\\n/g, "\n").trim();
  const m = text.match(/-----BEGIN (RSA )?PRIVATE KEY-----([\s\S]+?)-----END (RSA )?PRIVATE KEY-----/);
  if (!m) throw new Error("GITHUB_APP_PRIVATE_KEY isn't a PEM private key.");
  const der = b64ToBytes(m[2]!.replace(/\s+/g, ""));
  return m[1] ? pkcs1ToPkcs8(der) : der;
}

const keys = new Map<string, Promise<CryptoKey>>();

export function importAppKey(pem: string): Promise<CryptoKey> {
  let k = keys.get(pem);
  if (!k) {
    k = crypto.subtle.importKey("pkcs8", pemToPkcs8(pem), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
    k.catch(() => keys.delete(pem));
    keys.set(pem, k);
  }
  return k;
}

/**
 * The app's JWT: iat 60 s in the past (clock drift), exp 9 minutes ahead (GitHub allows at most
 * 10), iss = the client id (GitHub recommends it over the app id).
 */
export async function appJwt(pem: string, issuer: string, nowMs = Date.now()): Promise<string> {
  const now = Math.floor(nowMs / 1000);
  const head = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: issuer }));
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", await importAppKey(pem), new TextEncoder().encode(`${head}.${claims}`));
  return `${head}.${claims}.${base64url(new Uint8Array(sig))}`;
}
