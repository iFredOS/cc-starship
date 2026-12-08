// Release signatures. The release script signs "cc-starship <version>\n" + SHA256SUMS.txt with the release key (kept on the
// maintainer's Mac, never in the repo) and uploads SHA256SUMS.txt.sig; the updater installs nothing
// unless that signature checks out with the public half below. A checksum alone only proves a download
// isn't broken: someone able to change a release could replace the file and its checksum together.

/** The release key's public half (Ed25519, raw, base64). */
export const RELEASE_PUBLIC_KEY = "vnrmhRGC2pIBmpDC3JDTvZh2ARGLRPQaFSIc5Don1lk=";

const fromBase64 = (text: string) => Uint8Array.from(atob(text.trim()), (c) => c.charCodeAt(0));

/** The base64 Ed25519 signature of `data`, made with a PKCS#8 private key. */
export async function signData(data: Uint8Array, pkcs8: Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey("pkcs8", pkcs8 as Uint8Array<ArrayBuffer>, "Ed25519", false, [
    "sign",
  ]);
  const sig = new Uint8Array(await crypto.subtle.sign("Ed25519", key, data as Uint8Array<ArrayBuffer>));
  return btoa(String.fromCharCode(...sig));
}

/** True when `signature` (base64, as in a .sig file) is `publicKey`'s signature of `data`. */
export async function verifySigned(
  data: Uint8Array,
  signature: string,
  publicKey: string = RELEASE_PUBLIC_KEY,
): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey("raw", fromBase64(publicKey), "Ed25519", false, ["verify"]);
    const sig = fromBase64(signature);
    if (sig.length !== 64) return false;
    return await crypto.subtle.verify("Ed25519", key, sig, data as Uint8Array<ArrayBuffer>);
  } catch {
    return false;
  }
}

/**
 * What a release signature covers: its version and its SHA256SUMS.txt. Binding the version stops an older
 * release's genuine files and signature from being served again under a newer tag (a downgrade).
 */
function releaseMessage(version: string, sums: Uint8Array): Uint8Array {
  const head = new TextEncoder().encode(`cc-starship ${version}\n`);
  const message = new Uint8Array(head.length + sums.length);
  message.set(head);
  message.set(sums, head.length);
  return message;
}

/** The SHA256SUMS.txt.sig of release `version` (base64), made with the release key. */
export const signRelease = (version: string, sums: Uint8Array, pkcs8: Uint8Array): Promise<string> =>
  signData(releaseMessage(version, sums), pkcs8);

/** True when `signature` is release `version`'s signature of `sums`, by `publicKey`. */
export const verifyRelease = (
  version: string,
  sums: Uint8Array,
  signature: string,
  publicKey: string = RELEASE_PUBLIC_KEY,
): Promise<boolean> => verifySigned(releaseMessage(version, sums), signature, publicKey);
