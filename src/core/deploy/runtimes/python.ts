import { dockerfile, procfile, head, tail, type Files, type Runtime } from "./shared";

/** Files that commonly define the app object, and how a server names their module. */
const PY_ENTRIES = ["main.py", "app.py", "server.py", "api.py", "asgi.py", "wsgi.py", "app/main.py", "app/__init__.py", "src/main.py", "src/app.py"];
const pyModule = (file: string) =>
  file
    .replace(/\.py$/, "")
    .replace(/\/__init__$/, "")
    .replace(/\//g, ".");

export function python(f: Files, given?: string): Runtime | undefined {
  const manifests = ["requirements.txt", "pyproject.toml", "Pipfile", "setup.py"].filter(f.has);
  if (!manifests.length && !f.has("manage.py")) return;
  const deps = manifests.map(f.read).join("\n");
  const dep = (n: string) => new RegExp(`(^|[^\\w-])${n}(?![\\w-])`, "im").test(deps);
  const app = (re: RegExp) => {
    for (const file of PY_ENTRIES) {
      const m = f.read(file).match(new RegExp(`^(\\w+)\\s*(?::\\s*\\w+\\s*)?=\\s*(?:${re.source})\\(`, "m"));
      if (m) return `${pyModule(file)}:${m[1]}`;
    }
  };
  const asgi = (target: string) => `uvicorn ${target} --host 0.0.0.0 --port $PORT --proxy-headers --forwarded-allow-ips '*'`;
  let tool: string | undefined, start: string | undefined, build: string | undefined, note: string | undefined;
  let server: string | undefined;
  if (f.has("manage.py")) {
    tool = "Django";
    const mod =
      f.read("manage.py").match(/DJANGO_SETTINGS_MODULE["']\s*,\s*["']([\w.]+)\.settings/)?.[1] ?? f.list().find((d) => f.has(`${d}/wsgi.py`)) ?? "config";
    const settings = f.read(`${mod.replace(/\./g, "/")}/settings.py`);
    // Channels or another ASGI server: websockets need the ASGI app.
    if (dep("daphne")) start = `daphne -b 0.0.0.0 -p $PORT ${mod}.asgi:application`;
    else if ((dep("channels") || dep("uvicorn")) && f.has(`${mod.replace(/\./g, "/")}/asgi.py`)) [server, start] = ["uvicorn", asgi(`${mod}.asgi:application`)];
    else [server, start] = ["gunicorn", `gunicorn ${mod}.wsgi --bind 0.0.0.0:$PORT`];
    if (/\bSTATIC_ROOT\b/.test(settings)) build = "python manage.py collectstatic --noinput";
    note = "Django serves only the hosts in ALLOWED_HOSTS: add the site's domains to it";
  } else {
    const fw = (["FastAPI", "Starlette", "Litestar", "Flask", "Quart", "Sanic"] as const).find((n) => dep(n.toLowerCase()));
    const target = fw && app(new RegExp(fw));
    if (fw && target) {
      tool = fw;
      if (fw === "Flask") [server, start] = ["gunicorn", `gunicorn ${target} --bind 0.0.0.0:$PORT`];
      else if (fw === "Quart") [server, start] = ["hypercorn", `hypercorn ${target} --bind 0.0.0.0:$PORT`];
      else if (fw === "Sanic") start = `sanic ${target} --host 0.0.0.0 --port $PORT`;
      else [server, start] = ["uvicorn", asgi(target)];
    } else if (dep("streamlit")) {
      const file = ["streamlit_app.py", "app.py", "main.py"].find(f.has);
      if (file) [tool, start] = ["Streamlit", `streamlit run ${file} --server.address 0.0.0.0 --server.port $PORT --server.headless true`];
    }
  }
  start = procfile(f, given) ?? start;
  // Anything else runs its own entry, but only in a folder that is not a Node.js project or a MkDocs site.
  if (!start && !f.has("package.json") && !f.has("mkdocs.yml")) {
    const file = ["main.py", "app.py", "server.py"].find(f.has);
    if (file) start = `python ${file}`;
  }
  if (!start) return;
  const version = f.read(".python-version").match(/^(\d+\.\d+)/)?.[1] ?? "3.13";
  const lock = f.has("uv.lock") ? "uv" : f.has("poetry.lock") ? "poetry" : f.has("Pipfile") ? "pipenv" : f.has("requirements.txt") ? "pip" : "project";
  const pip = lock === "uv" ? "uv pip install" : "pip install --no-cache-dir";
  // The server the start command names, when the dependencies leave it out.
  const extra = server && start.startsWith(server) && !dep(server) ? `RUN ${pip} ${server}` : undefined;
  return {
    name: "Python",
    tool,
    build,
    start,
    note,
    port: 8000,
    ignore: [".git", ".venv", "venv", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache"],
    dockerfile: (o) =>
      dockerfile([
        head(tool ?? "Python"),
        `FROM python:${version}-slim`,
        "ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 PIP_DISABLE_PIP_VERSION_CHECK=1",
        "WORKDIR /app",
        ...(lock === "pip"
          ? ["COPY requirements.txt ./", "RUN pip install --no-cache-dir -r requirements.txt", "COPY . ."]
          : lock === "uv"
            ? ["RUN pip install --no-cache-dir uv", "ENV UV_COMPILE_BYTECODE=1 PATH=/app/.venv/bin:$PATH", "COPY . .", "RUN uv sync --frozen --no-dev"]
            : lock === "poetry"
              ? [
                  "RUN pip install --no-cache-dir poetry && poetry config virtualenvs.create false",
                  "COPY . .",
                  "RUN poetry install --only main --no-interaction --no-root",
                ]
              : lock === "pipenv"
                ? ["RUN pip install --no-cache-dir pipenv", "COPY . .", `RUN pipenv install --system${f.has("Pipfile.lock") ? " --deploy" : ""}`]
                : ["COPY . .", ...(f.has("pyproject.toml") || f.has("setup.py") ? ["RUN pip install --no-cache-dir ."] : [])]),
        extra,
        o.build && `RUN ${o.build}`,
        tail(o),
      ]),
  };
}
