// The login page (lf auth --form): a local Traefik plugin with the page and its session cookie, and the shell that
// loads it into landfall's own Traefik. Passwords stay with Traefik's native basicAuth: a bcrypt check inside the
// plugin takes minutes, because Traefik interprets plugins.
import { createHash, randomBytes } from "node:crypto";
import type { Server } from "../lib/config";
import { confirm, fail, step } from "../lib/term";
import { runScript, shq, writeFileCmd } from "../ssh/ssh";
import { APPS, LOGIN_PATH, LOGIN_PLUGIN, LOGOUT_PATH, OWN_TRAEFIK, PRELUDE, PROXY_FILE, TRAEFIK_DIR } from "../ssh/templates";

const MODULE = "landfall.local/login";
const COMPOSE = `${TRAEFIK_DIR}/docker-compose.yml`;
/** How long a login lasts; changing or removing the login ends its sessions at once. */
export const SESSION_DAYS = 7;
/** A key that signs an app's sessions; the servers of a group share one. */
export const newSessionKey = () => randomBytes(32).toString("hex");

/**
 * Three middlewares in one: `check` lets a request with a valid session cookie through and sends a browser to the
 * page; `form` shows the page and hands the posted login to basicAuth, the next middleware, as an Authorization
 * header; `issue` comes after basicAuth and sets the cookie. Standard library only, no backticks (this is a template).
 */
