import { createPrivateKey, type KeyObject } from "node:crypto";

export interface Config {
  rabbitmqUrl: string;
  retryMs: number;
  database: { host: string; port: number; user: string; password: string };
  coreApiUrl: string;
  signingKey: KeyObject;
}

/** Read once at start, so a missing setting stops the service there and not at the first event. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const required = (name: string): string => {
    const value = env[name];
    if (!value) throw new Error(`${name} is not set.`);
    return value;
  };

  return {
    rabbitmqUrl: required("RABBITMQ_URL"),
    retryMs: Number(env.RETRY_MS ?? 30_000),
    database: {
      host: required("DB_HOST"),
      port: Number(env.DB_PORT ?? 5432),
      user: required("DB_USERNAME"),
      password: required("DB_PASSWORD"),
    },
    coreApiUrl: required("CORE_API_URL").replace(/\/+$/, ""),
    signingKey: createPrivateKey({
      key: Buffer.from(required("SERVICE_SIGNING_KEY"), "base64"),
      format: "der",
      type: "pkcs8",
    }),
  };
}
