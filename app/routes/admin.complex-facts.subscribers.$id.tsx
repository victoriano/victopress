/**
 * Admin - one Complex Facts reader: status, language, open permission and
 * per-send history. Opens are shown only while the reader consents.
 */

import type { ActionFunctionArgs, LoaderFunctionArgs, MetaFunction } from "@remix-run/cloudflare";
import { json } from "@remix-run/cloudflare";
import { Form, Link, useActionData, useLoaderData, useNavigation } from "@remix-run/react";
import { AdminLayout } from "~/components/AdminLayout";
import { getStorage } from "~/lib/content-engine";
import { complexFactsReaderHistory } from "~/lib/complex-facts/campaigns.server";
import {
  complexFactsReaderRow,
  getComplexFactsReader,
  unsubscribeComplexFactsReader,
  updateComplexFactsReader,
} from "~/lib/complex-facts/manage.server";
import { hasOpenTrackingConsent } from "~/lib/complex-facts/settings.server";
import { checkAdminAuth, requireAdminUser } from "~/utils/admin-auth";

export const meta: MetaFunction = () => [
  { title: "Lector · Complex Facts - Admin" },
  { name: "robots", content: "noindex, nofollow" },
];

export async function loader({ request, context, params }: LoaderFunctionArgs) {
  const username = await requireAdminUser(request, context);
  const storage = getStorage(context, request);
  const reader = await getComplexFactsReader(storage, params.id || "");
  if (!reader) throw new Response("Not found", { status: 404 });
  const consent = hasOpenTrackingConsent(reader);
  const history = await complexFactsReaderHistory({
    storage,
    subscriberId: reader.id,
    includeOpens: consent,
  });
  return json(
    {
      username,
      reader: {
        ...complexFactsReaderRow(reader),
        email: reader.email,
        openTrackingUpdatedAt: reader.openTrackingUpdatedAt || null,
        localeUpdatedAt: reader.localeUpdatedAt || null,
      },
      history,
    },
    { headers: { "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex, nofollow" } },
  );
}

export async function action({ request, context, params }: ActionFunctionArgs) {
  await checkAdminAuth(request, context);
  const storage = getStorage(context, request);
  const reader = await getComplexFactsReader(storage, params.id || "");
  if (!reader) throw new Response("Not found", { status: 404 });
  const form = await request.formData();
  const intent = form.get("intent");
  if (intent === "locale") {
    const locale = form.get("locale");
    if (locale !== "es" && locale !== "en") return json({ message: "Idioma no válido." }, { status: 400 });
    await updateComplexFactsReader({ storage, subscriberId: reader.id, locale });
    return json({ message: "Idioma actualizado." });
  }
  if (intent === "revoke-tracking") {
    // The admin can only withdraw the permission; granting is the reader's choice.
    await updateComplexFactsReader({ storage, subscriberId: reader.id, openTracking: "denied" });
    return json({ message: "Permiso de aperturas retirado y aperturas borradas." });
  }
  if (intent === "unsubscribe") {
    await unsubscribeComplexFactsReader({ storage, subscriberId: reader.id });
    return json({ message: "Baja registrada." });
  }
  return json({ message: "Acción no válida." }, { status: 400 });
}

const button =
  "px-3 py-2 rounded-lg border border-gray-300 dark:border-gray-700 text-sm disabled:opacity-50";

