import { describe, expect, test } from "vitest";
import { S } from "../../src/ui/app/lib/store";
import { whereChoice } from "../../src/ui/app/views/group/where";

S.state = { groups: [{ site: "blog", servers: ["a", "b"], path: "/p/blog" }] } as unknown as typeof S.state;

describe("whereChoice", () => {
  test("a site in no group goes to its server, with no field", () => {
    const w = whereChoice("shop", "a");
    expect(w.fields).toEqual([]);
    expect(w.sv({})).toEqual(["-s", "a"]);
  });

  test("a server outside the group gets no field", () => {
    expect(whereChoice("blog", "c").fields).toEqual([]);
  });

  test("a group's site asks: every server or this one", () => {
    const w = whereChoice("blog", "a");
    expect(w.fields[0]).toMatchObject({ name: "where", value: "all" });
    expect(w.sv({ where: "all" })).toEqual(["-s", "a,b"]);
    expect(w.sv({ where: "one" })).toEqual(["-s", "a"]);
  });

  test("a change that takes the site away starts on this server only", () => {
    expect(whereChoice("blog", "b", "one").fields[0]).toMatchObject({ value: "one" });
  });

  test("an unset choice (a hidden field) means this server only", () => {
    expect(whereChoice("blog", "b").sv({})).toEqual(["-s", "b"]);
  });
});
