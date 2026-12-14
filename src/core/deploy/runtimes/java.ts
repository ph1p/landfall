import { dockerfile, head, tail, type Files, type Runtime } from "./shared";

/** Java versions with Eclipse Temurin images. */
const JAVA = [8, 11, 17, 21, 25];

export function java(f: Files): Runtime | undefined {
  const gradleFile = ["build.gradle.kts", "build.gradle"].find(f.has);
  const maven = !gradleFile && f.has("pom.xml");
  if (!maven && !gradleFile) return;
  // The whole build: a multi-module project names its framework in a module's build file.
  const modules = f.list().filter((d) => f.has(`${d}/pom.xml`) || f.has(`${d}/build.gradle.kts`) || f.has(`${d}/build.gradle`));
  const conf = [maven ? "pom.xml" : gradleFile!, ...modules.flatMap((d) => [`${d}/pom.xml`, `${d}/build.gradle.kts`, `${d}/build.gradle`])]
    .map(f.read)
    .join("\n");
  if (/com\.android\.(application|library)/.test(conf)) return;
  const fw = Object.entries({
    "spring-boot": "Spring Boot",
    quarkus: "Quarkus",
    micronaut: "Micronaut",
    "io.ktor": "Ktor",
    javalin: "Javalin",
    helidon: "Helidon",
    "vertx-": "Vert.x",
    dropwizard: "Dropwizard",
  }).find(([k]) => conf.includes(k))?.[1];
  const found = Number(
    (
      conf.match(/<(?:java\.version|maven\.compiler\.release|maven\.compiler\.target|release)>\s*(?:1\.)?(\d+)/) ??
      conf.match(/JavaLanguageVersion\.of\(\s*(\d+)/) ??
      conf.match(/jvmToolchain\(\s*(\d+)/) ??
      conf.match(/JavaVersion\.VERSION_(?:1_)?(\d+)/) ??
      conf.match(/(?:source|target)Compatibility\s*=\s*['"]?(?:1\.)?(\d+)/)
    )?.[1] ?? 21,
  );
  const version = JAVA.find((v) => v >= found) ?? JAVA.at(-1)!;
  const wrapper = maven ? f.has("mvnw") : f.has("gradlew");
  const quarkus = fw === "Quarkus";
  const task = fw === "Spring Boot" ? "bootJar" : fw === "Ktor" ? "buildFatJar" : /shadow/i.test(conf) ? "shadowJar" : "build -x test";
  const build = maven ? `${wrapper ? "./mvnw" : "mvn"} -B -DskipTests package` : `${wrapper ? "./gradlew" : "gradle"} --no-daemon ${task}`;
  const out = maven ? "target" : "build";
  // The largest jar the build wrote is the one with its dependencies (Spring Boot, shade, shadow).
  const collect = quarkus
    ? `cp -r "$(find . -type d -name quarkus-app -path '*/${out}/*' | head -n1)" /out/`
    : `cp "$(find . -path '*/${out}/*.jar' -not -path '*/.gradle/*' -not -name '*-plain.jar' -not -name '*-sources.jar' -not -name '*-javadoc.jar' -not -name 'original-*' -not -name '*-tests.jar' | xargs ls -S | head -n1)" /out/app.jar`;
  const kotlin = /kotlin\(|org\.jetbrains\.kotlin/.test(conf);
  const tool = `${fw ?? (kotlin ? "Kotlin" : "Java")} (${maven ? "Maven" : "Gradle"})`;
  return {
    name: kotlin ? "Kotlin" : "Java",
    tool,
    build,
    port: 8080,
    start: quarkus ? "java -jar quarkus-app/quarkus-run.jar" : "java -jar app.jar",
    ignore: [".git", "target", "build", ".gradle", ".idea"],
    dockerfile: (o) =>
      dockerfile([
        head(tool),
        `FROM ${wrapper ? `eclipse-temurin:${version}-jdk` : maven ? `maven:3-eclipse-temurin-${version}` : `gradle:jdk${version}`} AS build`,
        "WORKDIR /src",
        "COPY . .",
        wrapper && `RUN chmod +x ${maven ? "mvnw" : "gradlew"}`,
        o.build && `RUN ${o.build}`,
        `RUN mkdir -p /out && ${collect}`,
        "",
        `FROM eclipse-temurin:${version}-jre`,
        "WORKDIR /app",
        "COPY --from=build /out/ ./",
        // Spring Boot, Quarkus and Micronaut each read their own variable for the port.
        tail(o, `SERVER_PORT=${o.port} QUARKUS_HTTP_PORT=${o.port} MICRONAUT_SERVER_PORT=${o.port} JAVA_TOOL_OPTIONS=-XX:MaxRAMPercentage=75`),
      ]),
  };
}
