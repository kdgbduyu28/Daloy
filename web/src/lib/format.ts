const peso = new Intl.NumberFormat("en-PH", { style: "currency", currency: "PHP" });
const dateTime = new Intl.DateTimeFormat("en-PH", { dateStyle: "medium", timeStyle: "short" });
const time = new Intl.DateTimeFormat("en-PH", { hour: "numeric", minute: "2-digit" });

export const money = (minor: number | null | undefined) => (minor == null ? "—" : peso.format(minor / 100));
export const when = (iso: string | null | undefined) => (iso ? dateTime.format(new Date(iso)) : "—");
export const clock = (iso: string) => time.format(new Date(iso));
export const label = (s: string) =>
  s
    .replace(/[_.]/g, " ")
    .replace(/:(?=\S)/g, ": ")
    .replace(/^\w/, (c) => c.toUpperCase())
    .replace(/\b(wms|sku|skus|api|xslt|po)\b/gi, (m) => (m.toLowerCase() === "skus" ? "SKUs" : m.toUpperCase()));
export const percent = (x: number) => `${(x * 100).toFixed(x < 0.1 ? 1 : 0)}%`;

/** "3 min ago" style, for health and heartbeat times. */
export function ago(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return "never";
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}
