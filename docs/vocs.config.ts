// The documentation site: `pnpm docs:dev` serves it, `pnpm docs:build` writes docs/dist.
// The pages are the Markdown files in docs/pages; they read the same on GitHub.
// Served from GitHub Pages at https://ph1p.github.io/landfall/ by .github/workflows/pages.yml.
import { defineConfig } from "vocs/config";
import { codeLangs, remarkYuhwa } from "yuhwa/vocs";
import { zoomScript } from "yuhwa/zoom";

type MdNode = { type: string; url?: string; children?: MdNode[] };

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

export default defineConfig({
  title: "landfall",
  description: "Set up Linux servers and deploy sites to them behind Traefik with automatic HTTPS, from one CLI.",
  basePath: "/landfall",
  baseUrl: "https://ph1p.github.io",
  srcDir: ".",
  outDir: "dist",
  renderStrategy: "full-static",
  codeHighlight: { langs: codeLangs({ pagesDir: `${import.meta.dirname}/pages` }) },
  // ```yuhwa blocks become light and dark SVG figures at build time; a broken diagram fails the build.
  // Diagrams pan and zoom in a small viewer (drag, Ctrl/⌘ + wheel); the script wires up the marked figures.
  head: { script: [{ innerHTML: zoomScript }] },
  markdown: { remarkPlugins: [remarkPageLinks, [remarkYuhwa, { darkTheme: "midnight", zoom: true }]] },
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
