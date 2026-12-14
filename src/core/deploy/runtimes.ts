import { files, type Runtime } from "./runtimes/shared";
import { python } from "./runtimes/python";
import { go } from "./runtimes/go";
import { rust } from "./runtimes/rust";
import { java } from "./runtimes/java";
import { dotnet } from "./runtimes/dotnet";
import { ruby } from "./runtimes/ruby";
import { php } from "./runtimes/php";
import { elixir } from "./runtimes/elixir";
import { deno, isLume } from "./runtimes/deno";

export { files, head, tail, type Files, type Runtime } from "./runtimes/shared";
export { isLume };

/**
 * An app in Deno or another language than JavaScript, by the files its build tool keeps.
 * The order settles mixed folders: Laravel, Rails or Django with a package.json for their assets.
 */
export function detectRuntime(cwd: string, start?: string): Runtime | undefined {
  const f = files(cwd);
  for (const detect of [deno, java, go, rust, dotnet, elixir, php, python, ruby]) {
    const r = detect(f, start);
    if (r) return r;
  }
}