const GO = String.raw`// Package login is landfall's login page: a form and a signed session cookie around Traefik's basicAuth.
package login

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"html"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const (
	cookieName = "__Host-landfall"
	loginPath  = "${LOGIN_PATH}"
	logoutPath = "${LOGOUT_PATH}"
	maxAge     = ${SESSION_DAYS} * 24 * 3600
)

// Config of one middleware. Users: "name:fingerprint" separated by spaces; a fingerprint changes with the password.
type Config struct {
	Mode  string ${"`"}json:"mode,omitempty"${"`"}
	Key   string ${"`"}json:"key,omitempty"${"`"}
	Users string ${"`"}json:"users,omitempty"${"`"}
}

// CreateConfig returns the defaults.
func CreateConfig() *Config { return &Config{} }

// New returns the middleware for the mode.
func New(ctx context.Context, next http.Handler, c *Config, name string) (http.Handler, error) {
	if c.Mode == "form" {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { form(w, r, next) }), nil
	}
	if c.Mode != "check" && c.Mode != "issue" {
		return nil, errors.New("landfall login: unknown mode " + c.Mode)
	}
	if len(c.Key) < 32 {
		return nil, errors.New("landfall login: the key is too short")
	}
	key := []byte(c.Key)
	prints := map[string]string{}
	for _, u := range strings.Fields(c.Users) {
		if i := strings.LastIndex(u, ":"); i > 0 {
			prints[u[:i]] = u[i+1:]
		}
	}
	if c.Mode == "issue" {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { issue(w, r, key, prints) }), nil
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { check(w, r, next, key, prints) }), nil
}

func sign(key []byte, user, exp, print string) string {
	m := hmac.New(sha256.New, key)
	m.Write([]byte(user + "\n" + exp + "\n" + print))
	return hex.EncodeToString(m.Sum(nil))
}

func valid(key []byte, prints map[string]string, value string) bool {
	p := strings.Split(value, ".")
	if len(p) != 3 {
		return false
	}
	user, err := hex.DecodeString(p[0])
	if err != nil {
		return false
	}
	print, known := prints[string(user)]
	exp, err := strconv.ParseInt(p[1], 10, 64)
	if !known || err != nil || time.Now().Unix() >= exp {
		return false
	}
	return hmac.Equal([]byte(p[2]), []byte(sign(key, string(user), p[1], print)))
}

// The app never sees the session cookie.
func stripCookie(r *http.Request) {
	kept := []string{}
	for _, part := range strings.Split(strings.Join(r.Header.Values("Cookie"), ";"), ";") {
		part = strings.TrimSpace(part)
		if part != "" && !strings.HasPrefix(part, cookieName+"=") {
			kept = append(kept, part)
		}
	}
	r.Header.Del("Cookie")
	if len(kept) > 0 {
		r.Header.Set("Cookie", strings.Join(kept, "; "))
	}
}

func check(w http.ResponseWriter, r *http.Request, next http.Handler, key []byte, prints map[string]string) {
	for _, c := range r.Cookies() {
		if c.Name == cookieName && valid(key, prints, c.Value) {
			stripCookie(r)
			next.ServeHTTP(w, r)
			return
		}
	}
	w.Header().Set("Cache-Control", "no-store")
	mode := r.Header.Get("Sec-Fetch-Mode")
	html := strings.Contains(r.Header.Get("Accept"), "text/html")
	if mode == "navigate" || (mode == "" && html && (r.Method == "GET" || r.Method == "HEAD")) {
		// 303: what a form posted is lost, the browser comes back with GET.
		w.Header().Set("Location", loginPath+"?to="+url.QueryEscape(target(r.URL.RequestURI())))
		w.WriteHeader(http.StatusSeeOther)
		return
	}
	// git and its like log in only when asked; a browser would open its own prompt.
	if mode == "" && !strings.Contains(r.UserAgent(), "Mozilla") {
		w.Header().Set("WWW-Authenticate", "Basic realm=\"login\"")
	}
	http.Error(w, "login required", http.StatusUnauthorized)
}

// target is where to go after the login: a path on this host, never another site.
func target(to string) string {
	if len(to) == 0 || len(to) > 2000 || to[0] != '/' || strings.HasPrefix(to, "//") || strings.HasPrefix(to, "/.landfall/") {
		return "/"
	}
	for i := 0; i < len(to); i++ {
		if to[i] <= ' ' || to[i] == '\\' || to[i] >= 127 {
			return "/"
		}
	}
	return to
}

func setCookie(w http.ResponseWriter, value string, age int) {
	http.SetCookie(w, &http.Cookie{Name: cookieName, Value: value, Path: "/", MaxAge: age, Secure: true, HttpOnly: true, SameSite: http.SameSiteLaxMode})
}

func issue(w http.ResponseWriter, r *http.Request, key []byte, prints map[string]string) {
	user, _, _ := r.BasicAuth()
	print, known := prints[user]
	if !known {
		http.Error(w, "login required", http.StatusUnauthorized)
		return
	}
	exp := strconv.FormatInt(time.Now().Unix()+maxAge, 10)
	setCookie(w, hex.EncodeToString([]byte(user))+"."+exp+"."+sign(key, user, exp, print), maxAge)
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Location", target(r.URL.Query().Get("to")))
	w.WriteHeader(http.StatusSeeOther)
}

// answer keeps what the next middlewares answer, so a refused login shows the page and not the browser's prompt.
type answer struct {
	header http.Header
	code   int
	body   bytes.Buffer
}

func (a *answer) Header() http.Header { return a.header }

func (a *answer) WriteHeader(code int) { a.code = code }

func (a *answer) Write(b []byte) (int, error) { return a.body.Write(b) }

func form(w http.ResponseWriter, r *http.Request, next http.Handler) {
	if r.URL.Path == logoutPath {
		setCookie(w, "", -1)
		page(w, r, http.StatusOK, "You are logged out.", "")
		return
	}
	if r.Method == "GET" || r.Method == "HEAD" {
		page(w, r, http.StatusOK, "", "")
		return
	}
	if r.Method != "POST" {
		w.Header().Set("Allow", "GET, HEAD, POST")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	// Another site must not log a visitor in.
	if site := r.Header.Get("Sec-Fetch-Site"); site != "" && site != "same-origin" && site != "none" {
		http.Error(w, "the login came from another site", http.StatusForbidden)
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 4096)
	user := r.PostFormValue("user")
	r.SetBasicAuth(user, r.PostFormValue("password"))
	a := &answer{header: http.Header{}, code: http.StatusOK}
	next.ServeHTTP(a, r)
	if a.code == http.StatusUnauthorized {
		page(w, r, http.StatusUnauthorized, "Wrong user or password.", user)
		return
	}
	for k, v := range a.header {
		w.Header()[k] = v
	}
	w.WriteHeader(a.code)
	w.Write(a.body.Bytes())
}

const style = "*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:16px;font:16px/1.5 system-ui,sans-serif;background:#f4f4f5;color:#18181b}" +
	"form{width:100%;max-width:340px;padding:28px;background:#fff;border:1px solid #d4d4d8;border-radius:12px}h1{margin:0 0 20px;font-size:18px;overflow-wrap:anywhere}" +
	"label{display:block;margin:0 0 14px;font-size:14px}input{display:block;width:100%;margin-top:4px;padding:10px;font:inherit;color:inherit;background:transparent;border:1px solid #71717a;border-radius:8px}" +
	"button{width:100%;margin-top:6px;padding:10px;font:inherit;font-weight:600;color:#fff;background:#18181b;border:0;border-radius:8px;cursor:pointer}" +
	":focus-visible{outline:2px solid #2563eb;outline-offset:2px}p{margin:0 0 14px;font-size:14px}.bad{color:#b91c1c}" +
	"@media(prefers-color-scheme:dark){body{background:#09090b;color:#fafafa}form{background:#18181b;border-color:#3f3f46}button{color:#18181b;background:#fafafa}.bad{color:#fca5a5}}"

func page(w http.ResponseWriter, r *http.Request, code int, note, user string) {
	h := w.Header()
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Cache-Control", "no-store")
	h.Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("X-Robots-Tag", "noindex")
	h.Set("Referrer-Policy", "no-referrer")
	w.WriteHeader(code)
	if r.Method == "HEAD" {
		return
	}
	focus, refocus := " autofocus", ""
	if user != "" {
		focus, refocus = "", " autofocus"
	}
	if note != "" {
		class := ""
		if code != http.StatusOK {
			class = " class=\"bad\" role=\"alert\""
		}
		note = "<p" + class + ">" + html.EscapeString(note) + "</p>"
	}
	host := html.EscapeString(r.Host)
	action := html.EscapeString(loginPath + "?to=" + url.QueryEscape(target(r.URL.Query().Get("to"))))
	w.Write([]byte("<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">" +
		"<title>Log in to " + host + "</title><style>" + style + "</style></head><body><form method=\"post\" action=\"" + action + "\"><h1>Log in to " + host + "</h1>" + note +
		"<label>User<input name=\"user\" autocomplete=\"username\" autocapitalize=\"none\" spellcheck=\"false\" required value=\"" + html.EscapeString(user) + "\"" + focus + "></label>" +
		"<label>Password<input name=\"password\" type=\"password\" autocomplete=\"current-password\" required" + refocus + "></label>" +
		"<button>Log in</button></form></body></html>"))
}
`;

