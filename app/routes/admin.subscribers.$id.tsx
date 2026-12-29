/**
 * One private contact card. The blog name and Facts preferences remain independent.
 */

import type { ActionFunctionArgs, LoaderFunctionArgs, MetaFunction } from "@remix-run/cloudflare";
import { json } from "@remix-run/cloudflare";
import { Form, Link, useActionData, useLoaderData, useNavigation } from "@remix-run/react";
import { AdminLayout } from "~/components/AdminLayout";
import { getStorage } from "~/lib/content-engine";
import { getNewsletterSubscriber, updateNewsletterSubscriberName } from "~/lib/newsletter/subscriber-store.server";
import { blogSubscriberDetails } from "~/lib/newsletter/directory.server";
import { complexFactsReaderHistory } from "~/lib/complex-facts/campaigns.server";
import {
  complexFactsReaderRow,
  getComplexFactsReader,
  unsubscribeComplexFactsReader,
  updateComplexFactsReader,
} from "~/lib/complex-facts/manage.server";
import { hasOpenTrackingConsent } from "~/lib/complex-facts/settings.server";
import { READER_HEADERS, READER_STATUS, readerDate } from "~/lib/complex-facts/reader-admin";
import { confirmationDetails, manualConfirmation } from "~/lib/newsletter/manual-confirmation.server";
import { confirmationLabel } from "~/lib/newsletter/confirmation";
import { requireAdminUser } from "~/utils/admin-auth";

export const headers = () => READER_HEADERS;

export const meta: MetaFunction = () => [
  { title: "Suscriptor · VictoPress" },
  { name: "robots", content: "noindex, nofollow" },
];

export async function loader({ request, context, params }: LoaderFunctionArgs) {
  const username = await requireAdminUser(request, context);
  if (!params.id || !/^[a-f0-9]{64}$/.test(params.id)) throw new Response("Not found", { status: 404, headers: READER_HEADERS });
  const storage = getStorage(context, request);
  const [reader, record] = await Promise.all([
    getComplexFactsReader(storage, params.id),
    getNewsletterSubscriber(storage, params.id),
  ]);
  if (!reader && !record) throw new Response("Not found", { status: 404, headers: READER_HEADERS });
  const [history, blog] = await Promise.all([
    reader ? complexFactsReaderHistory({
      storage,
      subscriberId: reader.id,
      includeOpens: hasOpenTrackingConsent(reader),
    }) : [],
    record ? blogSubscriberDetails(storage, record) : null,
  ]);
  return json(
    {
      username,
      blog,
      reader: reader ? {
        ...complexFactsReaderRow(reader),
        ...await confirmationDetails(reader),
        confirmation: confirmationLabel(reader, "facts"),
        openTrackingUpdatedAt: reader.openTrackingUpdatedAt || null,
        localeUpdatedAt: reader.localeUpdatedAt || null,
      } : null,
      history: history.filter((entry) => !reader?.lastRemovalAt || entry.acceptedAt > reader.lastRemovalAt),
    },
    { headers: READER_HEADERS },
  );
}

export async function action({ request, context, params }: ActionFunctionArgs) {
  const actor = await requireAdminUser(request, context);
  if (request.method !== "POST" || request.headers.get("Origin") !== new URL(request.url).origin) {
    throw new Response("Forbidden", { status: 403, headers: READER_HEADERS });
  }
  if (!params.id || !/^[a-f0-9]{64}$/.test(params.id)) throw new Response("Not found", { status: 404, headers: READER_HEADERS });
  const storage = getStorage(context, request);
  const form = await request.formData();
  const intent = form.get("intent");
  if (intent === "confirm-manually") {
    const { message, status } = await manualConfirmation(storage, params.id, actor, form);
    return json({ message }, { status, headers: READER_HEADERS });
  }
  if (intent === "update-subscriber-name") {
    const name = form.get("name");
    if (typeof name !== "string" || name.trim().length > 200) {
      return json({ message: "El nombre admite hasta 200 caracteres." }, { status: 400, headers: READER_HEADERS });
    }
    const saved = await updateNewsletterSubscriberName({ storage, id: params.id, name });
    if (!saved) throw new Response("Not found", { status: 404, headers: READER_HEADERS });
    return json({ message: "Nombre del blog guardado." }, { headers: READER_HEADERS });
  }
  const reader = await getComplexFactsReader(storage, params.id);
  if (!reader) throw new Response("Not found", { status: 404, headers: READER_HEADERS });
  if (intent === "locale") {
    const locale = form.get("locale");
    if (locale !== "es" && locale !== "en") return json({ message: "Idioma no válido." }, { status: 400, headers: READER_HEADERS });
    await updateComplexFactsReader({ storage, subscriberId: reader.id, locale });
    return json({ message: "Idioma actualizado." }, { headers: READER_HEADERS });
  }
  if (intent === "revoke-tracking") {
    // The admin can only withdraw the permission; granting is the reader's choice.
    await updateComplexFactsReader({ storage, subscriberId: reader.id, openTracking: "denied" });
    return json({ message: "Permiso de aperturas retirado y aperturas borradas." }, { headers: READER_HEADERS });
  }
  if (intent === "unsubscribe") {
    await unsubscribeComplexFactsReader({ storage, subscriberId: reader.id });
    return json({ message: "Baja registrada." }, { headers: READER_HEADERS });
  }
  return json({ message: "Acción no válida." }, { status: 400, headers: READER_HEADERS });
}

