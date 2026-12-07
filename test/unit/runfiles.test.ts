import { describe, expect, test } from "vitest";
import { composeRefs, runtimeFiles } from "../../src/core/deploy/runfiles";

const e = (path: string, dir = false) => ({ path, dir, size: dir ? 0 : 1 });
// A Rust app: sources, a build script, a config folder the container mounts, an env file.
const folder = [
  e("Cargo.toml"),
  e("compose.yaml"),
  e("compose.staging.yaml"),
  e("config", true),
  e("config/app.toml"),
  e("Dockerfile"),
  e("prod.env"),
  e("scripts", true),
  e("scripts/wasm.sh"),
  e("src", true),
  e("src/main.rs"),
  e("target", true),
  e("target/big.bin"),
];
const compose = `
services:
  motion:
    build: { context: ., dockerfile: Dockerfile }
    env_file: [prod.env, { path: ./missing.env, required: false }]
    volumes:
      - ./config:/etc/motion:ro
      - data:/var/lib/motion
      - /var/run/docker.sock:/var/run/docker.sock
volumes:
  data: {}
`;

describe("--build-local uploads what the server runs", () => {
  test("compose files and what they read, not the sources", () => {
    const run = runtimeFiles(folder, [compose]);
    expect("list" in run && run.list.map((x) => x.path)).toEqual(["compose.yaml", "compose.staging.yaml", "config", "config/app.toml", "prod.env"]);
  });

  test("every kind of reference", () => {
    const text = `
include: [extra/compose.yaml]
configs: { c: { file: ./conf/nginx.conf } }
secrets: { s: { file: secrets/key } }
services:
  a:
    image: x
    extends: { file: base.yaml, service: b }
    label_file: labels.txt
    volumes: [{ type: bind, source: ./www, target: /www }, { type: volume, source: data, target: /d }, "~/x:/x"]
`;
    expect(composeRefs(text).sort()).toEqual(["./conf/nginx.conf", "./www", "base.yaml", "extra/compose.yaml", "labels.txt", "secrets/key", "~/x"]);
  });

  test("a -f file with another name stays, and a mount of the whole folder keeps everything", () => {
    const run = runtimeFiles([...folder, e("deploy.yml")], [], ["deploy.yml"]);
    expect("list" in run && run.list.map((x) => x.path)).toEqual(["compose.yaml", "compose.staging.yaml", "deploy.yml"]);
    const all = runtimeFiles(folder, ["services: { a: { image: x, volumes: ['./:/app'] } }"]);
    expect("list" in all && all.list).toEqual(folder);
  });

  test("a path from a variable keeps the whole upload", () => {
    expect(runtimeFiles(folder, ["services: { a: { image: x, volumes: ['${CONF}:/etc/x'] } }"])).toEqual({ variable: "${CONF}" });
  });
});