export default function ComplexFactsReader() {
  const { username, reader, history } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const busy = useNavigation().state !== "idle";

  return (
    <AdminLayout username={username || undefined}>
      <div className="p-6 lg:p-8 max-w-5xl">
        <p className="text-sm text-gray-500 mb-2">
          <Link className="underline" to="/admin/complex-facts/subscribers">Lectores</Link>
        </p>
        <h1 className="text-2xl font-bold text-gray-900 dark:text-white">{reader.maskedEmail}</h1>
        <details className="mt-1 text-sm text-gray-500">
          <summary className="cursor-pointer">Mostrar dirección completa</summary>
          <span className="select-all">{reader.email}</span>
        </details>
        {actionData?.message ? <p role="status" className="mt-3 text-sm">{actionData.message}</p> : null}

        <dl className="mt-6 grid grid-cols-2 sm:grid-cols-4 gap-4 text-sm">
          <div><dt className="text-gray-500">Estado</dt><dd>{reader.status}</dd></div>
          <div><dt className="text-gray-500">Idioma</dt><dd className="uppercase">{reader.locale}</dd></div>
          <div><dt className="text-gray-500">Aperturas</dt><dd>{reader.openTracking === "granted" ? "Con permiso" : "Sin permiso"}</dd></div>
          <div><dt className="text-gray-500">Origen</dt><dd>{reader.source}</dd></div>
          <div><dt className="text-gray-500">Alta</dt><dd>{reader.createdAt.slice(0, 10)}</dd></div>
          <div><dt className="text-gray-500">Confirmado</dt><dd>{reader.confirmedAt?.slice(0, 10) || "No"}</dd></div>
          <div><dt className="text-gray-500">Baja</dt><dd>{reader.unsubscribedAt?.slice(0, 10) || "No"}</dd></div>
          <div><dt className="text-gray-500">Permiso cambiado</dt><dd>{reader.openTrackingUpdatedAt?.slice(0, 10) || "Nunca"}</dd></div>
        </dl>

        <div className="mt-6 flex flex-wrap gap-3">
          <Form method="post" className="flex gap-2">
            <input type="hidden" name="intent" value="locale" />
            <select name="locale" defaultValue={reader.locale} aria-label="Idioma" className={button}>
              <option value="es">Español</option>
              <option value="en">English</option>
            </select>
            <button type="submit" disabled={busy} className={button}>Corregir idioma</button>
          </Form>
          {reader.openTracking === "granted" ? (
            <Form method="post">
              <input type="hidden" name="intent" value="revoke-tracking" />
              <button type="submit" disabled={busy} className={button}>Retirar permiso de aperturas</button>
            </Form>
          ) : null}
          {reader.status !== "unsubscribed" ? (
            <Form method="post" onSubmit={(event) => { if (!confirm("¿Dar de baja a este lector?")) event.preventDefault(); }}>
              <input type="hidden" name="intent" value="unsubscribe" />
              <button type="submit" disabled={busy} className={`${button} text-red-700`}>Dar de baja</button>
            </Form>
          ) : null}
        </div>

        <h2 className="mt-10 mb-3 text-lg font-semibold">Historial de envíos</h2>
        <div className="bg-white dark:bg-gray-950 rounded-xl border border-gray-200 dark:border-gray-800 overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-gray-200 dark:border-gray-800 text-left text-xs uppercase text-gray-500">
                <th className="px-4 py-3">Número</th>
                <th className="px-4 py-3">Idioma</th>
                <th className="px-4 py-3">Aceptado por SES</th>
                <th className="px-4 py-3">Apertura estimada</th>
              </tr>
            </thead>
            <tbody>
              {history.map((entry) => (
                <tr key={entry.campaignId} className="border-b last:border-0 border-gray-100 dark:border-gray-900">
                  <td className="px-4 py-3">
                    <Link className="underline" to={`/admin/complex-facts/campaigns/${entry.campaignId}`}>{entry.subject}</Link>
                  </td>
                  <td className="px-4 py-3 uppercase">{entry.locale}</td>
                  <td className="px-4 py-3">{entry.acceptedAt.slice(0, 16).replace("T", " ")}</td>
                  <td className="px-4 py-3">
                    {reader.openTracking !== "granted" || !entry.tracked
                      ? "No medido"
                      : entry.open
                        ? `${entry.open.firstOpenedAt.slice(0, 16).replace("T", " ")} · ${entry.open.openCount}×`
                        : "Sin apertura detectada"}
                  </td>
                </tr>
              ))}
              {history.length === 0 ? (
                <tr><td colSpan={4} className="px-4 py-6 text-center text-gray-500">Aún no ha recibido ningún número.</td></tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </div>
    </AdminLayout>
  );
}
