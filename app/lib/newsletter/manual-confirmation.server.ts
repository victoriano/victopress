import type { StorageAdapter } from "~/lib/content-engine";
import { complexFactsNewsletterStorage } from "~/lib/complex-facts/newsletter-storage.server";
import {
  getNewsletterSubscriber,
  saveNewsletterSubscriber,
  subscriberRevision,
} from "./subscriber-store.server";
import { newsletterSubscriberId } from "./crypto.server";
import type { NewsletterSubscriber } from "./types";

export async function confirmationDetails(row: NewsletterSubscriber) {
  return {
    revision: await subscriberRevision(row),
    manualHistory: row.manualConfirmations || [],
  };
}

export async function manualConfirmation(
  storage: StorageAdapter,
  id: string,
  actor: string | null,
  form: FormData
) {
  const list = form.get("list");
  const invalid = { status: 400, message: "Comprueba la lista y confirma que el lector te lo ha pedido." };
  const stale = {
    status: 409,
    message: "La suscripción ha cambiado. Recarga la ficha antes de continuar.",
  };
  if (!actor || !actor.trim()) return { status: 403, message: "Inicia sesión como administrador." };
  if (
    (list !== "blog" && list !== "facts") ||
    form.get("requested") !== "yes" ||
    ["intent", "list", "revision", "requested"].some((k) => form.getAll(k).length !== 1)
  )
    return invalid;
  const target = list === "facts" ? complexFactsNewsletterStorage(storage) : storage;
  if (!target.getVersionedText || !target.putTextIfVersion)
    return { status: 503, message: "No se puede comprobar la versión del registro." };
  const row = await getNewsletterSubscriber(target, id);
  if (
    !row ||
    row.status !== "pending" ||
    row.id !== id ||
    (await newsletterSubscriberId(row.email.trim().toLowerCase())) !== id ||
    form.get("revision") !== list + "." + (await subscriberRevision(row))
  )
    return stale;
  const at = new Date().toISOString();
  const updated: NewsletterSubscriber = {
    ...row,
    status: "active",
    confirmedAt: at,
    updatedAt: at,
    confirmationMethod: "manual",
    manualConfirmations: [
      ...(row.manualConfirmations || []),
      { at, actor, list, reason: "direct-request" },
    ],
  };
  try {
    await saveNewsletterSubscriber(target, updated, { expected: row });
  } catch (e) {
    if (e instanceof Error && e.message === "Subscriber changed during update.") return stale;
    throw e;
  }
  return {
    status: 200,
    message:
      "Confirmación manual registrada en " + (list === "blog" ? "Blog personal" : "Complex Facts") + ".",
  };
}
