export type Channel = "in_app" | "email" | "sms" | "push";
export type Priority = "normal" | "urgent";
export type Relationship = "requester" | "approver";

export interface Rule {
  recipient: Relationship;
  channels: Channel[];
  priority: Priority;
}

/** Who is told of each event unless the company says otherwise. */
export const MATRIX: Record<"approval.assigned" | "approval.decided", Rule> = {
  "approval.assigned": {
    recipient: "approver",
    channels: ["in_app", "email", "push"],
    priority: "normal",
  },
  "approval.decided": {
    recipient: "requester",
    channels: ["in_app", "email", "push"],
    priority: "normal",
  },
};

export interface Template {
  subject: string;
  body: string;
}

/** Plain text. `{title}`, `{name}` and `{company}` are filled in. */
export const TEMPLATES: Record<string, Record<"en" | "bn", Template>> = {
  "approval.assigned": {
    en: {
      subject: "Waiting for your approval: {title}",
      body: "Hello {name}, “{title}” is waiting for your approval at {company}.",
    },
    bn: {
      subject: "আপনার অনুমোদনের অপেক্ষায়: {title}",
      body: "{name}, {company}-এ “{title}” আপনার অনুমোদনের অপেক্ষায় আছে।",
    },
  },
  "approval.approved": {
    en: {
      subject: "Approved: {title}",
      body: "Hello {name}, your request “{title}” was approved.",
    },
    bn: { subject: "অনুমোদিত: {title}", body: "{name}, আপনার অনুরোধ “{title}” অনুমোদিত হয়েছে।" },
  },
  "approval.rejected": {
    en: {
      subject: "Rejected: {title}",
      body: "Hello {name}, your request “{title}” was rejected.",
    },
    bn: {
      subject: "প্রত্যাখ্যাত: {title}",
      body: "{name}, আপনার অনুরোধ “{title}” প্রত্যাখ্যান করা হয়েছে।",
    },
  },
  "approval.returned": {
    en: {
      subject: "Returned to you: {title}",
      body: "Hello {name}, your request “{title}” was returned for changes.",
    },
    bn: {
      subject: "আপনার কাছে ফেরত: {title}",
      body: "{name}, আপনার অনুরোধ “{title}” সংশোধনের জন্য ফেরত দেওয়া হয়েছে।",
    },
  },
};

export function language(locale: string): "en" | "bn" {
  return locale.toLowerCase().startsWith("bn") ? "bn" : "en";
}

/** One pass, so braces in a filled-in value stay as they are. */
export function render(text: string, values: Record<string, string>): string {
  return text.replace(/\{(\w+)\}/g, (placeholder, key: string) =>
    Object.hasOwn(values, key) ? values[key] : placeholder,
  );
}

/**
 * When quiet hours that are running now end, or null. Times are "HH:MM" on the person's clock.
 * shortcut: counts clock minutes, so it is an hour out on the night the clocks change.
 */
export function quietUntil(
  now: Date,
  timezone: string,
  quiet: { starts: string; ends: string },
): Date | null {
  const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
  let clock: string;
  try {
    clock = new Intl.DateTimeFormat("en-GB", {
      timeZone: timezone,
      hourCycle: "h23",
      hour: "2-digit",
      minute: "2-digit",
    }).format(now);
  } catch {
    // An unknown timezone must not stop the message.
    return null;
  }

  const [at, starts, ends] = [minutes(clock), minutes(quiet.starts), minutes(quiet.ends)];
  const inside = starts < ends ? at >= starts && at < ends : at >= starts || at < ends;
  if (!inside) return null;

  const left = (ends - at + 1440) % 1440;

  return new Date(Math.floor(now.getTime() / 60_000) * 60_000 + left * 60_000);
}
