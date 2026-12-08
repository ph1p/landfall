// lf deploy --json in small: everything but the result leaves stdout, also what a child process prints.
import { spawnSync } from "node:child_process";
import { childOut, info, printJson, resultsOnly } from "../../../src/core/lib/term";

resultsOnly();
console.log("noise from this process");
info("progress");
spawnSync("sh", ["-c", "echo noise from a child"], { stdio: ["ignore", childOut(), "inherit"] });
printJson({ url: "https://blog.example.com" });
