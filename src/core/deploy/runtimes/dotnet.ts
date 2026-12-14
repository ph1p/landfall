import { basename } from "node:path";
import { dockerfile, head, tail, type Files, type Runtime } from "./shared";

export function dotnet(f: Files): Runtime | undefined {
  const isProj = (n: string) => /\.(cs|fs|vb)proj$/.test(n);
  const top = f.list();
  // A project file at the top, or a solution with its projects one level down (or below src/).
  const bases = top.some(isProj) ? [] : top.some((n) => n.endsWith(".sln") || n.endsWith(".slnx")) ? [".", "src"] : [];
  const candidates = [
    ...top.filter(isProj),
    ...bases.flatMap((base) =>
      f.list(base).flatMap((d) =>
        f
          .list(`${base}/${d}`)
          .filter(isProj)
          .map((n) => `${base === "." ? "" : "src/"}${d}/${n}`),
      ),
    ),
  ].map((p) => ({ p, text: f.read(p) }));
  const found = candidates.find((c) => /Sdk="Microsoft\.NET\.Sdk\.Web"/.test(c.text)) ?? candidates.find((c) => /<OutputType>Exe<\/OutputType>/i.test(c.text));
  if (!found) return;
  const { p: proj, text } = found;
  const web = /Sdk="Microsoft\.NET\.Sdk\.Web"/.test(text);
  const version = text.match(/<TargetFrameworks?>net(\d+\.\d+)/)?.[1] ?? "10.0";
  const name = text.match(/<AssemblyName>([^<]+)</)?.[1] ?? basename(proj).replace(/\.\w+proj$/, "");
  const tool = web ? "ASP.NET Core" : ".NET";
  return {
    name: ".NET",
    tool,
    port: 8080,
    build: `dotnet publish "${proj}" -c Release -o /out`,
    start: `dotnet ${name}.dll`,
    ignore: [".git", "bin", "obj", ".vs"],
    dockerfile: (o) =>
      dockerfile([
        head(tool),
        `FROM mcr.microsoft.com/dotnet/sdk:${version} AS build`,
        "WORKDIR /src",
        "COPY . .",
        // The build publishes to /out: all the image takes from it.
        o.build && `RUN ${o.build}`,
        "",
        `FROM mcr.microsoft.com/dotnet/${web ? "aspnet" : "runtime"}:${version}`,
        "WORKDIR /app",
        "COPY --from=build /out/ ./",
        tail(o, `ASPNETCORE_URLS=http://+:${o.port}`),
      ]),
  };
}
