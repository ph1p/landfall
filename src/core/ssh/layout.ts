/** Where landfall keeps its files on a server, and the system files it writes. */
import { MANAGED_MARK } from "../lib/confgen";

/** Everything landfall puts on a server lives below this root. */
export const ROOT = "/opt/landfall";
export const APPS = `${ROOT}/apps`;
/** The folder that held apps before 1.0: a link to APPS once migration 1 ran. */
export const OLD_APPS = `${ROOT}/sites`;
export const TENANTS = `${ROOT}/tenants`;
/** Present while tenants are on: what the server was like before the first one. */
export const TENANTS_STATE = `${TENANTS}/state.json`;
export const TRAEFIK_DIR = `${ROOT}/traefik`;
/** Traefik's file provider reads every file here; landfall writes TLS_FILE, other files are yours (e.g. certificates). */
export const DYNAMIC_DIR = `${TRAEFIK_DIR}/dynamic`;
export const NETWORK = "web";
/** Traefik's dashboard for `lf traefik dashboard`: inside the container, or on the host's loopback in host mode. */
export const TUNNEL_PORT = 8080;
/** The middleware every x-landfall.tls: lb router starts with: only the balancer (lf traefik behind) may send plain HTTP. */
export const LB_ONLY = "lb-only";
/** The router that serves the dashboard on TUNNEL_PORT; `lf traefik dashboard` looks for it. */
export const TUNNEL_ROUTER = "dashboard-tunnel";
/** The major tag: every deploy and `lf update` gets the newest v3 release; v4 needs a config review. */
export const DEFAULT_TRAEFIK_IMAGE = "traefik:v3";
/** Present when apps go through a Traefik the server already had instead of landfall's own. */
export const PROXY_FILE = `${ROOT}/proxy.env`;
/** Shell test: the Traefik in TRAEFIK_DIR is landfall's own (its compose file carries landfall's mark). */
export const OWN_TRAEFIK = `grep -qs "${MANAGED_MARK}" ${TRAEFIK_DIR}/docker-compose.yml`;
/** Shell test: landfall's own Traefik serves apps and defines LB_ONLY (set up by a landfall that knows it). */
export const HAS_LB_ONLY = `[ ! -f ${PROXY_FILE} ] && grep -qs 'traefik.http.middlewares.${LB_ONLY}.' ${TRAEFIK_DIR}/docker-compose.yml`;
/** The Traefik plugin with the login page (lf auth --form): its name in labels, and in Traefik's compose file. */
export const LOGIN_NAME = "landfall-login";
export const LOGIN_PLUGIN = `localPlugins.${LOGIN_NAME}`;
/** Where the login page answers on the app's own hosts. */
export const LOGIN_PATH = "/.landfall/login";
export const LOGOUT_PATH = "/.landfall/logout";
/** Shell test: landfall's own Traefik serves apps and has the login page. */
export const HAS_LOGIN_PAGE = `[ ! -f ${PROXY_FILE} ] && grep -qsF '${LOGIN_PLUGIN}.' ${TRAEFIK_DIR}/docker-compose.yml`;
/** Append-only log of every change landfall made, each with the shell that reverts it (lf log, lf undo). */
export const JOURNAL = `${ROOT}/journal.log`;
/** Backups `saved` keeps per file; undo of an older change leaves that file as it is. */
export const KEEP_BACKUPS = 10;
/** Which landfall changed the server last, the newest one that ever did, and the migrations applied (lf server upgrade). */
export const STAMP_FILE = `${ROOT}/landfall.json`;

/** sshd drop-in written by setup's hardening. */
export const SSHD_CONF = "/etc/ssh/sshd_config.d/00-landfall.conf";
/** sshd drop-in written by `lf harden ssh-options`. */
export const SSHD_OPTIONS_CONF = "/etc/ssh/sshd_config.d/01-landfall-options.conf";
/** sshd drop-in written by `lf harden ssh --allow-password`: password login for named clients only. */
export const SSHD_ALLOW_CONF = "/etc/ssh/sshd_config.d/90-landfall-passwords.conf";
/** Kernel settings written by `lf harden kernel`. */
export const SYSCTL_CONF = "/etc/sysctl.d/90-landfall.conf";
