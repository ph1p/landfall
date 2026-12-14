import { dockerfile, procfile, head, tail, type Files, type Runtime } from "./shared";

export function elixir(f: Files, given?: string): Runtime | undefined {
  const mix = f.read("mix.exs");
  if (!mix) return;
  const phoenix = /:phoenix\b/.test(mix);
  const start = procfile(f, given) ?? (phoenix ? "mix phx.server" : undefined);
  if (!start) return;
  const version = f.read(".tool-versions").match(/^elixir\s+(\d+\.\d+)/m)?.[1] ?? "1.18";
  const tool = phoenix ? "Phoenix" : "Elixir";
  return {
    name: "Elixir",
    tool,
    start,
    port: 4000,
    build: phoenix && /"assets\.deploy"/.test(mix) ? "mix assets.deploy" : undefined,
    secret: phoenix ? "SECRET_KEY_BASE" : undefined,
    note: phoenix ? "Phoenix needs SECRET_KEY_BASE: lf deploy -e SECRET_KEY_BASE=$(mix phx.gen.secret) (once, it stays in the site's .env)" : undefined,
    ignore: [".git", "_build", "deps", ".elixir_ls"],
    dockerfile: (o) =>
      dockerfile([
        head(tool),
        `FROM elixir:${version}`,
        "ENV MIX_ENV=prod PHX_SERVER=true",
        "WORKDIR /app",
        "RUN mix local.hex --force && mix local.rebar --force",
        "COPY mix.exs mix.lock* ./",
        "RUN mix deps.get --only prod && mix deps.compile",
        "COPY . .",
        "RUN mix compile",
        o.build && `RUN ${o.build}`,
        tail(o),
      ]),
  };
}
