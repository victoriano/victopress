import type { NewsletterSubscriber } from "./types";

export const methods = {
  manual: "Manual · admin",
  reader: "Por botón",
  link: "Por enlace",
  imported: "Importada",
  unknown: "Sin constancia",
} as const;

// Project old records without rewriting their consent, timestamps or source.
// A legacy link could have been opened by a scanner. Do not attribute it to a person.
export function confirmationMethod(row: NewsletterSubscriber, list: "blog" | "facts") {
  if (row.status === "pending") return null;
  if (row.confirmationMethod) return row.confirmationMethod;
  if (!row.confirmedAt) return "unknown";
  const confirmed = Date.parse(row.confirmedAt);
  if (
    row.importedFrom &&
    row.importedAt &&
    !row.confirmationSentAt &&
    !row.resubscribedAt &&
    (confirmed === Date.parse(row.signupAt || "") || confirmed <= Date.parse(row.importedAt))
  )
    return "imported";
  if (
    row.confirmationSentAt &&
    confirmed > Date.parse(row.confirmationSentAt) &&
    !row.confirmationDeliveryFailedAt
  ) {
    // Joint signups and Facts have always required a POST. The legacy blog
    // loader activated a signup on GET until the December deployment.
    if (
      list === "facts" ||
      row.confirmationFlow === "combined" ||
      confirmed >= Date.parse("2026-12-29T13:47:38Z")
    )
      return "reader";
    return "link";
  }
  return "unknown";
}

export function confirmationLabel(row: NewsletterSubscriber, list: "blog" | "facts") {
  const key = confirmationMethod(row, list);
  return key ? methods[key] : "—";
}
