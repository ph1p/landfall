import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { HttpError } from "../../src/ui/server/http";
import { receiveMultipart } from "../../src/ui/server/multipart";

// Uploads land under the config folder: a temp one, never the real ~/.config/landfall.
const config = fs.mkdtempSync(join(tmpdir(), "lf-upload-"));
process.env.LANDFALL_CONFIG_DIR = config;
const { receiveUpload, unpack } = await import("../../src/ui/server/local");

/** A form as the browser sends it, cut into chunks of `size` bytes (boundaries land anywhere). */
async function form(entries: [string, string | File][], size = 7) {
  const fd = new FormData();
  for (const [k, v] of entries) fd.append(k, v);
  const r = new Response(fd);
  const type = r.headers.get("content-type")!;
  const all = new Uint8Array(await r.arrayBuffer());
  let at = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(ctl) {
      if (at >= all.length) return ctl.close();
      ctl.enqueue(all.slice(at, (at += size)));
    },
  });
  return { body, type };
}
const request = async (entries: [string, string | File][], size?: number) => {
  const { body, type } = await form(entries, size);
  return new Request("http://127.0.0.1/api/upload", { method: "POST", body, headers: { "content-type": type }, duplex: "half" } as RequestInit);
};
const tmp = () => fs.mkdtempSync(join(tmpdir(), "lf-parts-"));
const uploads = () => fs.readdirSync(join(config, "uploads")).filter((n) => n.startsWith("u-"));

describe("multipart", () => {
  test("reads fields and streams files to disk, whatever the chunks", async () => {
    // Content that looks like a boundary or a part's end must come through as it is.
    const tricky = "a\r\n--\r\n--x\r\nContent-Disposition: form-data\r\n\r\nb";
    for (const size of [1, 3, 64, 1 << 20]) {
      const dir = tmp();
      const { body, type } = await form(
        [
          ["file", new File([tricky], "a.txt")],
          ["path", "site/a.txt"],
          ["file", new File([""], "empty")],
          ["path", "site/ü b.txt"],
        ],
        size,
      );
      const got = await receiveMultipart(body, type, (i) => join(dir, String(i)));
      expect(got.fields.get("path")).toEqual(["site/a.txt", "site/ü b.txt"]);
      expect(got.files.map((f) => [f.name, f.filename, f.size])).toEqual([
        ["file", "a.txt", tricky.length],
        ["file", "empty", 0],
      ]);
      expect(fs.readFileSync(got.files[0].path, "utf8")).toBe(tricky);
      expect(fs.readFileSync(got.files[1].path, "utf8")).toBe("");
    }
  });

  test("refuses what is not form data, or ends early", async () => {
    const empty = new ReadableStream<Uint8Array>({ start: (c) => c.close() });
    await expect(receiveMultipart(empty, "application/json", () => "")).rejects.toThrow("no boundary");
    const cut = new ReadableStream<Uint8Array>({
      start: (c) => (c.enqueue(new TextEncoder().encode('--b\r\ncontent-disposition: form-data; name="x"\r\n\r\nhal')), c.close()),
    });
    await expect(receiveMultipart(cut, "multipart/form-data; boundary=b", () => "")).rejects.toMatchObject({ status: 400 });
  });

  test("a body cut off by its limit fails with the limit's error", async () => {
    const dir = tmp();
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('--b\r\ncontent-disposition: form-data; name="file"; filename="a"\r\n\r\nxxxx'));
        c.error(new HttpError("request too large", 413));
      },
    });
    await expect(receiveMultipart(body, "multipart/form-data; boundary=b", (i) => join(dir, String(i)))).rejects.toMatchObject({ status: 413 });
  });
});

