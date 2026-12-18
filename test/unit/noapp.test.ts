import { describe, expect, test } from "vitest";
import { noAppMessage } from "../../src/core/app/app";

describe("an app the server does not have", () => {
  test("lists the server's apps", () => {
    expect(noAppMessage("shop", "vps", ["bla", "blog"])).toBe("no app shop on vps. Apps: bla, blog");
    expect(noAppMessage("shop", "vps", [])).toBe("no app shop on vps. It has no apps yet (lf deploy)");
  });

  test("names the app ./.landfall.json deploys, with the command to run", () => {
    expect(noAppMessage("analogue15", "vps", ["bla", "blog"], "bla", ["tunnel", "analogue15", "admin"])).toBe(
      "no app analogue15 on vps. Apps: bla, blog\nthis folder deploys as bla: lf tunnel bla admin",
    );
    // From lf ui (the name is not on its command line), the folder lf runs in says nothing.
    expect(noAppMessage("analogue15", "vps", ["bla"], "bla", ["ui"])).toBe("no app analogue15 on vps. Apps: bla");
  });

  test("suggests a close name", () => {
    expect(noAppMessage("blgo", "vps", ["blog", "shop"], undefined, ["logs", "blgo", "-n", "40"])).toBe(
      "no app blgo on vps. Apps: blog, shop\ndid you mean blog? lf logs blog -n 40",
    );
    expect(noAppMessage("blog", "vps", ["blog-staging", "shop"])).toBe("no app blog on vps. Apps: blog-staging, shop\ndid you mean blog-staging?");
    // Two close names: no guess.
    expect(noAppMessage("blo", "vps", ["blog", "blob"])).toBe("no app blo on vps. Apps: blog, blob");
  });
});
