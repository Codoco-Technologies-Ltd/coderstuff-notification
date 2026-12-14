import assert from "node:assert/strict";
import { test } from "node:test";
import { language, quietUntil, render } from "./rules.ts";

test("quiet hours are read on the person's clock and may pass midnight", () => {
  const night = { starts: "22:00", ends: "07:00" };
  // 23:30 in Dhaka (UTC+6): ends 07:00 there, which is 01:00 UTC the next day.
  assert.equal(
    quietUntil(new Date("2026-12-14T17:30:40Z"), "Asia/Dhaka", night)?.toISOString(),
    "2026-12-15T01:00:00.000Z",
  );
  // 06:59 is still quiet, 07:00 is not.
  assert.equal(
    quietUntil(new Date("2026-12-14T00:59:00Z"), "Asia/Dhaka", night)?.toISOString(),
    "2026-12-14T01:00:00.000Z",
  );
  assert.equal(quietUntil(new Date("2026-12-14T01:00:00Z"), "Asia/Dhaka", night), null);
  assert.equal(
    quietUntil(new Date("2026-12-14T12:00:00Z"), "UTC", { starts: "13:00", ends: "14:00" }),
    null,
  );
  assert.equal(quietUntil(new Date(), "Nowhere/Town", night), null);
});

test("templates fill in once and keep braces in values", () => {
  assert.equal(
    render("{title} for {name} {unknown}", { title: "{name}", name: "Rina" }),
    "{name} for Rina {unknown}",
  );
  assert.equal(language("bn-BD"), "bn");
  assert.equal(language("fr"), "en");
});
