// OTA images signed as the build signs them (device/cmake/ota_image.py
// `sign`), with the test key in device/certs/test, which the Worker tests'
// OTA_PUBLIC_KEY is the public half of.
import PRIVATE_KEY from "../../device/certs/test/ota-signing.key?raw";
import { bundle } from "./bundle";

export { default as TEST_OTA_PUBLIC_KEY } from "../../device/certs/test/ota-signing.pub.pem?raw";

const ECDSA = { name: "ECDSA", namedCurve: "P-256" } as const;

function der(pem: string) {
  return Uint8Array.from(atob(pem.replace(/-----[A-Z ]+-----|\s/g, "")), (c) => c.charCodeAt(0));
}

const testKey = crypto.subtle.importKey("pkcs8", der(PRIVATE_KEY), ECDSA, false, ["sign"]);

/** A key pair that isn't the release key's. */
export async function otherKey(): Promise<CryptoKey> {
  return (await crypto.subtle.generateKey(ECDSA, false, ["sign", "verify"])).privateKey;
}

export type Fields = { slot: number; release: number; version: string };

/** `binary` as an OTA image signed for these fields, by the test key or `key`. */
export async function signedImage(
  binary: Uint8Array,
  { slot, release, version }: Fields,
  key?: CryptoKey,
): Promise<Uint8Array<ArrayBuffer>> {
  const padded = new Uint8Array(Math.ceil(binary.length / 256) * 256).fill(0xff);
  padded.set(binary);
  const fields = new Uint8Array(192);
  fields.set(new TextEncoder().encode("EHBSIG1\0"));
  const view = new DataView(fields.buffer);
  view.setUint8(8, slot);
  view.setUint32(12, release, true);
  view.setUint32(16, binary.length, true);
  fields.set(new TextEncoder().encode(version), 20);
  const signed = new Uint8Array(padded.length + 192 + 64);
  signed.set(padded);
  signed.set(fields, padded.length);
  const message = signed.subarray(0, padded.length + 192);
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key ?? (await testKey),
    message,
  );
  signed.set(new Uint8Array(signature), padded.length + 192);
  return signed;
}

/** A release's OTA bundle of `version`: both slots' images, signed. */
export async function signedBundle(version: string, release = 1_765_000_000) {
  const binary = new Uint8Array(1000).fill(0x42);
  return bundle(
    await signedImage(binary, { slot: 0, release, version }),
    await signedImage(binary, { slot: 1, release, version }),
  );
}