const button =
  "px-3 py-2 rounded-lg border border-gray-300 dark:border-gray-700 text-sm disabled:opacity-50";

function Confirmation({ row, list, busy }: {
  row: { revision: string; status: string; confirmation: string; manualHistory: {at: string; actor: string}[] };
  list: "blog" | "facts"; busy: boolean;
}) {
  const title = list === "blog" ? "Blog personal" : "Complex Facts";
  return <div className="mt-4 rounded-xl border border-gray-200 dark:border-gray-700 p-4 text-sm">
    {row.status === "pending" ? (
      <Form method="post" key={row.revision} className="space-y-3">
        <input type="hidden" name="intent" value="confirm-manually" />
        <input type="hidden" name="list" value={list} />
        <input type="hidden" name="revision" value={list + "." + row.revision} />
        <p className="font-semibold">Confirmar manualmente · {title}</p>
        <p>Se guardarán tu usuario y la fecha. Solo se activará esta lista. No se enviará ningún correo.</p>
        <label className="flex items-start gap-2">
          <input type="checkbox" className="mt-0.5 h-4 w-4 shrink-0" name="requested" value="yes" required />
          El lector me ha pedido directamente que confirme su suscripción a {title}.
        </label>
        <button type="submit" className={button} disabled={busy}>Confirmar manualmente en {title}</button>
      </Form>
    ) : <p>Confirmación · <strong>{row.confirmation}</strong></p>}
    {row.manualHistory.length > 0 && <div className="mt-3 [overflow-wrap:anywhere]">
      <h3 className="font-semibold">Historial de confirmaciones manuales</h3>
      {row.manualHistory.map(({at, actor}) => <p key={at}>
        {actor} · <time dateTime={at}>{new Intl.DateTimeFormat("es-ES", {
          timeZone: "Europe/Madrid", dateStyle: "medium", timeStyle: "medium",
        }).format(new Date(at))}</time> (Madrid) · Petición directa del lector
      </p>)}
    </div>}
  </div>;
}

