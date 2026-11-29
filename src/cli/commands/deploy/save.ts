// deploy --save: the settings a deploy worked out, written to .landfall.json for the next one.
import { relative } from "node:path";
import { saveProject, type ProjectConfig } from "../../../core/lib/project";
import { detectStaticDir } from "../../../core/deploy/projects";
import { rememberProject, withRedirects } from "../../../core/deploy/remembered";
import { type planDeploy } from "./plan";

/** The keys of .landfall.json a deploy with --save works out and writes (saveDeploy); it keeps the others as they are. */
const DEPLOY_DECIDES = new Set<string>([
  "name",
  "server",
  "domains",
  "redirects",
  "image",
  "port",
  "sendImage",
  "dir",
  "compose",
  "start",
  "spa",
  "static",
  "volumes",
  "worker",
  "gitignore",
  "buildLocal",
  "build",
] satisfies (keyof ProjectConfig)[]);

type Plan = ReturnType<typeof planDeploy>;

type Deployed = Pick<Plan, "kind" | "image" | "compose" | "detected" | "app" | "dir" | "spa" | "forceStatic" | "volumes" | "buildCmd"> & {
  cwd: string;
  /** The folder deployed from: the working tree or a clean export. */
  src: string;
  project: Partial<ProjectConfig>;
  environment?: string;
  o: Record<string, any>;
  name: string;
  serverName: string;
  /** The group's servers (all of them, also with --partial), when it is one. */
  groupNames?: string[];
  domains: string[];
  redirects: string[];
  /** Every domain the site answers on, for the remembered projects. */
  all: string[];
  /** As deployed: the port and worker read from an image are not saved, a new tag may differ. */
  port?: number;
  worker?: boolean;
  fromImage: boolean;
  send: boolean;
  gitignore: boolean;
  buildLocal: boolean;
};

export function saveDeploy(d: Deployed) {
  const { kind, project, o, app } = d;
  // A group keeps its servers: the deploy went to one of them (-s).
  const where = d.groupNames ? { servers: d.groupNames } : !project.servers && { server: d.serverName };
  const saved = withRedirects({ name: d.name, ...where, domains: d.domains }, d.redirects);
  if (kind === "image") Object.assign(saved, { image: d.image, ...(!d.fromImage && { port: d.port }), ...(d.send && { sendImage: true }) });
  else {
    const rel = relative(d.src, d.dir) || ".";
    if (kind !== "static") {
      if (rel !== ".") saved.dir = rel;
      if (kind === "compose" && (o.file || project.compose)) saved.compose = d.compose;
    } else if (rel !== detectStaticDir(d.src, d.detected)) saved.dir = rel;
    if (kind === "dockerfile") saved.port = d.port;
    if (app && (o.start || project.start)) saved.start = app.start;
    if (d.spa) saved.spa = true;
    if (d.forceStatic && kind === "static") saved.static = true;
  }
  // Saved even when empty: --volume '' turns off the volumes an app would get by default.
  if (o.volume?.length || project.volumes) saved.volumes = d.volumes;
  if (d.worker && !d.fromImage) saved.worker = true;
  if (d.gitignore) saved.gitignore = true;
  if (d.buildLocal) saved.buildLocal = true;
  if (d.buildCmd !== undefined) saved.build = d.buildCmd;
  // Keys a deploy does not decide (exclude, include, hooks, …) were written by hand: kept as they are.
  const kept = Object.fromEntries(Object.entries(project).filter(([k]) => !DEPLOY_DECIDES.has(k)));
  saveProject(d.cwd, { ...kept, ...saved });
  rememberProject({ path: d.cwd, name: d.name, server: d.serverName, domains: d.all, kind, ...(d.environment ? { environment: d.environment } : {}) });
}
