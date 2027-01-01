import fs from "node:fs";
import { basename, join, relative } from "node:path";
import { defineCommand, secretOpts, secretOrAsk, serverOpt } from "../../cmd";
import { deploySource, pickEnvironmentForRef, type Connect } from "../../../core/deploy/source";
import { checkInt, DEFAULT_KEEP, defaults, DOMAIN, expandDomain, loadConfig, resolveServer } from "../../../core/lib/config";
import {
  activeEnvironment,
  envAppName,
  loadProject,
  PROJECT_FILE,
  projectEdge,
  projectSources,
  registeredServer,
  soleServer,
  type ProjectConfig,
} from "../../../core/lib/project";
import { analyze, WEB_PORTS } from "../../../core/app/analyze";
import { builtImage, currentRelease, hasLogins, type Release, type AppMeta } from "../../../core/app/meta";
import { folderVolumes, GROUP_VOLUME_FIX, groupVolumes } from "../../../core/app/compose-config";
import { fixedDomains, subDomains, ownCert, routed, mainService, appDomains } from "../../../core/app/routing";
import { besideCompose, besideName, generatedCompose, nginxConf } from "../../../core/app/generate";
import { applyApp, readyRelease } from "../../../core/app/apply";
import { builtImages, discardRelease, prepareRelease, imagePorts } from "../../../core/app/releases";
import { lockApp, readApp, appDir, validName } from "../../../core/app/app";
import { dotenvLines, parseEnvPairs, readEnvFile } from "../../../core/app/dotenv";
import { buildLocally, buildTmp, localBuilds, localImage, localImages, relayImages, samePlatforms, sendImage } from "../../../core/deploy/buildlocal";
import { uploadList, uploadSize } from "../../../core/deploy/ignore";
import { isComposeFile, runtimeFiles } from "../../../core/deploy/runfiles";
import { journal, runScript, setUpState, shq } from "../../../core/ssh/ssh";
import { undoRun } from "../../../core/ssh/journal";
import { PRELUDE } from "../../../core/ssh/templates";
import { httpCert } from "../../../core/traefik/cert-mode";
import { edgeDrain } from "../../../core/traefik/edge";
import { groupTarget } from "../../target";
import { ask, c, confirm, confirmRisky, fail, info, interactive, ok, passwordOption, printJson, report, resultsOnly, step, warn } from "../../../core/lib/term";
import { bytes, plural } from "../../../core/lib/format";
import { slug } from "../../../core/lib/slug";
import { deployRedirects } from "../../../core/app/domain-plan";
import { claimDomains } from "../../../core/app/claim";
import { setupServer } from "../setup";
import { onStop } from "../../../core/lib/job";
import { VERSION } from "../../../core/lib/version";
import { offerSeed } from "../volume";
import { DEFAULT_USER, newLogin } from "../../../core/traefik/traefik";
import { configLogins, loginLines, withLogin } from "../../../core/deploy/config-logins";
import { enableLoginPage, newSessionKey } from "../../../core/traefik/login-plugin";
import {
  failedHook,
  hookLines,
  hookVars,
  type GroupHook,
  readHooks,
  refuseStaticServerHooks,
  releaseHooks,
  runLocalHook,
  serverCall,
  SKIP_OPTIONS,
  skipper,
} from "../../../core/app/hooks";
import { groupMeta, movedPins, partOfGroup, pinGroup, reachGroup } from "./group";
import { envAsker } from "./env";
import { pickDomains } from "./domains";
import { saveDeploy } from "./save";
import { KINDS, planDeploy } from "./plan";
import { checkLive, showRoutes, type DeployResult } from "./output";
import { nextReleaseId } from "./release";

/** Seconds between two lockApp clocks (YYYYMMDDhhmmss, UTC). */
function clockSkew(a: string, b: string) {
  const t = (x: string) => Date.parse(x.replace(/^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)$/, "$1-$2-$3T$4:$5:$6Z"));
  return Math.abs(t(b) - t(a)) / 1000 || 0;
}

/** The first upload of an app above this size asks first. */
const BIG_UPLOAD = 100 * 1024 * 1024;

/** One of this machine's Docker images, picked in a terminal. */
async function pickLocalImage(): Promise<string> {
  const list = localImages();
  if (!list.length) fail("this machine's Docker has no tagged image to send (docker build -t <name> . makes one)");
  if (!interactive()) fail("--send-image needs --image <name:tag> without a terminal (docker image ls lists them)");
  list.slice(0, 30).forEach((i, n) => process.stderr.write(`  ${c.dim(String(n + 1).padStart(2))} ${i.ref} ${c.dim(`${i.size}, ${i.created}`)}\n`));
  const answer = await ask("Image to send (number or name:tag):", "1");
  return list[+answer - 1]?.ref ?? answer;
}