describe("upload", () => {
  test("puts dropped files under their paths, inside the upload folder", async () => {
    const up = await receiveUpload(
      await request([
        ["file", new File(["<h1>hi</h1>"], "index.html")],
        ["path", "blog/index.html"],
        ["file", new File(["x"], "evil")],
        ["path", "blog/../../../evil"],
      ]),
    );
    expect(up.files).toBe(2);
    // The one top folder is what to deploy.
    expect(up.path.endsWith(join("files", "blog"))).toBe(true);
    expect(fs.readFileSync(join(up.path, "index.html"), "utf8")).toBe("<h1>hi</h1>");
    // ../ is dropped from a path: it stays in the folder.
    expect(fs.readFileSync(join(up.path, "evil"), "utf8")).toBe("x");
    expect(fs.existsSync(join(up.path, "..", "..", ".parts"))).toBe(false);
    // Deploy keeps the mode: a web server in the container (another user) must read the file.
    expect(fs.statSync(join(up.path, "index.html")).mode & 0o004).toBe(0o004);
  });

  test("refuses a form without files, or with paths that do not match, and leaves nothing behind", async () => {
    const before = uploads().length;
    await expect(receiveUpload(await request([["path", "a"]]))).rejects.toThrow("no files in the upload");
    const two = await request([
      ["file", new File(["a"], "a")],
      ["path", "a"],
      ["file", new File(["b"], "b")],
    ]);
    await expect(receiveUpload(two)).rejects.toThrow("paths do not match");
    expect(uploads().length).toBe(before);
  });

  test("takes one upload at a time", async () => {
    let more!: (c: ReadableStreamDefaultController<Uint8Array>) => void;
    let slowCtl!: ReadableStreamDefaultController<Uint8Array>;
    const slow = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('--b\r\ncontent-disposition: form-data; name="file"; filename="a"\r\n\r\nxx'));
        more = (ctl) => (ctl.enqueue(new TextEncoder().encode("\r\n--b--\r\n")), ctl.close());
        slowCtl = c;
      },
    });
    const first = receiveUpload(
      new Request("http://127.0.0.1/api/upload", {
        method: "POST",
        body: slow,
        headers: { "content-type": "multipart/form-data; boundary=b" },
        duplex: "half",
      } as RequestInit),
    );
    await expect(receiveUpload(await request([["file", new File(["a"], "a")]]))).rejects.toMatchObject({ status: 409 });
    more(slowCtl);
    expect((await first).files).toBe(1);
    // Once it is done, the next one goes through.
    expect((await receiveUpload(await request([["file", new File(["a"], "a")]]))).files).toBe(1);
  });
});

describe("unpack", () => {
  const archive = (name: string, make: (dir: string, out: string) => void) => {
    const src = tmp();
    fs.mkdirSync(join(src, "site"));
    fs.writeFileSync(join(src, "site", "index.html"), "hi");
    const out = join(tmp(), name);
    make(src, out);
    return out;
  };
  const tar = (src: string, out: string) => spawnSync("tar", ["-cf", out, "-C", src, "site"], { stdio: "ignore" });
  const run = (file: string, max?: number) => unpack(tmp(), [{ filename: file.split("/").pop()!, path: file }], [""], max);

  test("unpacks a tar into its top folder", () => {
    const up = run(archive("site.tar", tar));
    expect(up).toMatchObject({ files: 1 });
    expect(fs.readFileSync(join(up.path, "index.html"), "utf8")).toBe("hi");
  });

  test("falls back to tar for a .zip that unzip cannot read", () => {
    const up = run(archive("site.zip", tar));
    expect(fs.readFileSync(join(up.path, "index.html"), "utf8")).toBe("hi");
  });

  test("refuses archives with links", () => {
    const file = archive("links.tar", (src, out) => {
      fs.symlinkSync("/etc/passwd", join(src, "site", "passwd"));
      tar(src, out);
    });
    expect(() => run(file)).toThrow("contains symlinks or hard links");
  });

  test("refuses an archive that unpacks to more than the limit", () => {
    const big = () =>
      archive("big.tar", (src, out) => {
        fs.writeFileSync(join(src, "site", "zeros"), Buffer.alloc(4096));
        tar(src, out);
      });
    expect(() => run(big(), 1000)).toThrow("unpacks to more than 1000 B");
    expect(run(big(), 10_000).files).toBe(2);
  });
});
