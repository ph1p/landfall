import type { ReactNode } from "react";
import type { Field, FormValue, Group, Spec, Values } from "./dialog";
import { cx } from "./kit";

/**
 * Passwords here are for servers and sites, not for this page: a masked text field, so browsers
 * and password managers do not offer to save them. Browsers without text masking get a password field.
 */
const MASK = CSS.supports("-webkit-text-security", "disc");
export const secretProps = {
  className: "secret",
  type: MASK ? "text" : "password",
  autoComplete: MASK ? "off" : "new-password",
  autoCapitalize: "off",
  spellCheck: false,
  "data-1p-ignore": "",
  "data-lpignore": "true",
  "data-bwignore": "",
  "data-form-type": "other",
};

export type When = (values: Values) => unknown;
/** Every field with the whens of the groups and rows around it. */
export const flat = (list: Spec[], whens: When[] = []): { f: Field; whens: When[] }[] =>
  list.flatMap((s) => {
    const w = s.when ? [...whens, s.when] : whens;
    return "fields" in s ? flat(s.fields, w) : "row" in s ? flat(s.row, w) : [{ f: s, whens: w }];
  });

export const HINT = "text-sm font-normal text-faint mt-1";
export const isGroup = (s: Spec): s is Group => "fields" in s;

/** A field with the whens of the groups and rows around it. */
export type Placed = ReturnType<typeof flat>[number];
export const shown = (whens: When[], v: Values) => whens.every((w) => w(v));
/** Hidden or greyed out: neither checked nor reported. */
export const inPlay = ({ f, whens }: Placed, v: Values) => shown(whens, v) && !f.off?.(v);

/** What the field and group renderers need from the form around them. */
export interface FormCtx {
  specs: Placed[];
  values: Values;
  errors: Record<string, string>;
  set: (f: Field, value: FormValue) => void;
  recheck: (name: string, v: Values) => void;
  sidebar: boolean;
}

/** One field: its control, hint, preview line and error. */
export function fieldNode(c: FormCtx, f: Field): ReactNode {
  const { specs, values, errors, set, recheck } = c;
  const x = specs.find((s) => s.f.name === f.name)!;
  if (!shown(x.whens, values)) return null;
  const id = `f-${f.name}`;
  const error = errors[f.name];
  const line = f.preview && inPlay(x, values) ? f.preview(values) : "";
  const attrs = {
    id,
    name: f.name,
    "aria-describedby": `${id}-e`,
    "aria-required": f.required ? true : undefined,
    "aria-invalid": error ? true : undefined,
    disabled: !!f.off?.(values),
    onBlur: (e: React.FocusEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => e.target.value?.trim() && recheck(f.name, values),
  };
  const hint = f.hint && <div className={HINT}>{f.hint}</div>;
  const below = (
    <>
      {line && (
        <div className={cx(HINT, "text-dim! font-mono wrap-anywhere")} id={`${id}-p`} aria-live="polite">
          {line}
        </div>
      )}
      {error && (
        <div className="field-err text-bad text-sm font-[450] mt-1" id={`${id}-e`}>
          {error}
        </div>
      )}
    </>
  );
  const str = String(values[f.name]);
  const onChange = (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => set(f, e.target.value);
  if (f.type === "check")
    return (
      <label key={f.name} className="flex gap-2 items-start text-fg text-md font-normal">
        <input type="checkbox" {...attrs} className="w-auto mt-0.75" checked={!!values[f.name]} onChange={(e) => set(f, e.target.checked)} />
        <span>
          {f.label}
          {hint}
          {below}
        </span>
      </label>
    );
  if (f.type === "custom")
    return (
      <div key={f.name} id={id} className="grid gap-1">
        {f.label && <div className="text-sm font-medium">{f.label}</div>}
        {f.render!(values[f.name], (v) => set(f, v))}
        {hint}
        {below}
      </div>
    );
  let control: ReactNode;
  const mono = f.mono ? "mono" : undefined;
  if (f.type === "select")
    control = (
      <select {...attrs} value={str} onChange={onChange}>
        {f.options!.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    );
  else if (f.type === "password") control = <input {...attrs} {...secretProps} value={str} placeholder={f.placeholder} onChange={onChange} />;
  else if (f.type === "textarea")
    control = <textarea {...attrs} className={mono} value={str} placeholder={f.placeholder} spellCheck={false} onChange={onChange} />;
  else
    control = (
      <input
        {...attrs}
        className={mono}
        inputMode={f.type === "number" ? "numeric" : undefined}
        type="text"
        value={str}
        placeholder={f.placeholder}
        autoComplete="off"
        autoCapitalize="off"
        spellCheck={false}
        list={f.suggest?.length ? `${id}-l` : undefined}
        onChange={onChange}
      />
    );
  const suggest = f.suggest?.length ? (
    <datalist id={`${id}-l`}>
      {f.suggest.map((x) => (
        <option key={x} value={x} />
      ))}
    </datalist>
  ) : null;
  return (
    <label key={f.name}>
      {f.label}
      {control}
      {suggest}
      {hint}
      {below}
    </label>
  );
}

/** A spec: a field, a row of fields, or a group (a fieldset, a collapsible section, or a sidebar section). */
export function groupNode(c: FormCtx, s: Spec, i: number): ReactNode {
  const { values, sidebar } = c;
  const field = (f: Field) => fieldNode(c, f);
  const group = (s: Spec, i: number) => groupNode(c, s, i);
  if (s.when && !s.when(values)) return null;
  // Tops in line: a hint or error under one field must not push the others' inputs down.
  if ("row" in s)
    return (
      <div key={i} className="flex gap-2.5 flex-wrap items-start [&>label]:flex-[1_1_140px]">
        {s.row.map(field)}
      </div>
    );
  if (!("fields" in s)) return field(s);
  const inner = s.fields.map(group);
  if (s.collapsed !== undefined)
    return (
      <details key={i} className="fs border border-line rounded-md" data-group={s.id} open={!s.collapsed}>
        <summary className="cursor-pointer px-3.5 py-2.5 text-sm font-semibold flex gap-2 items-baseline rounded-md hover:bg-hover">
          {s.legend}
          {s.note && <span className="text-faint font-normal overflow-hidden text-ellipsis whitespace-nowrap">{s.note}</span>}
        </summary>
        <div className="px-3.5 pt-0.5 pb-3 grid gap-2.5">{inner}</div>
      </details>
    );
  if (sidebar)
    return (
      <div key={i} className="grid gap-3.5 mt-1" data-group={s.id}>
        <h4 className="m-0 text-xs font-semibold uppercase tracking-wide text-faint">{s.legend}</h4>
        {inner}
      </div>
    );
  return (
    <fieldset key={i} data-group={s.id}>
      <legend>{s.legend}</legend>
      {inner}
    </fieldset>
  );
}
