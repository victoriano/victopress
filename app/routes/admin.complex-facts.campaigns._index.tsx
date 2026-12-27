/**
 * Admin - Complex Facts sends (one record per issue and language, written
 * by the manual SES send process) and the open-measurement switch.
 */

import type { ActionFunctionArgs, LoaderFunctionArgs, MetaFunction } from "@remix-run/cloudflare";
import { json } from "@remix-run/cloudflare";
import { Form, Link, useLoaderData, useNavigation } from "@remix-run/react";
import { AdminLayout } from "~/components/AdminLayout";
import { getStorage } from "~/lib/content-engine";
import {
  complexFactsCampaignStats,
  listComplexFactsCampaigns,
} from "~/lib/complex-facts/campaigns.server";
import {
  getComplexFactsSettings,
  setComplexFactsOpenTracking,
} from "~/lib/complex-facts/settings.server";
import { checkAdminAuth, requireAdminUser } from "~/utils/admin-auth";

export const meta: MetaFunction = () => [
  { title: "Envíos · Complex Facts - Admin" },
  { name: "robots", content: "noindex, nofollow" },
];

export async function loader({ request, context }: LoaderFunctionArgs) {
  const username = await requireAdminUser(request, context);
  const storage = getStorage(context, request);
  const [settings, campaigns] = await Promise.all([
    getComplexFactsSettings(storage),
    listComplexFactsCampaigns(storage),
  ]);
  const rows = await Promise.all(campaigns.map(async (campaign) => ({
    id: campaign.id,
    issueSlug: campaign.issueSlug,
    locale: campaign.locale,
    label: campaign.label,
    subject: campaign.subject,
    status: campaign.status,
    createdAt: campaign.createdAt,
    sentAt: campaign.sentAt || null,
    openTracking: campaign.openTracking,
    stats: await complexFactsCampaignStats(storage, campaign),
  })));
  return json(
    { username, settings, rows },
    { headers: { "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex, nofollow" } },
  );
}

export async function action({ request, context }: ActionFunctionArgs) {
  await checkAdminAuth(request, context);
  const form = await request.formData();
  const enabled = form.get("openTracking") === "on";
  await setComplexFactsOpenTracking({ storage: getStorage(context, request), enabled });
  return json({ ok: true });
}

export function percent(value: number | null): string {
  return value === null ? "n/d" : `${Math.round(value * 1000) / 10}%`;
}

export default function ComplexFactsCampaigns() {
  const { username, settings, rows } = useLoaderData<typeof loader>();
  const busy = useNavigation().state !== "idle";
  const enabled = settings.openTracking.enabled;

  return (
    <AdminLayout username={username || undefined}>
      <div className="p-6 lg:p-8 max-w-6xl">
        <p className="text-sm text-gray-500 mb-2">
          <Link className="underline" to="/admin/complex-facts">Complex Facts</Link>
          {" · "}<Link className="underline" to="/admin/complex-facts/subscribers">Lectores</Link>
        </p>
        <h1 className="text-2xl font-bold text-gray-900 dark:text-white">Envíos de Complex Facts</h1>

        <section className="mt-6 bg-white dark:bg-gray-950 rounded-xl border border-gray-200 dark:border-gray-800 p-4 text-sm">
          <h2 className="font-semibold mb-2">Medición de aperturas: {enabled ? "activada" : "desactivada"}</h2>
          <ul className="list-disc pl-5 space-y-1 text-gray-600 dark:text-gray-400">
            <li>Solo se mide a lectores que dieron un permiso específico (casilla aparte, desmarcada por defecto). Pueden retirarlo desde su enlace de gestión y se borra lo medido.</li>
            <li>Es una estimación: Apple Mail y otros cargan la imagen sin abrir el correo (aperturas de más); quien bloquea imágenes no cuenta (aperturas de menos).</li>
            <li>La tasa se calcula sobre los lectores medidos en ese envío, no sobre todos los aceptados por SES.</li>
            <li>No hay seguimiento de clics. Los enlaces de los números van limpios.</li>
            <li>Al desactivar, no se generan píxeles nuevos ni se registran aperturas. Lo ya medido se conserva.</li>
          </ul>
          <Form method="post" className="mt-3 flex items-center gap-3">
            {enabled ? null : <input type="hidden" name="openTracking" value="on" />}
            <button type="submit" disabled={busy} className="px-4 py-2 rounded-lg bg-gray-900 text-white dark:bg-gray-100 dark:text-gray-900 font-medium disabled:opacity-50">
              {enabled ? "Desactivar medición" : "Activar medición"}
            </button>
            {settings.openTracking.updatedAt ? (
              <span className="text-gray-500">Último cambio {settings.openTracking.updatedAt.slice(0, 16).replace("T", " ")} UTC</span>
            ) : null}
          </Form>
        </section>

        <div className="mt-6 bg-white dark:bg-gray-950 rounded-xl border border-gray-200 dark:border-gray-800 overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-gray-200 dark:border-gray-800 text-left text-xs uppercase text-gray-500">
                <th className="px-4 py-3">Número</th>
                <th className="px-4 py-3">Idioma</th>
                <th className="px-4 py-3">Estado</th>
                <th className="px-4 py-3 text-right">Aceptados SES</th>
                <th className="px-4 py-3 text-right">Medidos</th>
                <th className="px-4 py-3 text-right">Únicas</th>
                <th className="px-4 py-3 text-right">Totales</th>
                <th className="px-4 py-3 text-right">Tasa</th>
                <th className="px-4 py-3">Enviado</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id} className="border-b last:border-0 border-gray-100 dark:border-gray-900">
                  <td className="px-4 py-3">
                    <Link className="underline" to={`/admin/complex-facts/campaigns/${row.id}`}>{row.subject}</Link>
                    <span className="block text-xs text-gray-500">{row.issueSlug}{row.label !== "main" ? ` · ${row.label}` : ""}</span>
                  </td>
                  <td className="px-4 py-3 uppercase">{row.locale}</td>
                  <td className="px-4 py-3">{row.status}</td>
                  <td className="px-4 py-3 text-right">{row.stats.accepted}</td>
                  <td className="px-4 py-3 text-right">{row.openTracking ? row.stats.tracked : "Off"}</td>
                  <td className="px-4 py-3 text-right">{row.stats.uniqueOpens}</td>
                  <td className="px-4 py-3 text-right">{row.stats.totalOpens}</td>
                  <td className="px-4 py-3 text-right">{percent(row.stats.uniqueOpenRate)}</td>
                  <td className="px-4 py-3 text-gray-500">{(row.sentAt || row.createdAt).slice(0, 10)}</td>
                </tr>
              ))}
              {rows.length === 0 ? (
                <tr><td colSpan={9} className="px-4 py-6 text-center text-gray-500">Aún no hay envíos registrados.</td></tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </div>
    </AdminLayout>
  );
}
