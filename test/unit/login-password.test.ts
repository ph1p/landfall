import { expect, test } from "vitest";

test("$LANDFALL_PASSWORD leaves the environment at its first read, and later reads still get it", async () => {
  process.env.LANDFALL_PASSWORD = "hunter2";
  const { loginPassword } = await import("../../src/core/ssh/login");
  expect(await loginPassword()).toBe("hunter2");
  expect(process.env.LANDFALL_PASSWORD).toBeUndefined();
  // A group runs setup once per server.
  expect(await loginPassword()).toBe("hunter2");
});
