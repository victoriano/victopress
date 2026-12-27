/** Admin - one Complex Facts send: SES acceptance, estimated opens, dates. */

import type { LoaderFunctionArgs, MetaFunction } from "@remix-run/cloudflare";
import { json } from "@remix-run/cloudflare";
import { Link, useLoaderData } from "@remix-run/react";
import { AdminLayout } from "~/components/AdminLayout";
import { getStorage } from "~/lib/content-engine";
import {
  complexFactsCampaignStats,
  getComplexFactsCampaign,
} from "~/lib/complex-facts/campaigns.server";
import { requireAdminUser } from "~/utils/admin-auth";

export const meta: MetaFunction = () => [
  { title: "Envío · Complex Facts - Admin" },
  { name: "robots", content: "noindex, nofollow" },
];

export async function loader({ request, context, params }: LoaderFunctionArgs) {
  const username = await requireAdminUser(request, context);
  const storage = getStorage(context, request);
  const campaign = await getComplexFactsCampaign(storage, params.id || "");
  if (!campaign) throw new Response("Not found", { status: 404 });
  const stats = await complexFactsCampaignStats(storage, campaign);
  const byDay = new Map<string, number>();
  for (const entry of campaign.accepted) {
    const day = entry.acceptedAt.slice(0, 10);
    byDay.set(day, (byDay.get(day) || 0) + 1);
  }
  return json(
    {
      username,
      campaign: {
        id: campaign.id,
        issueSlug: campaign.issueSlug,
        locale: campaign.locale,
        label: campaign.label,
        subject: campaign.subject,
        status: campaign.status,
        openTracking: campaign.openTracking,
        createdAt: campaign.createdAt,
        sentAt: campaign.sentAt || null,
        failedCount: campaign.failedCount ?? null,
      },
      stats,
      acceptedByDay: [...byDay.entries()].sort(([left], [right]) => left.localeCompare(right)),
    },
    { headers: { "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex, nofollow" } },
  );
}

function when(value: string | null): string {
  return value ? `${value.slice(0, 16).replace("T", " ")} UTC` : "n/d";
}

export default function ComplexFactsCampaign() {
  const { username, campaign, stats, acceptedByDay } = useLoaderData<typeof loader>();
  const rate = stats.uniqueOpenRate === null ? "n/d" : `${Math.round(stats.uniqueOpenRate * 1000) / 10}%`;
  const perReader = stats.uniqueOpens ? (stats.totalOpens / stats.uniqueOpens).toFixed(1) : "n/d";
  const items: Array<[string, string | number]> = [
    ["Aceptados por SES", stats.accepted],
    ["Rechazados", campaign.failedCount ?? "n/d"],
    ["Medidos (con permiso)", campaign.openTracking ? stats.tracked : "Medición desactivada"],
    ["Aperturas únicas estimadas", stats.uniqueOpens],
    ["Aperturas totales estimadas", stats.totalOpens],
    ["Tasa de apertura única", rate],
    ["Aperturas por lector que abrió", perReader],
    ["Creado", when(campaign.createdAt)],
    ["Enviado", when(campaign.sentAt)],
    ["Primer aceptado", when(stats.firstAcceptedAt)],
    ["Último aceptado", when(stats.lastAcceptedAt)],
    ["Primera apertura", when(stats.firstOpenAt)],
    ["Última apertura", when(stats.lastOpenAt)],
  ];

  return (
    <AdminLayout username={username || undefined}>
      <div className="p-6 lg:p-8 max-w-4xl">
        <p className="text-sm text-gray-500 mb-2">
          <Link className="underline" to="/admin/complex-facts/campaigns">Envíos</Link>
        </p>
        <h1 className="text-2xl font-bold text-gray-900 dark:text-white">{campaign.subject}</h1>
        <p className="text-sm text-gray-500 mt-1">
          {campaign.issueSlug} · {campaign.locale.toUpperCase()} · {campaign.status}
          {campaign.label !== "main" ? ` · ${campaign.label}` : ""}
        </p>
        <dl className="mt-6 grid grid-cols-1 sm:grid-cols-2 gap-x-8 gap-y-3 text-sm">
          {items.map(([label, value]) => (
            <div key={label} className="flex justify-between border-b border-gray-100 dark:border-gray-900 py-1">
              <dt className="text-gray-500">{label}</dt><dd>{value}</dd>
            </div>
          ))}
        </dl>
        {acceptedByDay.length ? (
          <>
            <h2 className="mt-8 mb-2 font-semibold">Aceptados por día</h2>
            <ul className="text-sm">
              {acceptedByDay.map(([day, count]) => <li key={day}>{day}: {count}</li>)}
            </ul>
          </>
        ) : null}
        <p className="mt-8 text-xs text-gray-500">
          Estimación: solo cuenta a lectores con permiso; Apple Mail y otros cargan imágenes sin abrir y quien bloquea imágenes no cuenta. Sin seguimiento de clics.
        </p>
      </div>
    </AdminLayout>
  );
}