export const deploy = defineCommand({
  name: "deploy",
  tenant: true,
  args: "[dir]",
  summary: `Deploy a Compose project, app, static folder, Dockerfile or image with HTTPS.

Kinds:
  compose     the folder has a compose.yaml: its services run on the server as one
              project; x-landfall: { port: 3000 } on a service routes it through Traefik
  dockerfile  the folder has a Dockerfile: uploaded and built on the server
  app         landfall writes the Dockerfile, built on the server, for
              Node.js or Bun: a server-rendering framework (Next.js, also standalone,
                Nuxt, TanStack Start, SvelteKit adapter-node/-bun, Astro Node,
                React Router, Remix, SolidStart, Analog, Qwik City, AdonisJS)
                or a server (Express, Fastify, NestJS, ws, Socket.IO, any start script)
              Python (Django, FastAPI, Flask, …), Go, Java/Kotlin (Maven, Gradle:
              Spring Boot, Quarkus, …), Ruby (Rails, Rack), PHP (Laravel, Symfony),
              Rust, .NET, Elixir (Phoenix), Deno (Fresh, Hono, Oak);
              --start overrides the command
              (a Procfile's web: process counts too)
              --volume keeps a folder across deploys, --worker runs it without a domain
  static      a folder of files (auto-detects dist/, build/, out/, public/ and the
              output of Vite, Astro, Next export, Nuxt generate, SvelteKit, VitePress,
              Docusaurus, Hugo, Zola, MkDocs, mdBook, Pelican, Jekyll, Lume, …)
  image       --image: run a prebuilt image (e.g. ghcr.io/me/app:1.2)

Every app is a Compose project on the server: \`cd -P /opt/landfall/apps/<name>/current\`,
then plain \`docker compose\` (ps, logs, run, up -d) works there without landfall. Settings are saved to
./.landfall.json, so later deploys are just \`lf deploy\`.

auth in .landfall.json sets the app's logins on each deploy; \${NAME} in a user or
password comes from the shell, else from the folder's .env.

-E staging deploys the project's staging environment as its own app (<name>-staging);
a compose.staging.yaml next to compose.yaml is merged in for it.

A server landfall has not set up yet is set up first (\`lf setup\`), asking
before and logging in with the password once: \`lf deploy -s vps --host 1.2.3.4\`.

package.json's landfall.hooks runs npm scripts along the way: prebuild, postbuild and
predeploy here, release (once, in a one-off container of the new release), verify and
postdeploy on the server; onfailure here when anything fails. --skip-hook <name> skips one.`,
  options: {
    server: serverOpt,
    name: { type: "string", short: "n", desc: "app name (default: folder name)" },
    domain: {
      type: "string",
      short: "d",
      multiple: true,
      desc: "domain to serve (`blog` = blog.<main domain>, `@` = the main domain); another app's moves here",
      no: "serve no domain: reach it with lf tunnel until lf domains --add gives it one",
    },
    redirect: {
      type: "string",
      multiple: true,
      desc: "redirect a host to the app's first domain (`www` = www.<first domain>); replaces the saved redirects",
      no: "drop the app's redirects",
    },
    file: { type: "string", short: "f", desc: "compose file to deploy (default: compose.yaml)" },
    spa: { type: "boolean", desc: "single-page app: unknown paths serve index.html" },
    image: { type: "string", desc: "deploy a docker image instead of files" },
    "send-image": {
      type: "boolean",
      desc: "--image: send it from this machine's Docker, no registry (saved; --no-send-image pulls it again). Alone: pick one of the local images",
    },
    port: { type: "string", desc: "container port (image/dockerfile; default: EXPOSE or 3000)" },
    static: { type: "boolean", desc: "force static even if a Dockerfile or compose file exists" },
    env: { type: "string", short: "e", multiple: true, desc: "set KEY=VALUE in the app's .env" },
    dotenv: { type: "string", desc: "merge a local .env file into the app's .env (- reads stdin)" },
    "fill-volumes": { type: "boolean", desc: "fill each empty volume from the project's folder named like it that the upload leaves out" },
    "local-env": { type: "boolean", desc: "what the project asks for and the app's .env lacks: take it from the project's local .env" },
    build: { type: "string", short: "b", desc: "build command: static sites run it locally first, apps in their image ('' for none)" },
    "build-local": {
      type: "boolean",
      desc: "build the images on this machine (with Docker) and send them, not on the server (saved; --no-build-local builds there again)",
    },
    start: { type: "string", desc: "run as an app with this start command (e.g. 'node server.js'); landfall writes its Dockerfile" },
    volume: {
      type: "string",
      multiple: true,
      desc: "app/dockerfile/image: a folder in the container that outlives deploys, e.g. /app/data (a named volume; '' for none)",
    },
    worker: { type: "boolean", desc: "app/dockerfile/image: run without a port or a domain (a bot, a queue consumer; --no-worker serves one again)" },
    gitignore: {
      type: "boolean",
      desc: "also leave out what .gitignore ignores (saved; --no-gitignore uploads it again). exclude and include in .landfall.json always apply",
    },
    keep: { type: "string", desc: `releases to keep for rollback (default: ${DEFAULT_KEEP}, lf config --keep)` },
    save: { type: "boolean", desc: "write .landfall.json (--no-save to skip)", default: true },
    host: { type: "string", desc: "IP or hostname of a new server: set it up as --server first" },
    user: { type: "string", short: "u", desc: "with --host: initial login user (default: root)" },
    "ssh-port": { type: "string", desc: "with --host: ssh port" },
    "password-stdin": { type: "boolean", desc: "setting up first: read the login password from stdin (also: $LANDFALL_PASSWORD)" },
    "auth-user": { type: "string", desc: "protect the app with this login (HTTP basic auth, as lf auth; default with --auth-password: admin)" },
    ...secretOpts("auth-password", "the login's password", "asked when only --auth-user is given"),
    "auth-form": {
      type: "boolean",
      desc: "ask for the login on a page, as lf auth --form; the first one on a server restarts Traefik (--no-auth-form: the browser's prompt)",
    },
    ref: { type: "string", desc: "deploy a branch, tag or commit: a clean export of it, without uncommitted or ignored files" },
    tag: { type: "string", desc: "deploy a tag; latest = the newest one the environment's git rule allows" },
    git: { type: "string", desc: "deploy <url>[#ref]: the server fetches the repository (lf git key gives it a deploy key)" },
    "for-ref": { type: "string", desc: "CI: deploy this ref (refs/heads/main, refs/tags/v1.2.0) to the environment whose git rule matches it" },
    force: { type: "boolean", desc: "deploy what the environment's git rule (lf git track) does not allow" },
    partial: {
      type: "boolean",
      desc: "an app on several servers: deploy to the servers that answer when one does not, or to the one -s names (the group drifts)",
    },
    ...SKIP_OPTIONS,
    json: { type: "boolean", desc: "print the result as JSON on stdout (app, release, url, …); progress and build output go to stderr" },
  },
  async run([dirArg], o) {
    // Before anything writes: builds, uploads and hooks print to stderr, so stdout holds the JSON alone.
    if (o.json) resultsOnly();
    const cwd = process.cwd();
    // Read before any ssh: one with the inherited stdin would swallow `--dotenv -`.
    const dotenv = o.dotenv ? await readEnvFile(o.dotenv) : undefined;
    const authPassword = await passwordOption(o, "auth-password");
    if (o["for-ref"]) pickEnvironmentForRef(cwd, o["for-ref"]);
    let project: Partial<ProjectConfig> = loadProject(cwd) ?? {};
    const environment = activeEnvironment();
    // A typo in package.json's hooks or --skip-hook fails before anything runs.
    const skip = skipper(o);
    // The server, connected (and set up) once: --git fetches there before anything is planned.
    let conn: Awaited<ReturnType<Connect>> | undefined;
    // A group (servers in .landfall.json, or -s a,b): the same release goes to each server, the first one is the primary.
    let group = groupTarget(o.server);
    // What .landfall.json keeps: every server of the group, also when --partial leaves one out.
    const groupNames = group?.map((t) => t.name);
    if (group && o.git) fail("--git deploys to one server: pick it with -s <server>");
    if (group && o.host) fail("--host sets up one server: lf setup each server of the group first");
    partOfGroup(project, o.server, !!o.partial);
    const connect: Connect = async () => {
      if (conn) return conn;
      if (group) {
        group = await reachGroup(group, !!o.partial);
        return (conn = { server: group[0].server, serverName: group[0].name });
      }
      // A cloned repo's .landfall.json could name any host: never send it the source unasked. -s or --host names it.
      // -s names one server, also one of a group (--partial): the project's server is read only without it.
      const named = o.server ? undefined : soleServer(project, "lf deploy");
      let { name: serverName, server } = resolveServer(o.server ?? (o.host ? named : registeredServer(named)));
      if (o.host && !o.server && !project.server && !loadConfig().default) fail("--host needs --server <name> for the new server");
      const state = o.host ? "bare" : await setUpState(server);
      if (state !== "ready") {
        const why = state === "bare" ? "is not set up by landfall yet" : "does not let landfall log in with a key";
        if (!o.host && !(interactive() && (await confirm(`${serverName} ${why}. Set it up now (lf setup)?`))))
          fail(`${serverName} ${why}: run \`lf setup ${serverName}\`${state === "no-login" ? " (--host <ip> for a new server)" : ""}, or deploy with --host`);
        await setupServer(serverName, { host: o.host, user: o.user, port: o["ssh-port"], "password-stdin": o["password-stdin"] });
        ({ server } = resolveServer(serverName));
        if ((await setUpState(server)) !== "ready") fail(`${serverName} is still not set up`);
      }
      return (conn = { server, serverName });
    };
    // The working tree, a clean export of a commit (--ref, --tag, --for-ref), or a commit the server fetches (--git).
    const source = await deploySource(cwd, project, environment, o, connect);
    // --git with no .landfall.json here: the commit's settings.
    if (source.project) project = source.project;
    const src = source.dir;
    const hooks = readHooks(src, project, dirArg ?? project.dir);
    if (hooks && (["prebuild", "postbuild", "predeploy"] as const).some((h) => hooks.run[h])) source.prepare();
    if (project.name && !source.project) info(c.dim(`using ${projectSources(cwd).join(" and ")}${environment ? `, environment ${environment}` : ""}`));

    const { server, serverName } = await connect();
    const targets = group ?? [{ name: serverName, server }];
    const names = targets.map((t) => t.name);
    const name = validName(o.name ?? project.name ?? envAppName(slug(source.name ?? basename(cwd))));
    const keep = checkInt(o.keep ?? defaults().keep ?? DEFAULT_KEEP, "--keep", 1);
    const domainArgs: string[] | undefined = o.domain;
    const redirectArgs: string[] | undefined = o.redirect;
    const noDomain = !!o["no-domain"];
    const noRedirect = !!o["no-redirect"];
    // Domains given up front fail on a typo before the build and the upload.
    const typos = (domainArgs?.length ? domainArgs : (project.domains ?? [])).map((d) => expandDomain(d, server)).filter((d) => !DOMAIN.test(d));
    if (typos.length) fail(`not a domain: ${typos.join(", ")}`);
    const authUser = o["auth-user"] ?? (authPassword ? DEFAULT_USER : undefined);
    const login = authUser ? await newLogin(authUser, await secretOrAsk(authPassword, "auth-password", `Password for ${authUser}:`), "--auth-user") : undefined;
    // .landfall.json's logins: a flag wins over the same user there. A bad one fails before the build.
    const configured = configLogins(project.auth, cwd, authUser);
    const plain = configured.filter((l) => l.plain).map((l) => l.user);
    if (plain.length) warn(`the password of ${plain.join(", ")} stands in the project file: put it in a variable, "password": "\${NAME}"`);
    const wantForm: boolean | undefined = o["auth-form"] ?? project.auth?.form;

    const git = source.git;
    // The app's version is its commit, as on the server; its tag is LANDFALL_TAG (landfall's own version is Release.landfall).
    const vars = {
      ...hookVars(name),
      LANDFALL_SERVER: serverName,
      LANDFALL_SERVERS: group ? names.join(",") : undefined,
      LANDFALL_VERSION: git?.commit,
      LANDFALL_TAG: git?.tag,
    };
    // Where it got to: what onfailure is told failed, unless a hook did; in a group, on which server.
    let stage = "prebuild";
    let failedServer: string | undefined;
    // What --json prints once the deploy is done.
    let result: DeployResult | undefined;
    try {
      runLocalHook(hooks, "prebuild", vars, skip);
      stage = "build";

      // --send-image without an image: pick one of this machine's.
      if (o["send-image"] && !o.image && !project.image) o.image = await pickLocalImage();
      let { buildCmd, forceStatic, image, compose, beside, layered, app, detected, dir, kind, worker, volumes, port, appBuild, spa, root } = planDeploy(
        src,
        dirArg,
        o,
        project,
        environment,
        source.prepare,
      );
      // A static site runs in nginx, without package.json: its server hooks are refused before anything is sent.
      refuseStaticServerHooks(hooks, kind);
      stage = "postbuild";
      runLocalHook(hooks, "postbuild", vars, skip);
      stage = "predeploy";
      runLocalHook(hooks, "predeploy", vars, skip);
      stage = "deploy";

      // An image only this machine's Docker has (built here, never pushed) is sent, not pulled.
      const here = kind === "image" ? localImage(image!) : undefined;
      const send = kind === "image" && !!(o["send-image"] ?? project.sendImage ?? (here && !here.pushed));
      if (send && !here) fail(`${image} is not in this machine's Docker (docker image ls lists what is; --no-send-image pulls it on the server)`);
      if (send && o["send-image"] === undefined && project.sendImage === undefined)
        info(c.dim(`${image} is only in this machine's Docker: sending it to ${names.join(", ")} (--no-send-image pulls it there instead)`));
      // Read from the image on every deploy, never saved: a new tag may expose another port.
      const fromImage = kind === "image" && port === undefined && !worker;
      if (fromImage) {
        step(`reading the ports ${image} exposes`);
        const exposed = send ? here!.ports : await imagePorts(server, image!);
        port = exposed.find((p) => WEB_PORTS.has(p)) ?? exposed[0];
        if (port === undefined) {
          worker = true;
          warn(`${image} exposes no port: it runs as a worker, without a domain (--port <port> routes it)`);
        } else info(c.dim(`routing to port ${port}${exposed.length > 1 ? ` of ${exposed.join(", ")}` : ""} (EXPOSE in the image; --port picks another)`));
      }
      step(`deploying ${c.bold(name)} (${app ? app.name : kind}) to ${group ? `${c.bold(names.join(", "))} (primary ${serverName})` : c.bold(serverName)}`);
      // One deploy of an app at a time, on every server of a group; its release id from the servers' clocks.
      const locks: Awaited<ReturnType<typeof lockApp>>[] = [];
      try {
        for (const t of targets) locks.push(await lockApp(t.server, name));
        const apps = await Promise.all(targets.map((t) => readApp(t.server, name)));
        const first = apps[0];
        const { meta: prev } = first;
        for (const [i, x] of apps.entries())
          if (x.meta?.adopted)
            fail(`${name} is adopted${group ? ` on ${names[i]}` : ""} (${x.meta.adopted}): deploy it there with docker compose, or pick another --name`);
        const was = prev?.group?.servers ?? [];
        if (!group && !o.partial && was.length > 1)
          warn(
            `${name} runs on ${was.join(", ")}: this deploys to ${serverName} only and takes it out of the group. -s ${was.join(",")} deploys to all, --partial keeps it in.`,
          );
        if (prev && prev.kind !== kind) info(c.dim(`app was ${prev.kind}, now ${kind}`));
        const nows = locks.map((l) => l.now).sort();
        if (group && clockSkew(nows[0], nows[nows.length - 1]) > 60)
          warn(`the clocks of ${names.join(", ")} differ by more than a minute: release ids follow the latest one`);

        // A group shares the key, so a login on one server counts on the others. Asked and loaded before anything is uploaded.
        const { lines, kept } = await loginLines(
          configured,
          apps.map((x, i) => ({ server: names[i], auth: x.meta?.auth })),
        );
        for (const l of kept) info(c.dim(`${l.missing.join(", ")} not set here: ${l.user} keeps the login ${name} has`));
        if (login) lines.push(login);
        const form = wantForm ? { key: apps.find((x) => x.meta?.form)?.meta?.form?.key || newSessionKey() } : undefined;
        if (form) {
          for (const [i, x] of apps.entries())
            if (!lines.length && !(x.meta && hasLogins(x.meta)))
              fail(`${name} has no login to ask for${group ? ` on ${names[i]}` : ""}: add --auth-user <user>, or auth.users in ${PROJECT_FILE}`);
          // The flag also brings a newer page; the setting only loads a missing one, so no later deploy restarts Traefik.
          for (const [i, t] of targets.entries()) if (o["auth-form"] || !apps[i].meta?.form) await enableLoginPage(t.name, t.server);
        }

        // Each server's .env: what the deploy sets goes into each; what is asked for is asked once.
        const envFor = envAsker({
          name,
          kind,
          root,
          files: [compose, beside?.file, layered].filter((f): f is string => !!f),
          app: !!beside,
          group: !!group,
          env: o.env,
          dotenv,
          localEnv: !!o["local-env"],
        });
        const envs: (string | undefined)[] = [];
        for (const [i, x] of apps.entries()) envs.push(await envFor(x.env, x.exists, names[i], i === 0));
        const env = envs[0];
        const prevEnv = first.env;
        // What the app needs from its .env: said until the .env has it (or, without a variable, on the first deploy).
        if (app?.note && (app.secret ? !parseEnvPairs(dotenvLines(env ?? prevEnv ?? ""))[app.secret] : !prev)) warn(app.note);

        const id = nextReleaseId(
          apps.flatMap((x) => (x.meta?.releases ?? []).map((r) => r.id)),
          nows[nows.length - 1],
        );
        const releaseDir = `${appDir(name)}/releases/${id}`;
        // A sent image runs under a tag of this release: a redeploy of the same local tag replaces it, old releases' go with them.
        const appService = beside ? besideName(beside.services) : "app";
        const sentImage = builtImage(name, appService, id);
        const withBeside = (text: string) => (beside ? besideCompose(fs.readFileSync(join(root, beside.file), "utf8"), beside.file, text) : text);
        const generated: Record<string, string> =
          kind === "compose"
            ? {}
            : {
                "compose.yaml": withBeside(
                  generatedCompose(kind, {
                    port: worker ? undefined : port,
                    image: send ? sentImage : image,
                    sent: send,
                    app: app?.name,
                    volumes,
                    local: project.localVolumes,
                  }),
                ),
                ...(kind === "static" && { "nginx.conf": nginxConf(spa) }),
              };
        if (app) {
          generated.Dockerfile = app.dockerfile({ build: appBuild, start: app.start, port: port! });
          if (!fs.existsSync(join(root, ".dockerignore"))) generated[".dockerignore"] = app.ignore.join("\n") + "\n";
        }

        const files = KINDS[kind].files;
        const gitignore = !!(o.gitignore ?? project.gitignore);
        const buildLocal = !!(o["build-local"] ?? project.buildLocal);
        const folder = files === undefined ? [] : await uploadList(dir, { exclude: app?.ignore, project: src, gitignore, rules: project });
        let list = folder;
        // Built here: the server runs the images, so it gets the compose files and what they read, not the sources.
        if (buildLocal && files === "") {
          const own = [compose, layered, beside?.file].filter((f): f is string => !!f);
          const texts = list
            .filter((e) => !e.dir && (isComposeFile(e.path) || own.includes(e.path)))
            .map((e) => fs.readFileSync(join(dir, e.path), "utf8"))
            .concat(generated["compose.yaml"] ?? []);
          const run = runtimeFiles(list, texts, own);
          if ("variable" in run)
            info(c.dim(`--build-local: uploading every file, since ${run.variable} in a compose file names a path only the server's .env knows`));
          else if (run.list.length < list.length) {
            info(
              c.dim(
                `--build-local: uploading only the compose files${run.refs.length ? ` and what they read (${run.refs.join(", ")})` : ""}; the build reads the rest here`,
              ),
            );
            list = run.list;
          }
        }
        // The first upload of an app says what it sends: a folder of data or a build cache is easy to miss.
        if (files !== undefined && !prev) {
          const { total, files: n, largest } = uploadSize(list);
          info(c.dim(`upload: ${n} files, ${bytes(total)}${largest.length ? ` (largest: ${largest.map(([p, b]) => `${p} ${bytes(b)}`).join(", ")})` : ""}`));
          const hint = `exclude in .landfall.json leaves files out${gitignore ? "" : ", --gitignore what .gitignore ignores"}`;
          if (total > BIG_UPLOAD && !(await confirm(`That is a big upload: ${hint}. Upload it?`, false))) fail("not deployed");
        }

        // Anything that fails from the upload until the app switches takes the half-made release away again.
        let release: Release,
          domains: string[],
          redirects: string[] = [];
        // Where pinned services run: the group's primary (with --partial, the one app.json names), and its private address.
        const primary = groupNames?.[0] ?? (o.partial ? prev?.group?.servers[0] : undefined) ?? serverName;
        let pinIp: string | undefined;
        // Each server's part: its app as read, its .env, its volumes, and the domains it takes from other apps.
        const per = targets.map((t, i) => ({ ...t, app: apps[i], env: envs[i], vols: [] as string[], move: async () => {} }));
        // Images built here and (maybe partly) sent: a failed deploy takes them off the servers again.
        let sent: string[] = [];
        const discardAll = (images: string[]) =>
          Promise.all(
            per.map((t) =>
              discardRelease(t.server, name, id, images).catch((e) =>
                warn(`could not remove the failed release ${id} of ${name}${group ? ` on ${t.name}` : ""}: ${e?.message ?? e}`),
              ),
            ),
          );
        // Stopped midway: the half-made release goes like a failed one.
        const offDiscard = onStop(() => discardAll([...sent, ...(release ? builtImages(name, release) : [])]).then(() => {}));
        try {
          const size = uploadSize(list);
          const what = `${relative(src, dir) || "."} (${plural(size.files, "file")}, ${bytes(size.total)})`;
          // Sends the release to one server and writes its compose project there.
          const prepare = async (t: (typeof per)[number]) => {
            const to = group ? ` to ${t.name}` : "";
            if (files !== undefined) {
              step(source.fromServer() ? `unpacking ${what} from ${t.name}'s copy of ${git!.commit}` : `uploading ${what}${to}`);
              // A redeploy starts from the live release's files and sends only what changed.
              const seedRelease = t.app.meta?.kind === kind ? t.app.meta.current : undefined;
              const uploaded = await source.send(t.server, dir, releaseDir + files, list, seedRelease && `${appDir(name)}/current${files}`);
              if (uploaded === "rsync") info(c.dim(`uploaded only what changed since release ${seedRelease}`));
              else if (uploaded === "tar:no-local-rsync") info(c.dim("uploaded every file: install rsync on this machine to send only what changed"));
              else if (uploaded === "tar:no-server-rsync")
                info(c.dim(`uploaded every file: ${t.name} has no rsync, \`lf setup ${t.name}\` installs it to send only what changed`));
            }
            const p = await prepareRelease(t.server, name, id, { file: compose, generated, env: t.env, layer: layered });
            t.vols = folderVolumes(p.config, t.app.meta?.volumes);
            return p;
          };
          // The primary first: the other servers get the release only once it passes every check.
          const prepared = await prepare(per[0]);
          const a = analyze(prepared.config, prepared.dir, (d) => expandDomain(d, server), { auto: kind === "compose", tenant: !!server.tenant });
          for (const w of a.warnings) warn(w);
          const lb = a.services.filter((s) => s.tls === "lb").map((s) => s.name);
          for (const t of per)
            if (lb.length && !t.server.behind)
              warn(
                `${lb.join(", ")} ${lb.length > 1 ? "have" : "has"} tls: lb, but traefik on ${t.name} trusts no load balancer: \`lf traefik behind <address> -s ${t.name}\` first, or visitors get redirected to HTTPS`,
              );
          if (a.auto && a.services.some(routed))
            info(c.dim(`no x-landfall in ${compose ?? "compose.yaml"}: routing the HTTP ports it publishes or exposes (\`lf init\` writes them down)`));
          for (const n of a.notes) info(c.dim(n));
          if (a.errors.length) fail(`${compose ?? "compose.yaml"} cannot be deployed:\n${a.errors.map((e) => `  - ${e}`).join("\n")}`);
          // A pinned service runs on the group's primary only (it switches first); the others reach it at its private address.
          const pinned = a.services.filter((s) => s.pin);
          for (const s of pinned) {
            if (s.pin!.server !== "primary" && s.pin!.server !== primary)
              fail(`${s.name} is pinned to ${s.pin!.server}, but ${primary} is the primary: pin it to primary, or put ${s.pin!.server} first in servers`);
            s.pin!.server = primary;
          }
          // Their volumes stay where they ran: on a new primary they start without them.
          const moved = movedPins(
            pinned,
            apps.map((x) => x.meta),
            primary,
          );
          if (moved.length) {
            const what = moved.map((m) => `${m.name} ran on ${m.was}`).join(", ");
            const [its, it] = moved.length > 1 ? ["their", "they start"] : ["its", "it starts"];
            if (!(await confirmRisky(`${what}, and ${its} volumes stay there: on ${primary} ${it} without them. Go ahead?`)))
              fail(`${what}: put that server first in servers, or answer yes in a terminal to start on ${primary} without ${its} data`);
          }
          const spread = pinned.length > 0 && (!!group || primary !== serverName);
          pinIp = spread ? resolveServer(primary).server.privateIp : undefined;
          if (spread && !pinIp)
            fail(
              `${pinned.map((s) => s.name).join(", ")} ${pinned.length > 1 ? "are" : "is"} pinned to ${primary}, and the other servers reach it at its private address: lf server config ${primary} --private-ip <ip>`,
            );
          // Each server of a group would keep its own copy of the data: refused unless the compose file says that is fine.
          const kept = group
            ? groupVolumes(
                prepared.config,
                appDir(name),
                pinned.map((s) => s.name),
              )
            : [];
          if (kept.length)
            fail(
              `${name} keeps data on the server, and each server of the group would get its own copy:\n${kept.map((k) => `  - ${k}`).join("\n")}\n${GROUP_VOLUME_FIX}`,
            );
          const rh = releaseHooks(hooks, a.services, kind);
          release = {
            id,
            at: new Date().toISOString(),
            services: a.services,
            ...(git && { git }),
            by: journal.actor,
            landfall: VERSION,
            ...(rh && { hooks: rh }),
            ...(group && { run: journal.run }),
          };
          const fixed = fixedDomains(a.services);

          let fromFile: boolean;
          ({ domains, fromFile } = await pickDomains({
            name,
            release,
            args: domainArgs,
            none: noDomain,
            saved: project.domains,
            prev,
            server,
            serverName,
            routed: first.routed,
            mine: first.mine,
            fixed,
          }));

          redirects = deployRedirects({
            none: noRedirect,
            args: redirectArgs,
            saved: project.redirects,
            prev: prev?.redirects,
            domains: mainService(release) ? domains : [],
            name,
          });
          if (redirects.length && domains.length) info(c.dim(`redirects to ${domains[0]}: ${redirects.join(", ")}`));
          // With the HTTP challenge only the server DNS points at gets a certificate: the others would serve none.
          const http = per.filter((t) => httpCert(t.server)).map((t) => t.name);
          if (group && http.length && (domains.length || fixed.length) && a.services.some(ownCert))
            fail(
              [
                `${http.join(", ")} ${http.length > 1 ? "get" : "gets"} certificates by HTTP challenge, and only the server DNS points at would get one. Either:`,
                `put an edge in front: lf edge add <server>`,
                `mark the routed services x-landfall.tls: lb${kind === "compose" ? "" : " in a compose.yaml"}, behind your own load balancer: lf traefik behind <address> -s <server>`,
                `get certificates by DNS on each server: lf traefik dns <provider> -s <server>`,
              ].join("\n  - "),
            );
          for (const t of per.slice(1)) await prepare(t);
          showRoutes(a.services, domains, prev && currentRelease(prev));
          for (const t of per)
            t.move = await claimDomains(
              t.server,
              t.name,
              { app: name },
              [...domains, ...fixed, ...subDomains(a.services, domains), ...redirects.filter((d) => !t.app.meta?.redirects?.includes(d))],
              t.app.proxy,
              { refuse: fromFile ? `${PROJECT_FILE} lists it; deploy with -d to move it` : undefined },
            );
          if (buildLocal) {
            const tmp = buildTmp();
            const offTmp = onStop(async () => fs.rmSync(tmp, { recursive: true, force: true }));
            try {
              const builds = localBuilds(prepared.config, { app: name, id, serverDir: prepared.dir + files, localDir: dir, generated, tmp });
              sent = builds.map((b) => b.tag);
              await buildLocally(
                per.map((t) => t.server),
                builds,
              );
            } finally {
              offTmp();
              fs.rmSync(tmp, { recursive: true, force: true });
            }
          }
          if (send) {
            // Counted as built here: the release's images, and with them this tag, go when the release does.
            for (const s of release.services) if (s.name === appService) s.build = true;
            sent = [sentImage];
            for (const t of per) {
              if (group) info(c.dim(`to ${t.name}`));
              await sendImage(t.server, image!, here!, sentImage);
            }
          }
        } catch (e) {
          await discardAll(sent);
          throw e;
        }

        const now = new Date().toISOString();
        // What lf auth, lf secret and the rest set on the app stays; the release decides the rest. Per server in a group.
        const metaOf = (t: (typeof per)[number]): AppMeta => ({
          ...t.app.meta,
          name,
          kind,
          domains,
          redirects: redirects.length ? redirects : undefined,
          auth: lines.reduce<string[] | undefined>(withLogin, t.app.meta?.auth),
          form: wantForm === undefined ? t.app.meta?.form : form,
          volumes: t.vols.length ? t.vols : undefined,
          group: pinGroup(groupMeta(t.app.meta?.group, groupNames, !!o.partial), t.name, pinIp ? { [primary]: pinIp } : undefined),
          current: id,
          releases: [...(t.app.meta?.releases ?? []), release],
          createdAt: t.app.meta?.createdAt ?? now,
          updatedAt: now,
        });
        const meta = metaOf(per[0]);
        // In a group, server hooks also get the group and the server they run on.
        const call = (h: "release" | "verify" | "postdeploy", t: (typeof per)[number], before?: AppMeta) =>
          serverCall(release.hooks, h, skip, {
            ...hookVars(name, { release, prev: before && currentRelease(before) }),
            ...(group && { LANDFALL_SERVER: t.name, LANDFALL_SERVERS: names.join(",") }),
          });
        const onAll = (h: GroupHook) => !!hooks?.onAll?.includes(h);
        // Built on the server: in a group the primary builds, the others get its images (one platform for all).
        const serverBuild = !buildLocal && !send;
        const relay = group && serverBuild ? builtImages(name, release) : [];
        let switched = 0;
        // An edge in front of the group (edge in .landfall.json): each server leaves it while it switches.
        const edgeName = group && project.name === name ? projectEdge(project) : undefined;
        const edgeServer = edgeName ? resolveServer(edgeName).server : undefined;
        const edge = edgeServer && (await edgeDrain(edgeServer, name).catch((e: Error) => e));
        if (edge instanceof Error || (edgeServer && !edge))
          warn(
            `${edge instanceof Error ? `could not read the edge ${edgeName}: ${edge.message}` : `${edgeName} has no edge for ${name}`}: every server switches while it gets requests`,
          );
        const drain = edge instanceof Error ? undefined : edge;
        let edgeChanged = false;
        // Each server's phase, for the web UI's job panel: report() merges shallowly, so the whole map goes each time.
        const phases: Record<string, "waiting" | "switching" | "done" | "failed" | "back"> = Object.fromEntries(names.map((n) => [n, "waiting"]));
        const phase = (n: string, p: (typeof phases)[string]) => {
          phases[n] = p;
          if (group) report({ servers: phases });
        };
        try {
          // The primary builds and pulls, the others load its images and pull the same digests, before any server
          // switches: a failed build, pull or copy leaves the whole group on the release it runs.
          if (group) {
            if (relay.length) await samePlatforms(per.map((t) => t.server));
            step(`${relay.length ? "building and pulling" : "pulling"} on ${per[0].name} (primary)`);
            const digests = await readyRelease(per[0].server, meta, per[0].app.proxy, per[0].env, { build: serverBuild });
            // Every server's release (and app.json) names them: a rollback or lf sync runs the same images.
            if (Object.keys(digests).length) release.digests = digests;
            const rest = per.slice(1);
            step(`pulling on ${rest.map((t) => t.name).join(", ")}${release.digests ? " by digest" : ""}`);
            await Promise.all([
              relayImages(
                per[0].server,
                rest.map((t) => t.server),
                relay,
              ),
              ...rest.map((t) => readyRelease(t.server, metaOf(t), t.app.proxy, t.env, {})),
            ]);
          }
          for (const [i, t] of per.entries()) {
            if (group) step(`switching ${t.name}${i ? "" : " (primary)"}`);
            phase(t.name, "switching");
            const before = t.app.meta;
            if (drain) {
              edgeChanged = true;
              await drain.out(t.name, metaOf(t));
            }
            await applyApp(t.server, metaOf(t), t.app.proxy, {
              env: t.env,
              // Not when built here (the server runs the images it was sent), nor in a group (readied above).
              build: serverBuild && !group,
              pull: !group,
              prune: true,
              keep,
              prev: before,
              existed: !before && t.app.exists,
              // The release hook runs once, on the primary, unless it says "on": "all"; postdeploy waits for every server.
              hooks: {
                release: i && !onAll("release") ? undefined : call("release", t, before),
                verify: call("verify", t, before),
                post: group ? undefined : call("postdeploy", t, before),
              },
              what: `deploy ${name} release ${id}${before ? "" : ` (new app, ${appDomains(meta).join(", ")})`}${group ? ` (group ${names.join(",")})` : ""}${skip.note()}`,
            });
            switched = i + 1;
            phase(t.name, "done");
            await drain?.back(t.name, metaOf(t));
          }
          offDiscard();
        } catch (e) {
          if (group) failedServer = names[switched];
          if (failedServer) phase(failedServer, "failed");
          // A failed build or pull, or a start that went back to the previous release: its folder and images go,
          // on that server and those after it.
          await Promise.all(
            per
              .slice(switched)
              .map((t) =>
                discardRelease(t.server, name, id, builtImages(name, release)).catch((e) =>
                  warn(`could not remove the failed release ${id} of ${name}${group ? ` on ${t.name}` : ""}: ${e?.message ?? e}`),
                ),
              ),
          );
          // The servers that switched already go back, as lf undo would: a group never stays half deployed.
          for (const t of per.slice(0, switched).reverse()) {
            step(`putting ${t.name} back to the release it ran`);
            await undoRun(t.server, journal.run).then(
              () => phase(t.name, "back"),
              (e) => warn(`could not put ${t.name} back: ${e?.message ?? e}; run \`lf rollback ${name} -s ${t.name}\``),
            );
          }
          // The edge last: its servers run what they ran, so each goes back in.
          if (edgeChanged && edgeServer)
            await undoRun(edgeServer, journal.run).catch((e) =>
              warn(`could not put the edge ${edgeName} back: ${e?.message ?? e}; run \`lf undo ${journal.run} -s ${edgeName}\``),
            );
          offDiscard();
          throw e;
        }
        // In a group, postdeploy runs once every server runs the release: on the primary, or on each with "on": "all".
        if (group)
          for (const t of onAll("postdeploy") ? per : per.slice(0, 1)) {
            const post = call("postdeploy", t, t.app.meta);
            if (post)
              await runScript(t.server, [PRELUDE, `cd ${shq(appDir(name))}`, ...hookLines(post, "exec", "current")].join("\n")).catch((e) =>
                warn(`postdeploy on ${t.name}: ${e?.message ?? e}`),
              );
          }
        // Domains leave their old app only once this one runs: a failed deploy takes nobody's away.
        for (const t of per)
          await t.move().catch((e) => warn(`${name} is live${group ? ` on ${t.name}` : ""}, but moving its domains failed: ${e?.message ?? e}`));

        const all = appDomains(meta);
        // --git: the settings belong in the repository, not in the folder it was deployed from.
        if (o.save && o.git) info(c.dim(`not saved to ${PROJECT_FILE}: a --git deploy takes its settings from the commit`));
        else if (o.save) {
          saveDeploy({
            cwd,
            src,
            project,
            environment,
            o,
            name,
            serverName,
            groupNames,
            domains,
            redirects,
            all,
            kind,
            image,
            compose,
            detected,
            app,
            dir,
            spa,
            forceStatic,
            volumes,
            buildCmd,
            port,
            worker,
            fromImage,
            send,
            gitignore,
            buildLocal,
          });
        }

        if (group) for (const n of names) info(`${n}: release ${id} live`);
        ok(`release ${c.bold(id)} live${group ? ` on ${plural(names.length, "server")} · run ${journal.run} (lf undo ${journal.run})` : ""}`);
        for (const d of all) console.log(`  ${c.cyan(`https://${d}`)}`);
        if (all[0]) report({ url: `https://${all[0]}` });
        const responded = all[0] ? await checkLive(all[0]) : undefined;
        result = {
          app: name,
          server: serverName,
          ...(group && { servers: names }),
          environment: environment || null,
          release: id,
          run: journal.run,
          url: all[0] ? `https://${all[0]}` : null,
          urls: all.map((d) => `https://${d}`),
          responded: responded ?? null,
          git: release.git ?? null,
        };
        if (files !== undefined && !group)
          await offerSeed(server, name, dir, folder, !!o["fill-volumes"]).catch((e) => warn(`volumes of ${name}: ${e?.message ?? e}`));
      } finally {
        for (const [i, l] of [...locks.entries()].reverse())
          await l.unlock().catch((e) => warn(`could not unlock ${name}${group ? ` on ${names[i]}` : ""}: ${e?.message ?? e}`));
      }
    } catch (e: any) {
      // Report only, here: the server may be what failed. A failing onfailure only warns, and never runs itself again.
      const hook = failedHook(String(e?.message ?? e));
      runLocalHook(
        hooks,
        "onfailure",
        {
          ...vars,
          LANDFALL_FAILED_STEP: hook ?? stage,
          LANDFALL_FAILED_HOOK: hook,
          LANDFALL_FAILED_SERVER: failedServer,
          LANDFALL_ERROR: String(e?.message ?? e),
        },
        skip,
      );
      throw e;
    }
    if (o.json && result) printJson(result);
  },
});

export { planDeploy } from "./plan";
export { nextReleaseId, releaseId } from "./release";
