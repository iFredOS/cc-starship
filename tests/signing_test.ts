import { assert, assertEquals } from "@std/assert";
import { RELEASE_PUBLIC_KEY, signData, signRelease, verifyRelease, verifySigned } from "../src/signing.ts";
import { testKeys } from "./helpers.ts";

const SUMS = new TextEncoder().encode("abc123  cc-starship-aarch64-apple-darwin\n");

Deno.test("signing: a signature made with the release key checks out with its public half", async () => {
  const k = await testKeys();
  const sig = await signData(SUMS, k.privateKey);
  assert(await verifySigned(SUMS, sig, k.publicKey));
  assert(await verifySigned(SUMS, `${sig}\n`, k.publicKey), "a trailing newline in the .sig file is fine");
});

Deno.test("signing: another key, changed bytes or a damaged signature don't check out (and don't throw)", async () => {
  const k = await testKeys();
  const other = await testKeys();
  const sig = await signData(SUMS, k.privateKey);
  assertEquals(await verifySigned(SUMS, sig, other.publicKey), false);
  const changed = new TextEncoder().encode("ffff99  cc-starship-aarch64-apple-darwin\n");
  assertEquals(await verifySigned(changed, sig, k.publicKey), false);
  for (const bad of ["", "not base64 !!", btoa("short")]) {
    assertEquals(await verifySigned(SUMS, bad, k.publicKey), false, bad);
  }
});

Deno.test("signing: the built-in release key is a 32-byte Ed25519 public key", () => {
  assertEquals(atob(RELEASE_PUBLIC_KEY).length, 32);
});

Deno.test("signing: a release signature names its version; it doesn't check out for another one", async () => {
  const k = await testKeys();
  const sig = await signRelease("1.7.0", SUMS, k.privateKey);
  assert(await verifyRelease("1.7.0", SUMS, sig, k.publicKey));
  assertEquals(await verifyRelease("1.99.0", SUMS, sig, k.publicKey), false);
  assertEquals(await verifySigned(SUMS, sig, k.publicKey), false, "not a bare signature of the sums");
});
