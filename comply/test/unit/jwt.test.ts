import { describe, expect, it } from "vitest";
import { appJwt, pemToPkcs8 } from "../../src/github/jwt";

/** The PKCS#1 key inside a PKCS#8 one (what GitHub hands out), for the test. */
function pkcs8ToPkcs1(der: Uint8Array): Uint8Array {
  let i = 0;
  const len = () => {
    const first = der[i++]!;
    if (first < 0x80) return first;
    let n = 0;
    for (let k = 0; k < (first & 0x7f); k++) n = (n << 8) | der[i++]!;
    return n;
  };
  i++; // SEQUENCE
  len();
  i += 3; // INTEGER 0
  i++; // AlgorithmIdentifier SEQUENCE
  const alg = len(); // (read first: `i += len()` would add to the old i)
  i += alg;
  i++; // OCTET STRING
  const n = len();
  return der.slice(i, i + n);
}

const pem = (label: string, der: Uint8Array) =>
  `-----BEGIN ${label}-----\n${btoa(String.fromCharCode(...der)).replace(/(.{64})/g, "$1\n")}\n-----END ${label}-----\n`;

async function keyPair() {
  const k = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const pkcs8 = new Uint8Array((await crypto.subtle.exportKey("pkcs8", k.privateKey)) as ArrayBuffer);
  return { publicKey: k.publicKey, pkcs8, pkcs1: pkcs8ToPkcs1(pkcs8) };
}

const b64urlDecode = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

describe("GitHub App key and JWT", () => {
  it("wraps GitHub's PKCS#1 key into the same PKCS#8 bytes, and reads PKCS#8 as is, with real or escaped newlines", async () => {
    const { pkcs8, pkcs1 } = await keyPair();
    expect(pemToPkcs8(pem("RSA PRIVATE KEY", pkcs1))).toEqual(pkcs8);
    expect(pemToPkcs8(pem("PRIVATE KEY", pkcs8))).toEqual(pkcs8);
    expect(pemToPkcs8(pem("RSA PRIVATE KEY", pkcs1).replace(/\n/g, "\\n"))).toEqual(pkcs8);
    expect(() => pemToPkcs8("not a key")).toThrow();
  });

  it("signs an RS256 JWT GitHub accepts: iat 60 s back, exp under 10 minutes, iss the client id", async () => {
    const { publicKey, pkcs1 } = await keyPair();
    const now = Date.UTC(2026, 11, 10, 12);
    const jwt = await appJwt(pem("RSA PRIVATE KEY", pkcs1), "Iv23client", now);
    const [h, p, sig] = jwt.split(".");
    expect(JSON.parse(new TextDecoder().decode(b64urlDecode(h!)))).toEqual({ alg: "RS256", typ: "JWT" });
    const claims = JSON.parse(new TextDecoder().decode(b64urlDecode(p!)));
    expect(claims).toEqual({ iat: now / 1000 - 60, exp: now / 1000 + 540, iss: "Iv23client" });
    expect(claims.exp - now / 1000).toBeLessThan(600);
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", publicKey, b64urlDecode(sig!), new TextEncoder().encode(`${h}.${p}`));
    expect(ok).toBe(true);
  });
});
