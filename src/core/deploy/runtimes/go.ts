import { basename, join } from "node:path";
import { dockerfile, head, tail, type Files, type Runtime } from "./shared";

export function go(f: Files): Runtime | undefined {
  const mod = f.read("go.mod");
  if (!mod) return;
  // A Hugo site has a go.mod too, but no main package.
  const hasMain = (dir: string) => f.list(dir).some((n) => n.endsWith(".go") && !n.endsWith("_test.go") && /^package main\b/m.test(f.read(join(dir, n))));
  const name = basename(mod.match(/^module\s+(\S+)/m)?.[1] ?? "app");
  const cmds = f.list("cmd").filter((d) => hasMain(`cmd/${d}`));
  const pkg = hasMain(".") ? "." : cmds.length ? `./cmd/${cmds.includes(name) ? name : cmds[0]}` : undefined;
  if (!pkg) return;
  const version = mod.match(/^go\s+(\d+\.\d+)/m)?.[1] ?? "1";
  const fw = Object.entries({ "gin-gonic/gin": "Gin", "labstack/echo": "Echo", "gofiber/fiber": "Fiber", "go-chi/chi": "chi", "gorilla/mux": "Gorilla" }).find(
    ([m]) => mod.includes(m),
  )?.[1];
  const tool = fw ? `Go (${fw})` : "Go";
  return {
    name: "Go",
    tool,
    port: 8080,
    build: `CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/app ${pkg}`,
    start: "app",
    ignore: [".git"],
    dockerfile: (o) =>
      dockerfile([
        head(tool),
        `FROM golang:${version} AS build`,
        "WORKDIR /src",
        "COPY go.mod go.sum* ./",
        "RUN go mod download",
        "COPY . .",
        // The build writes its binaries to /out: they are all the image takes from it.
        o.build && `RUN mkdir -p /out && ${o.build}`,
        "",
        "FROM alpine:3",
        "RUN apk add --no-cache ca-certificates tzdata",
        "WORKDIR /app",
        // The project's files too: templates and assets the app reads at run time.
        "COPY . .",
        "COPY --from=build /out/ /usr/local/bin/",
        tail(o),
      ]),
  };
}
