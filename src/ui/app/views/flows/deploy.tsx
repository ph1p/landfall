import { S, http, render, sv, tilde, errorMessage } from "../../lib/store";
import type { Browse } from "../../lib/types";
import { rep, type Job, type JobAction } from "../../lib/jobs";
import { toast } from "../../ui/toast";
import { dialog } from "../../ui/dialog";
import { DEPLOY_HOOKS } from "../../../../core/app/hook-names";
import { hookChoice } from "../hooks";
import { deployDialog } from "./deploy-dialog";
import { buildLocalArgv, buildLocalField, buildsImages } from "./build-form";

/** After a deploy: offer the address it printed. */
export function openAfter(j: Job): JobAction[] | undefined {
  if (j.info.code !== 0) return;
  const url = rep(j).url;
  if (url) return [{ label: `Open ${url.replace("https://", "")}`, run: () => void window.open(url, "_blank", "noopener") }];
}

export const browse = (path?: string) => http<Browse>(`/api/fs${path ? `?path=${encodeURIComponent(path)}` : ""}`);

/** What an app's folder holds and how it builds: detected once per folder, for the app details. Call from an effect. */
export function detected(path: string) {
  if (path in S.det) return;
  S.det[path] = null;
  browse(path).then(
    (x) => ((S.det[path] = x.detected), render()),
    () => ((S.det[path] = false), render()),
  );
}

/** Redeploy a folder with its saved settings (.landfall.json), after saying exactly what runs. */
export async function redeploy(path: string, server: string, name: string, kind?: string, environment?: string) {
  const argv = ["deploy", "-y", ...sv(server), ...(environment ? ["-E", environment] : [])];
  // The folder as a deploy reads it (hooks, saved build choice): the app details read it already, else read it now.
  const det =
    S.det[path] ||
    (await browse(path).then(
      (x) => (S.det[path] = x.detected),
      () => undefined,
    ));
  const choice = hookChoice(det ? det.hooks?.run : undefined, DEPLOY_HOOKS, "deploy");
  // Where its images build: only for a folder that builds some (a static site and an image deploy build none).
  const local = det && kind !== "static" && buildsImages(det) ? [buildLocalField(det)] : [];
  dialog({
    title: `Redeploy ${name} to ${server}?`,
    text: `${kind === "static" ? "Runs its build here (if it has one), uploads" : "Uploads"} ${tilde(path)} with its saved settings and makes it the live release. The current release stays for Roll back.`,
    extra: (
      <code className="block mono text-sm px-3 py-2 rounded-md bg-hover wrap-anywhere">
        cd {tilde(path)} && lf {argv.join(" ")}
      </code>
    ),
    fields: [...local, ...choice.fields],
    ok: "Redeploy",
    job: (v) => [[...argv, ...(local.length ? buildLocalArgv(det!, v) : []), ...choice.skip(v)], { server, cwd: path, after: openAfter }],
  });
}

/** Detect the project in path, then open the deploy dialog for it. */
export function deployFrom(path: string, server?: string) {
  browse(path).then(
    (x) => deployDialog(x.detected, { server }),
    (e) => toast(errorMessage(e)),
  );
}

export const deployHere = () => deployFrom(S.state.cwd);
