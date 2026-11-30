// The documentation site: `pnpm docs:dev` serves it, `pnpm docs:build` writes docs/dist.
// The pages are the Markdown files in docs/pages; they read the same on GitHub.
// Served from GitHub Pages at https://ph1p.github.io/landfall/ by .github/workflows/pages.yml.
import { globSync, readFileSync } from "node:fs";
import { defineConfig } from "vocs/config";
import remarkYuhwa from "yuhwa/remark";
import { zoomScript } from "yuhwa/zoom";

type MdNode = {
  type: string;
  url?: string;
  lang?: string | null;
  meta?: string | null;
  position?: { start: { offset?: number } };
  children?: MdNode[];
};

// Pages link to each other as `servers.md#anchor` so the links work on GitHub.
// The site serves them without the extension: rewrite to `servers#anchor` (and `index.md` to `./`).
function remarkPageLinks() {
  const fix = (url: string) => {
    const m = /^([\w-]+)\.md(#.*)?$/.exec(url);
    if (!m) return url;
    return (m[1] === "index" ? "./" : m[1]) + (m[2] ?? "");
  };
  const walk = (node: MdNode) => {
    if ((node.type === "link" || node.type === "definition") && node.url) node.url = fix(node.url);
    node.children?.forEach(walk);
  };
  return (tree: MdNode) => walk(tree);
}

// Vocs renames a code block language it does not know to `plaintext` and keeps the name as the block's title,
// before user plugins run. It does that only for the HTML pages, not for llms.txt and search, which must stay
// Markdown. Mark those renamed ```yuhwa blocks, and let remarkYuhwa render only marked blocks into figures.
// The rename drops the rest of the fence line (`file="..."`, `zoom=480`): read it back from the source.
function remarkYuhwaLang() {
  return (tree: MdNode, file: { value?: unknown }) => {
    const src = String(file.value ?? "");
    const walk = (node: MdNode) => {
      if (node.type === "code" && node.lang === "plaintext" && node.meta && /^yuhwa(\s|$)/.test(node.meta)) {
        const start = node.position?.start.offset;
        const fence = start === undefined ? undefined : /^\s*(`{3,}|~{3,})\s*yuhwa\b(.*)$/m.exec(src.slice(start, src.indexOf("\n", start)));
        node.lang = "yuhwa-page";
        node.meta = (fence ? fence[2] : node.meta.slice("yuhwa".length)).trim() || null;
      }
      node.children?.forEach(walk);
    };
    walk(tree);
  };
}

// Vocs loads a Shiki grammar for every code block language it finds in the pages.
// ```yuhwa blocks become figures before Shiki sees them, and Shiki has no yuhwa grammar: leave it out.
// The first list is Vocs' own default set, which an explicit `langs` replaces.
function codeLangs() {
  const langs = new Set(["ansi", "bash", "html", "js", "json", "jsx", "markdown", "md", "mdx", "plaintext", "ts", "tsx", "zsh"]);
  for (const file of globSync("pages/**/*.md", { cwd: import.meta.dirname })) {
    for (const m of readFileSync(`${import.meta.dirname}/${file}`, "utf8").matchAll(/```(\w+)/g)) langs.add(m[1].toLowerCase());
  }
  langs.delete("yuhwa");
  return [...langs];
}

export default defineConfig({
  title: "landfall",
  description: "Set up Linux servers and deploy sites to them behind Traefik with automatic HTTPS, from one CLI.",
  basePath: "/landfall",
  baseUrl: "https://ph1p.github.io",
  srcDir: ".",
  outDir: "dist",
  renderStrategy: "full-static",
  codeHighlight: { langs: codeLangs() },
  // ```yuhwa blocks become light and dark SVG figures at build time; a broken diagram fails the build.
  // Diagrams pan and zoom in a small viewer (drag, Ctrl/⌘ + wheel); the script wires up the marked figures.
  head: { script: [{ innerHTML: zoomScript }] },
  markdown: { remarkPlugins: [remarkPageLinks, remarkYuhwaLang, [remarkYuhwa, { darkTheme: "midnight", languages: ["yuhwa-page"], zoom: true }]] },
  editLink: { link: "https://github.com/ph1p/landfall/edit/main/docs/pages/:path", text: "Edit this page" },
  socials: [{ icon: "github", link: "https://github.com/ph1p/landfall" }],
  topNav: [
    { text: "Guide", link: "/deploy" },
    { text: "Reference", link: "/reference" },
  ],
  sidebar: [
    { text: "Introduction", link: "/" },
    { text: "Try it locally", link: "/try-locally" },
    {
      text: "Sites",
      items: [
        { text: "Deploy a site", link: "/deploy" },
        { text: "Day-to-day", link: "/sites" },
        { text: "Compose sites", link: "/compose" },
        { text: "Scaling and load balancing", link: "/scaling" },
        { text: "Lifecycle hooks", link: "/hooks" },
        { text: "Volumes and backups", link: "/volumes" },
        { text: "Git deploys", link: "/git" },
      ],
    },
    {
      text: "Several servers",
      items: [
        { text: "Overview", link: "/multi-server" },
        { text: "Deploy to a group", link: "/group-deploy" },
        { text: "Sync and drift", link: "/group-sync" },
        { text: "An edge in front", link: "/edge" },
        { text: "A private network", link: "/private-network" },
        { text: "Groups in the web UI", link: "/group-ui" },
      ],
    },
    {
      text: "Servers",
      items: [
        { text: "Servers", link: "/servers" },
        { text: "Server administration", link: "/system" },
        { text: "Tenants", link: "/tenants" },
        { text: "Updates", link: "/updates" },
        { text: "Traefik", link: "/traefik" },
        { text: "Traffic, certificates and checks", link: "/monitoring" },
        { text: "Analytics", link: "/analytics" },
        { text: "History and undo", link: "/history" },
      ],
    },
    {
      text: "Tools",
      items: [
        { text: "Web UI", link: "/web-ui" },
        { text: "Plugins", link: "/plugins" },
        { text: "Scripts, CI and AI agents", link: "/automation" },
        { text: "Troubleshooting", link: "/troubleshooting" },
      ],
    },
    { text: "Reference", link: "/reference" },
  ],
});
