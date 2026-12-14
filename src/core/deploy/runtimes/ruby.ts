import { dockerfile, procfile, head, tail, type Files, type Runtime } from "./shared";

export function ruby(f: Files, given?: string): Runtime | undefined {
  const gems = f.read("Gemfile");
  if (!gems) return;
  const gem = (n: string) => new RegExp(`^\\s*gem\\s+['"]${n}['"]`, "m").test(gems);
  const rails = gem("rails") && f.has("config/application.rb");
  let tool: string | undefined, start: string | undefined;
  // Rails 8's default: SQLite in storage/, which outlives deploys in a volume and is made or migrated on start.
  const sqlite = rails && gem("sqlite3") && /^\s*database:\s*storage\//m.test(f.read("config/database.yml"));
  if (rails) [tool, start] = ["Rails", `${sqlite ? "bundle exec rails db:prepare && " : ""}bundle exec rails server -b 0.0.0.0 -p $PORT`];
  else if (f.has("config.ru")) {
    tool = gem("sinatra") ? "Sinatra" : gem("roda") ? "Roda" : gem("hanami") ? "Hanami" : "Rack";
    start = gem("puma") ? "bundle exec puma -b tcp://0.0.0.0:$PORT" : "bundle exec rackup -o 0.0.0.0 -p $PORT";
  }
  // A Gemfile alone is a Jekyll site or tooling, unless a Procfile starts something.
  start = procfile(f, given) ?? start;
  if (!start) return;
  const version = (f.read(".ruby-version").match(/(\d+\.\d+)/) ?? gems.match(/^ruby\s+['"](\d+\.\d+)/m))?.[1] ?? "3.4";
  const assets = rails && ["propshaft", "sprockets-rails", "importmap-rails", "jsbundling-rails", "cssbundling-rails", "tailwindcss-rails"].some(gem);
  return {
    name: "Ruby",
    tool,
    start,
    port: 3000,
    build: assets ? "SECRET_KEY_BASE_DUMMY=1 bundle exec rails assets:precompile" : undefined,
    secret: rails ? "RAILS_MASTER_KEY" : undefined,
    volumes: sqlite ? ["/app/storage"] : undefined,
    note: rails ? "Rails needs its key: lf deploy -e RAILS_MASTER_KEY=$(cat config/master.key) (once, it stays in the site's .env)" : undefined,
    ignore: [".git", ".bundle", "vendor/bundle", "log", "tmp", "node_modules"],
    dockerfile: (o) =>
      dockerfile([
        head(tool ?? "Ruby"),
        `FROM ruby:${version}-slim`,
        "RUN apt-get update && apt-get install -y --no-install-recommends build-essential git pkg-config libpq-dev libyaml-dev libsqlite3-0 && rm -rf /var/lib/apt/lists/*",
        "WORKDIR /app",
        "ENV RAILS_ENV=production RACK_ENV=production BUNDLE_WITHOUT=development:test RAILS_SERVE_STATIC_FILES=1 RAILS_LOG_TO_STDOUT=1",
        "COPY Gemfile Gemfile.lock* ./",
        "RUN bundle install --jobs 4",
        "COPY . .",
        o.build && `RUN ${o.build}`,
        tail(o),
      ]),
  };
}
