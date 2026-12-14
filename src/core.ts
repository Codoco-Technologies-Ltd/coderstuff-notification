import { sign, type KeyObject } from "node:crypto";

export interface Person {
  id: string;
  name: string;
  locale: string | null;
  timezone: string | null;
  email: string | null;
  phone: string | null;
}

export interface Recipients {
  database: string;
  company: { name: string; locale: string; timezone: string; url: string | null };
  users: Person[];
  request: { title: string; status: string } | null;
}

/** core-api's internal API. Each call carries a token signed here that names the company and lasts a minute. */
export class CoreClient {
  private readonly url: string;
  private readonly key: KeyObject;

  constructor(url: string, key: KeyObject) {
    this.url = url;
    this.key = key;
  }

  /** Null when the company is not one to work for any more. */
  async recipients(
    tenantId: string,
    userIds: string[],
    requestId: string | null,
  ): Promise<Recipients | null> {
    let all: Recipients | null = null;

    // core-api takes 500 people at a time.
    for (let from = 0; from < userIds.length; from += 500) {
      const some = await this.ask(tenantId, userIds.slice(from, from + 500), requestId);
      if (some === null) return null;
      all = all === null ? some : { ...some, users: [...all.users, ...some.users] };
    }

    return all;
  }

  private async ask(
    tenantId: string,
    userIds: string[],
    requestId: string | null,
  ): Promise<Recipients | null> {
    const response = await fetch(`${this.url}/internal/v1/recipients`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.token(tenantId)}`,
      },
      body: JSON.stringify({ user_ids: userIds, request_id: requestId }),
      signal: AbortSignal.timeout(5000),
    });

    // Only 410 means that: anything else, a 404 included, is tried again.
    if (response.status === 410) return null;
    if (!response.ok) throw new Error(`core-api answered ${response.status}.`);

    return (await response.json()) as Recipients;
  }

  private token(tenantId: string): string {
    const now = Math.floor(Date.now() / 1000);
    const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const claims = { iss: "notification", aud: "core-api", tid: tenantId, iat: now, exp: now + 60 };
    const unsigned = `${part({ alg: "EdDSA", typ: "JWT" })}.${part(claims)}`;

    return `${unsigned}.${sign(null, Buffer.from(unsigned), this.key).toString("base64url")}`;
  }
}