export default function Subscriber() {
  const { username, reader, history, blog } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const busy = useNavigation().state !== "idle";

  return (
    <AdminLayout username={username || undefined}>
      <div className="px-4 py-6 sm:px-6 lg:p-8 max-w-5xl">
        <p className="text-sm text-gray-500 mb-2">
          <Link className="underline dark:text-gray-300" to="/admin/subscribers">Suscriptores</Link>
        </p>
        <h1 className="text-xl sm:text-2xl font-bold text-gray-900 dark:text-white select-all [overflow-wrap:anywhere]">{reader?.email || blog?.email}</h1>
        {actionData?.message ? <p role="status" className="mt-3 text-sm">{actionData.message}</p> : null}

        {blog && (
          <section className="mt-6 border-t border-gray-200 pt-5 dark:border-gray-700">
            <h2 className="text-lg font-semibold">Blog personal</h2>
            <dl className="mt-4 grid grid-cols-2 gap-4 text-sm sm:grid-cols-4 [overflow-wrap:anywhere] [&_dt]:text-gray-500 dark:[&_dt]:text-gray-400">
              <div><dt>Estado</dt><dd>{READER_STATUS[blog.status]}</dd></div>
              <div><dt>Idioma</dt><dd className="uppercase">{blog.locale}</dd></div>
              <div><dt>Origen</dt><dd>{blog.source}</dd></div>
              <div><dt>Alta</dt><dd>{readerDate(blog.createdAt)}</dd></div>
              <div><dt>Confirmado</dt><dd>{readerDate(blog.confirmedAt, "No")}</dd></div>
              <div><dt>Baja</dt><dd>{blog.status === "unsubscribed" ? readerDate(blog.unsubscribedAt) : "No"}</dd></div>
              <div><dt>Aperturas estimadas</dt><dd>{blog.opens} en VictoPress · {blog.importedOpens} importadas</dd></div>
              <div><dt>Última interacción</dt><dd>{readerDate(blog.last, "Sin datos")}</dd></div>
              <div><dt>Clics importados</dt><dd>{blog.clicks}</dd></div>
              <div><dt>Visitas importadas</dt><dd>{blog.views}</dd></div>
            </dl>
            <Confirmation row={blog} list="blog" busy={busy} />
            <Form method="post" className="mt-5 flex flex-wrap items-end gap-2">
              <input type="hidden" name="intent" value="update-subscriber-name" />
              <label className="min-w-0 text-sm">Nombre en el blog
                <input name="name" key={blog.id + blog.name} maxLength={200} defaultValue={blog.name}
                  className="mt-1 block w-full rounded-lg border border-gray-300 bg-transparent px-3 py-2 dark:border-gray-700" />
              </label>
              <button type="submit" disabled={busy} className={button}>Guardar nombre</button>
            </Form>
          </section>
        )}
        {reader && <section className="mt-6 border-t border-gray-200 pt-5 dark:border-gray-700">
        <h2 className="text-lg font-semibold">Complex Facts</h2>
        <dl className="mt-4 grid grid-cols-2 sm:grid-cols-4 gap-4 text-sm [overflow-wrap:anywhere] dark:[&_dt]:text-gray-400">
          <div><dt className="text-gray-500">Estado</dt><dd>{READER_STATUS[reader.status]}</dd></div>
          <div><dt className="text-gray-500">Idioma</dt><dd className="uppercase">{reader.locale}</dd></div>
          <div><dt className="text-gray-500">¿Permite medir aperturas?</dt><dd>{reader.openTracking === "granted" ? "Sí" : "No"}</dd></div>
          <div><dt className="text-gray-500">Origen</dt><dd>{reader.source}</dd></div>
          <div><dt className="text-gray-500">Alta</dt><dd>{readerDate(reader.createdAt)}</dd></div>
          <div><dt className="text-gray-500">Confirmado</dt><dd>{readerDate(reader.confirmedAt, "No")}</dd></div>
          <div><dt className="text-gray-500">Baja</dt><dd>{reader.status === "unsubscribed" ? readerDate(reader.unsubscribedAt) : "No"}</dd></div>
          <div><dt className="text-gray-500">Permiso cambiado</dt><dd>{readerDate(reader.openTrackingUpdatedAt, "Nunca")}</dd></div>
        </dl>

        <Confirmation row={reader} list="facts" busy={busy} />
        <div className="mt-6 flex flex-wrap gap-3">
          <Form method="post" className="flex gap-2">
            <input type="hidden" name="intent" value="locale" />
            <select name="locale" defaultValue={reader.locale} aria-label="Idioma" className={`${button} bg-white dark:bg-gray-900`}>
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
            <Form method="post" onSubmit={(event) => { if (!confirm("¿Dar de baja a este lector de Complex Facts?")) event.preventDefault(); }}>
              <input type="hidden" name="intent" value="unsubscribe" />
              <button type="submit" disabled={busy} className={`${button} text-red-700 dark:text-red-300`}>Dar de baja</button>
            </Form>
          ) : null}
        </div>

        <h2 className="mt-10 mb-3 text-lg font-semibold">Historial de envíos</h2>
        <div className="bg-white dark:bg-gray-950 rounded-xl border border-gray-200 dark:border-gray-800 overflow-x-auto">
          <table className="w-full text-sm max-sm:[&_th]:px-1.5 max-sm:[&_td]:px-1.5">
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
        </section>}
      </div>
    </AdminLayout>
  );
}
