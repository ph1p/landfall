import { nodeStage, packageManager } from "../node";
import { dockerfile, head, tail, type Files, type Runtime } from "./shared";

export function php(f: Files): Runtime | undefined {
  const docroot = f.has("public/index.php") ? "public" : f.has("index.php") ? "" : undefined;
  if (docroot === undefined) return;
  let composer: any = {};
  try {
    composer = JSON.parse(f.read("composer.json") || "{}");
  } catch {}
  const require: Record<string, string> = composer.require ?? {};
  const laravel = f.has("artisan");
  const tool = laravel ? "Laravel" : "symfony/framework-bundle" in require ? "Symfony" : "PHP";
  const version = /(^|[^\d.])7\./.test(require.php ?? "") && !/8\./.test(require.php ?? "") ? "7.4" : "8.4";
  const exts = [
    ...new Set([
      ...Object.keys(require)
        .filter((k) => k.startsWith("ext-"))
        .map((k) => k.slice(4).toLowerCase()),
      "pdo_mysql",
      "pdo_pgsql",
      "opcache",
      "zip",
      "intl",
      "bcmath",
    ]),
  ];
  const hasComposer = f.has("composer.json");
  // Laravel's Vite assets build in a Node.js stage of their own.
  const assets = laravel && !!f.pkg.scripts?.build;
  return {
    name: "PHP",
    tool,
    port: 80,
    build: hasComposer ? "composer install --no-dev --optimize-autoloader --no-interaction" : undefined,
    start: "apache2-foreground",
    secret: laravel ? "APP_KEY" : undefined,
    note: laravel ? "Laravel needs APP_KEY: lf deploy -e APP_KEY=$(php artisan key:generate --show) (once, it stays in the site's .env)" : undefined,
    ignore: [".git", "vendor", "node_modules"],
    dockerfile: (o) =>
      dockerfile([
        head(tool),
        ...(assets ? [...nodeStage(f, false, "assets"), `RUN ${packageManager(f.has, false, f.pkg.packageManager).run("build")}`, ""] : []),
        `FROM php:${version}-apache`,
        "COPY --from=mlocati/php-extension-installer /usr/bin/install-php-extensions /usr/local/bin/",
        `RUN install-php-extensions @composer ${exts.join(" ")}`,
        // .htaccess rewrites (front controllers) work; Apache serves the docroot on PORT.
        [
          "RUN a2enmod rewrite headers",
          "sed -ri 's/AllowOverride None/AllowOverride All/' /etc/apache2/apache2.conf",
          `sed -ri "s/^Listen 80$/Listen ${o.port}/" /etc/apache2/ports.conf`,
          `sed -ri "s/:80>/:${o.port}>/" /etc/apache2/sites-available/000-default.conf`,
          ...(docroot ? ["sed -ri 's!/var/www/html!${APACHE_DOCUMENT_ROOT}!g' /etc/apache2/sites-available/*.conf"] : []),
        ].join(" \\\n && "),
        "WORKDIR /var/www/html",
        "COPY . .",
        assets && "COPY --from=assets /app/public/build ./public/build",
        o.build && `RUN ${o.build}`,
        laravel ? "RUN chown -R www-data:www-data storage bootstrap/cache" : undefined,
        tail(o, docroot ? "APACHE_DOCUMENT_ROOT=/var/www/html/public" : ""),
      ]),
  };
}
