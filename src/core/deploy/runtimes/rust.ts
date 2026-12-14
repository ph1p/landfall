import { dockerfile, head, tail, type Files, type Runtime } from "./shared";

export function rust(f: Files): Runtime | undefined {
  const cargo = f.read("Cargo.toml");
  if (!cargo) return;
  const bin =
    cargo.match(/\[\[bin\]\][^[]*?\bname\s*=\s*"([^"]+)"/)?.[1] ??
    (f.has("src/main.rs") ? cargo.match(/\[package\][^[]*?\bname\s*=\s*"([^"]+)"/)?.[1] : undefined);
  if (!bin) return;
  const fw = Object.entries({ axum: "Axum", "actix-web": "Actix Web", rocket: "Rocket", warp: "warp", poem: "Poem" }).find(([c]) =>
    new RegExp(`^${c}\\s*=`, "m").test(cargo),
  )?.[1];
  const tool = fw ? `Rust (${fw})` : "Rust";
  return {
    name: "Rust",
    tool,
    port: 8080,
    build: `cargo build --release${f.has("Cargo.lock") ? " --locked" : ""} && cp target/release/${bin} /out/`,
    start: bin,
    ignore: [".git", "target"],
    dockerfile: (o) =>
      dockerfile([
        head(tool),
        "FROM rust:1-slim-bookworm AS build",
        "RUN apt-get update && apt-get install -y --no-install-recommends pkg-config libssl-dev && rm -rf /var/lib/apt/lists/*",
        "WORKDIR /src",
        "COPY . .",
        // The build copies its binaries to /out: they are all the image takes from it.
        o.build && `RUN mkdir -p /out && ${o.build}`,
        "",
        "FROM debian:bookworm-slim",
        "RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates libssl3 && rm -rf /var/lib/apt/lists/*",
        "WORKDIR /app",
        "COPY . .",
        "COPY --from=build /out/ /usr/local/bin/",
        tail(o),
      ]),
  };
}
