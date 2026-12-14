// Prints a new key pair: the first line goes in this service's .env, the second in core-api's.
import { generateKeyPairSync } from "node:crypto";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const raw = Buffer.from(publicKey.export({ format: "jwk" }).x as string, "base64url");

console.log(
  `SERVICE_SIGNING_KEY=${privateKey.export({ format: "der", type: "pkcs8" }).toString("base64")}`,
);
console.log(`SERVICE_NOTIFICATION_PUBLIC_KEY=${raw.toString("base64")}`);
