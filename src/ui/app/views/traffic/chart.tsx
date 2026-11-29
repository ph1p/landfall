import type { Detail } from "../../lib/types";

// ---- the requests chart ----------------------------------------------------

const CLASSES = ["2xx", "3xx", "4xx", "5xx"] as const;
const CLASS_COLORS: Record<string, string> = { "2xx": "var(--accent)", "3xx": "var(--faint)", "4xx": "var(--warn)", "5xx": "var(--bad)" };
export const count = (v: number) => v.toLocaleString();
const HOUR = new Intl.DateTimeFormat([], { weekday: "short", hour: "2-digit", minute: "2-digit" });
const MINUTE = new Intl.DateTimeFormat([], { hour: "2-digit", minute: "2-digit" });

/** Requests per minute or hour, stacked by status class; hover a bar for its numbers. */
export function TrafficChart({ series, bucket }: { series: Detail["series"]; bucket: string }) {
  const W = 600,
    H = 120;
  const tot = series.map((x) => x["2xx"] + x["3xx"] + x["4xx"] + x["5xx"]);
  const max = Math.max(1, ...tot);
  const bw = W / series.length;
  const gap = bw > 4 ? 1 : 0;
  const when = (at: string) => (bucket === "hour" ? new Date(`${at}:00:00Z`) : new Date(`${at}:00Z`));
  const label = (at: string) => (bucket === "hour" ? HOUR : MINUTE).format(when(at));
  return (
    <div className="relative">
      <div className="absolute -top-0.5 left-0 text-xs faint">{count(max)}</div>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={`Requests per ${bucket}`}
        className="block w-full h-30 border-b border-line"
      >
        {series.map((x, i) => {
          let y = H;
          const tip = `${label(x.at)}: ${count(tot[i])} requests${(["4xx", "5xx"] as const)
            .filter((k) => x[k])
            .map((k) => `, ${count(x[k])} ${k}`)
            .join("")}`;
          return (
            <g key={x.at}>
              <title>{tip}</title>
              <rect x={i * bw} y={0} width={bw} height={H} fill="transparent" />
              {CLASSES.filter((k) => x[k]).map((k) => {
                const h = Math.max(1, (x[k] / max) * (H - 4));
                y -= h;
                return <rect key={k} x={i * bw + gap / 2} y={y} width={Math.max(0.5, bw - gap)} height={h} fill={CLASS_COLORS[k]} />;
              })}
            </g>
          );
        })}
      </svg>
      <div className="grid grid-cols-3 text-xs faint mt-1">
        {[0, Math.floor(series.length / 2), series.length - 1].map((i, j) => (
          <span key={j} className={["text-left", "text-center", "text-right"][j]}>
            {label(series[i].at)}
          </span>
        ))}
      </div>
      <div className="flex gap-3.5 text-xs text-dim mt-2">
        {Object.entries(CLASS_COLORS).map(([k, col]) => (
          <span key={k}>
            <i className="inline-block w-2.5 h-2.5 rounded-xs mr-1.25 align-[-1px]" style={{ background: col }} />
            {k}
          </span>
        ))}
      </div>
    </div>
  );
}