const MANIFEST = `displayName: landfall login
type: middleware
import: ${MODULE}
summary: landfall's login page and session cookie
testData:
  mode: form
`;

/** The plugin's files, by name. */
export const LOGIN_FILES: Record<string, string> = { "login.go": GO, "go.mod": `module ${MODULE}\n\ngo 1.22\n`, ".traefik.yml": MANIFEST };
/** Its folder carries a hash of the files: a new version is a new mount, so Compose recreates Traefik by itself. */
export const LOGIN_DIR = `login-${createHash("sha256").update(JSON.stringify(LOGIN_FILES)).digest("hex").slice(0, 12)}`;

const TARGET = `/plugins-local/src/${MODULE}:ro`;
const FLAG_LINE = `      - "--experimental.${LOGIN_PLUGIN}.moduleName=${MODULE}"`;
const MOUNT_LINE = `      - ./plugins/${LOGIN_DIR}:${TARGET}`;

/**
 * Shell around the two lines of Traefik's compose file that load the plugin. They are not in traefikCompose: the
 * server decides whether it has them, so a setup from another machine keeps them.
 * login_keep <compose file>: a filter, stdin with the plugin lines of that file; without any if it has none.
 */
export const LOGIN_KEEP_SH = `
_login_lines() { F=$1 M=$2 awk 'index($0, "${LOGIN_PLUGIN}.") || index($0, ":${TARGET}") { next } { print } ENVIRON["F"] != "" && /^    command:$/ { print ENVIRON["F"] } ENVIRON["M"] != "" && /^    volumes:$/ { print ENVIRON["M"] }'; }
login_keep() { _login_lines "$(grep -m1 -F '${LOGIN_PLUGIN}.' "$1" 2>/dev/null || true)" "$(grep -m1 -F ':${TARGET}' "$1" 2>/dev/null || true)"; }
`;

