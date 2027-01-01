import { expect, test, vi } from "vitest";

// Dialog fields ask the browser for this once, while they load.
vi.stubGlobal("CSS", { supports: () => false });
const { shownArgv } = await import("../../src/ui/app/lib/jobs");

test("a dialog hides env values and passwords, and names what edge, scale and weight set", () => {
  expect(shownArgv(["env", "shop", "KEY=secret"])).toEqual(["env", "shop", "KEY=…"]);
  expect(shownArgv(["deploy", "-e", "KEY=secret", "--auth-password", "pw"])).toEqual(["deploy", "-e", "KEY=…", "--auth-password", "…"]);
  for (const argv of [
    ["edge", "shop", "m1=off", "--edge", "m3"],
    ["scale", "shop", "web=3"],
    ["weight", "shop", "web=90"],
  ])
    expect(shownArgv(argv)).toEqual(argv);
});
