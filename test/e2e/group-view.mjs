// The web UI's group view in a real browser: node group-view.mjs <ui url> <token> <app> <edge>.
// Run by run.sh's edge section, after a group of m1 and m2 behind the edge was deployed. Opens dialogs, runs nothing.
// Uses the installed Chrome (playwright-core downloads no browser); E2E_CHROME names another Chromium.
import { chromium } from "playwright-core";

const [ui, token, app, edge] = process.argv.slice(2);
const browser = await chromium.launch(process.env.E2E_CHROME ? { executablePath: process.env.E2E_CHROME } : { channel: "chrome" });
const page = await browser.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
const T = { timeout: 30_000 };

async function check(what, fn) {
  try {
    await fn();
    console.log(`\x1b[32mPASS\x1b[0m ${what}`);
  } catch (e) {
    console.error(`FAIL ${what}: ${String(e.message).split("\n")[0]}`);
    if (process.env.E2E_SHOT) await page.screenshot({ path: process.env.E2E_SHOT, fullPage: true }).catch(() => {});
    console.error(
      (
        await page
          .locator("main")
          .innerText()
          .catch(() => "")
      ).slice(0, 3000),
    );
    await browser.close();
    process.exit(1);
  }
}
const must = (ok, msg) => {
  if (!ok) throw new Error(msg);
};
/** Reads the open dialog, then Cancel, as a user who changes their mind. */
async function inDialog(read) {
  const d = page.locator("dialog[open]");
  await d.waitFor(T);
  const v = await read(d);
  await d.getByRole("button", { name: "Cancel" }).click();
  await d.waitFor({ state: "detached", ...T });
  return v;
}
const dialogText = () => inDialog((d) => d.innerText());
/** The value the open dialog's Servers choice starts on. */
const whereValue = () => inDialog((d) => d.locator("select").first().inputValue());

await page.goto(`${ui}/login?t=${token}`);
await page.goto(`${ui}/#group/${app}`);

await check("group view: the edge card says how the edge checks the servers", async () => {
  await page.getByText(`${edge} holds the domains and sends each request to a server, checking / every 5s`).waitFor(T);
});

await check("group view: each server's edge row is up, with its requests", async () => {
  for (const m of ["m1", "m2"]) {
    const row = page.locator("tr", { has: page.getByTitle(`Stop sending requests to ${m}`) });
    await row.waitFor(T);
    // – until the edge's traffic is read.
    await page.waitForFunction((r) => !r.innerText.includes("–"), await row.elementHandle(), T);
    const cells = await row.locator("td").allInnerTexts();
    must(cells.includes("up") && cells.includes("on"), `${m}: ${cells.join(" | ")}`);
  }
});

await check("group view: Restart asks before lf restart on every server", async () => {
  await page.getByTitle("Restart the app on every server", { exact: false }).click();
  const text = await dialogText();
  must(text.includes(`lf restart -y -s m1,m2 ${app}`), text);
});

await check("group view: More, Stop… asks before lf stop on every server", async () => {
  await page.getByTitle(`More for ${app} on every server`).click();
  await page.getByRole("menuitem", { name: /Stop/ }).click();
  const text = await dialogText();
  must(text.includes(`lf stop -y -s m1,m2 ${app}`), text);
});

await check("group view: Off on a server asks before lf edge <app> m1=off", async () => {
  await page.getByTitle(`Stop sending requests to m1`, { exact: false }).click();
  const text = await dialogText();
  must(text.includes(`lf edge ${app} m1=off --edge ${edge}`), text);
});

await page.goto(`${ui}/#/m1/apps`);

await check("server page: stopping a group's app starts on this server only", async () => {
  // The row draws its actions twice, for wide and narrow screens: the visible one.
  await page.getByTitle(`More for ${app}`, { exact: true }).filter({ visible: true }).click();
  await page.getByRole("menuitem", { name: /Stop/ }).click();
  must((await whereValue()) === "one", "the Servers choice does not start on m1 only");
});

await check("server page: restarting one service starts on every server", async () => {
  // Its services show once the row is open.
  await page.locator("button[aria-expanded]", { hasText: app }).click();
  await page.getByTitle(`web of ${app}`).filter({ visible: true }).first().click();
  await page.getByRole("menuitem", { name: /Restart/ }).click();
  must((await whereValue()) === "all", "the Servers choice does not start on every server");
});

await check("the page threw no errors", async () => must(!errors.length, errors.join("; ")));
await browser.close();