/**
 * LOGIN_KEEP_SH and what installs the plugin:
 * login_wanted: this server's Traefik has the plugin, or an app uses the page.
 * login_install <compose file>: writes the plugin and puts its lines into the file.
 */
export const LOGIN_SH = `${LOGIN_KEEP_SH}login_wanted() { grep -qsF '${LOGIN_PLUGIN}.' ${COMPOSE} || grep -qsE '"form": *[{]' ${APPS}/*/app.json; }
login_install() {
  _as ${TRAEFIK_DIR} mkdir -p ${TRAEFIK_DIR}/plugins/${LOGIN_DIR}
${Object.entries(LOGIN_FILES)
  .map(([f, text]) => `  ${writeFileCmd(`${TRAEFIK_DIR}/plugins/${LOGIN_DIR}/${f}`, text)}`)
  .join("\n")}
  _login_new=$(_login_lines ${shq(FLAG_LINE)} ${shq(MOUNT_LINE)} <"$1")
  printf '%s\\n' "$_login_new" | _put "$1" keep
  grep -qF ${shq(FLAG_LINE)} "$1" && grep -qF ${shq(MOUNT_LINE)} "$1" || { echo "no place for the login page's plugin in $1: was it edited by hand? lf traefik setup --force writes it again" >&2; return 1; }
}
`;

/** Loads the plugin into landfall's Traefik and restarts it; puts the compose file back when Traefik refuses the plugin. */
export const ENABLE_LOGIN = `${PRELUDE}${LOGIN_SH}
[ ! -f ${PROXY_FILE} ] && ${OWN_TRAEFIK} || { echo "the login page needs landfall's own Traefik: lf traefik setup" >&2; exit 1; }
cd ${TRAEFIK_DIR}
# A compose file edited by hand must still look edited to the next lf traefik setup.
own=""; ! sha256sum -c --status .landfall.sha256 2>/dev/null || own=1
u=$(saved ${COMPOSE})
usum=$(saved ${TRAEFIK_DIR}/.landfall.sha256)
login_install ${COMPOSE} || { eval "$u"; exit 1; }
[ -z "$own" ] || sha256sum docker-compose.yml > .landfall.sha256
undo="cd ${TRAEFIK_DIR} && $u && $usum && traefik_up --remove-orphans"
log "restarting traefik to load the login page (a short outage)"
# Not grep -q: it would end docker logs early, which pipefail reports as a failure.
loaded() { traefik_up --remove-orphans && sleep 3 && ensure_running traefik && ! docker logs traefik 2>&1 | grep 'Plugins are disabled' >&2; }
if ! loaded; then
  eval "$undo" || true
  echo "traefik did not load the login page (see above); its old configuration is back" >&2
  exit 1
fi
record "loaded the login page into traefik" "$undo"`;

/** Makes sure the server's Traefik has this version of the login page. Asks first: loading it restarts Traefik once. */
export async function enableLoginPage(name: string, server: Server) {
  const { stdout } = await runScript(
    server,
    `if [ -f ${PROXY_FILE} ] || ! ${OWN_TRAEFIK}; then echo foreign
elif docker inspect -f '{{range .Mounts}}{{.Source}} {{end}}' traefik 2>/dev/null | grep -F ${shq(`/plugins/${LOGIN_DIR} `)} >/dev/null && grep -qF ${shq(MOUNT_LINE)} ${COMPOSE}; then echo ready
else echo missing; fi`,
    { capture: true },
  );
  const state = stdout.trim();
  if (state === "ready") return;
  if (state === "foreign") fail(`the login page needs landfall's own Traefik, and ${name} uses another one: logins stay HTTP basic auth there`);
  if (
    !(await confirm(
      `The login page has to be loaded into Traefik on ${name}. That restarts Traefik: every app there is unreachable for a few seconds. Go on?`,
      false,
    ))
  )
    fail("cancelled");
  step(`loading the login page into traefik on ${name}`);
  await runScript(server, ENABLE_LOGIN);
}
