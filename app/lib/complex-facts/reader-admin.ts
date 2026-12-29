/** Both the HTML document and Remix data contain private reader information. */
export const READER_HEADERS = {
  "Cache-Control": "private, no-store",
  "X-Robots-Tag": "noindex, nofollow",
  "Referrer-Policy": "no-referrer",
};

export const READER_STATUS = {
  pending: "Pendiente",
  active: "Activo",
  unsubscribed: "Baja",
};

// Keep the panel's YYYY-MM-DD format, using the same calendar day on every device.
const madridDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Madrid", year: "numeric", month: "2-digit", day: "2-digit",
});

export function readerDate(value: string | null, fallback = "Sin fecha"): string {
  const time = value ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? madridDate.format(time) : fallback;
}
