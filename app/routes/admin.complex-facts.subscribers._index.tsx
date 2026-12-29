/**
 * Admin - Complex Facts readers (separate list, never the blog list)
 *
 * GET /admin/complex-facts/subscribers?q=&status=&locale=&tracking=&page=
 * Full addresses are only returned after the admin check.
 */

import type { LoaderFunctionArgs, MetaFunction } from "@remix-run/cloudflare";
import { json } from "@remix-run/cloudflare";
import { Form, Link, useLoaderData } from "@remix-run/react";
import { AdminLayout } from "~/components/AdminLayout";
import { getStorage } from "~/lib/content-engine";
import { searchComplexFactsReaders } from "~/lib/complex-facts/manage.server";
import { READER_HEADERS, READER_STATUS, readerDate } from "~/lib/complex-facts/reader-admin";
import { complexFactsSubscriberStats } from "~/lib/complex-facts/subscribers.server";
import { requireAdminUser } from "~/utils/admin-auth";

export const meta: MetaFunction = () => [
  { title: "Lectores · Complex Facts - Admin" },
  { name: "robots", content: "noindex, nofollow" },
];

export const headers = () => READER_HEADERS;

const STATUSES = ["pending", "active", "unsubscribed"] as const;

function pick<T extends string>(value: string | null, allowed: readonly T[]): T | "" {
  return value && (allowed as readonly string[]).includes(value) ? value as T : "";
}

export async function loader({ request, context }: LoaderFunctionArgs) {
  const username = await requireAdminUser(request, context);
  const url = new URL(request.url);
  const filters = {
    q: (url.searchParams.get("q") || "").slice(0, 200),
    status: pick(url.searchParams.get("status"), STATUSES),
    locale: pick(url.searchParams.get("locale"), ["es", "en"] as const),
    tracking: pick(url.searchParams.get("tracking"), ["granted", "denied"] as const),
    page: Number(url.searchParams.get("page") || "1") || 1,
  };
  const storage = getStorage(context, request);
  const [result, stats] = await Promise.all([
    searchComplexFactsReaders({
      storage,
      query: filters.q,
      status: filters.status,
      locale: filters.locale,
      openTracking: filters.tracking,
      page: filters.page,
    }),
    complexFactsSubscriberStats(storage),
  ]);
  return json(
    { username, filters, result, stats },
    { headers: READER_HEADERS },
  );
}

const input =
  "rounded-lg border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 py-2 text-sm";

export default function ComplexFactsReaders() {
  const { username, filters, result, stats } = useLoaderData<typeof loader>();
  const pageLink = (page: number) => {
    const params = new URLSearchParams();
    if (filters.q) params.set("q", filters.q);
    if (filters.status) params.set("status", filters.status);
    if (filters.locale) params.set("locale", filters.locale);
    if (filters.tracking) params.set("tracking", filters.tracking);
    params.set("page", String(page));
    return `?${params.toString()}`;
  };

  return (
    <AdminLayout username={username || undefined}>
      <div className="px-4 py-6 sm:px-6 lg:p-8 max-w-7xl">
        <p className="text-sm text-gray-500 mb-2">
          <Link className="underline" to="/admin/complex-facts">Complex Facts</Link>
          {" · "}<Link className="underline" to="/admin/complex-facts/campaigns">Envíos</Link>
        </p>
        <h1 className="text-2xl font-bold text-gray-900 dark:text-white">Lectores de Complex Facts</h1>
        <p className="mt-2 text-sm text-gray-600 dark:text-gray-400">
          Lista propia, separada del blog. {stats.active} {stats.active === 1 ? "activo" : "activos"} ({stats.activeByLocale.es} ES · {stats.activeByLocale.en} EN)
          {" · "}{stats.pending} {stats.pending === 1 ? "pendiente" : "pendientes"}{" · "}{stats.unsubscribed} {stats.unsubscribed === 1 ? "baja" : "bajas"}
        </p>

        <Form method="get" className="mt-6 mb-4 flex flex-wrap gap-2 items-end">
          <input name="q" defaultValue={filters.q} aria-label="Buscar correo o nombre" placeholder="Buscar correo o nombre" className={`${input} w-full sm:w-64`} />
          <select name="status" defaultValue={filters.status} className={input} aria-label="Estado">
            <option value="">Todos los estados</option>
            {STATUSES.map((status) => <option key={status} value={status}>{READER_STATUS[status]}</option>)}
          </select>
          <select name="locale" defaultValue={filters.locale} className={input} aria-label="Idioma">
            <option value="">Todos los idiomas</option>
            <option value="es">Español</option>
            <option value="en">English</option>
          </select>
          <select name="tracking" defaultValue={filters.tracking} className={input} aria-label="Permiso para medir aperturas">
            <option value="">Permiso para medir aperturas</option>
            <option value="granted">Con permiso</option>
            <option value="denied">Sin permiso</option>
          </select>
          <button type="submit" className="px-4 py-2 rounded-lg bg-gray-900 text-white dark:bg-gray-100 dark:text-gray-900 text-sm font-medium">
            Filtrar
          </button>
        </Form>

        <p className="text-sm text-gray-600 dark:text-gray-400 mb-2">{result.total} {result.total === 1 ? "resultado" : "resultados"} · página {result.page} de {result.pages}</p>
        <div className="bg-white dark:bg-gray-950 rounded-xl border border-gray-200 dark:border-gray-800 overflow-x-auto">
          <table className="w-full text-sm" aria-label="Lectores de Complex Facts">
            <thead>
              <tr className="border-b border-gray-200 dark:border-gray-800 text-left text-xs uppercase text-gray-600 dark:text-gray-400">
                <th scope="col" className="px-3 py-3">Correo</th>
                <th scope="col" className="px-3 py-3">Estado</th>
                <th scope="col" className="px-3 py-3 hidden sm:table-cell">Idioma</th>
                <th scope="col" className="px-3 py-3 hidden md:table-cell">¿Permite medir aperturas?</th>
                <th scope="col" className="px-3 py-3 hidden md:table-cell">Alta</th>
                <th scope="col" className="px-3 py-3 hidden md:table-cell">Baja</th>
                <th scope="col" className="px-3 py-3 hidden xl:table-cell">Origen</th>
              </tr>
            </thead>
            <tbody>
              {result.rows.map((row) => (
                <tr key={row.id} className="border-b last:border-0 border-gray-100 dark:border-gray-900">
                  <td className="px-3 py-3 [overflow-wrap:anywhere]">
                    <Link className="underline underline-offset-2" to={`/admin/complex-facts/subscribers/${row.id}`}>{row.email}</Link>
                    {row.name ? <span className="block text-gray-600 dark:text-gray-400">{row.name}</span> : null}
                    <div className="mt-1 text-xs leading-5 text-gray-600 dark:text-gray-400 md:hidden">
                      <span className="inline-block mr-3">Alta {readerDate(row.createdAt, "sin fecha")}</span>{" "}
                      {row.status === "unsubscribed" && <span className="inline-block">Baja {readerDate(row.unsubscribedAt, "sin fecha")}</span>}
                      <span className="block">¿Permite medir aperturas? {row.openTracking === "granted" ? "Sí" : "No"}</span>
                    </div>
                  </td>
                  <td className="px-3 py-3 align-top md:align-middle">{READER_STATUS[row.status]}
                    <span className="block sm:hidden uppercase text-xs mt-1 text-gray-600 dark:text-gray-400">{row.locale}</span>
                  </td>
                  <td className="px-3 py-3 hidden sm:table-cell uppercase">{row.locale}</td>
                  <td className="px-3 py-3 hidden md:table-cell">{row.openTracking === "granted" ? "Sí" : "No"}</td>
                  <td className="px-3 py-3 hidden md:table-cell tabular-nums whitespace-nowrap text-gray-600 dark:text-gray-400">{readerDate(row.createdAt)}</td>
                  <td className="px-3 py-3 hidden md:table-cell tabular-nums whitespace-nowrap">{row.status === "unsubscribed" ? readerDate(row.unsubscribedAt) : null}</td>
                  <td className="px-3 py-3 hidden xl:table-cell [overflow-wrap:anywhere] text-gray-600 dark:text-gray-400">{row.source}</td>
                </tr>
              ))}
              {result.rows.length === 0 ? (
                <tr><td colSpan={7} className="px-4 py-6 text-center text-gray-500">Sin resultados.</td></tr>
              ) : null}
            </tbody>
          </table>
        </div>
        <nav className="mt-4 flex gap-4 text-sm" aria-label="Paginación">
          {result.page > 1 ? <Link className="underline" to={pageLink(result.page - 1)}>Anterior</Link> : null}
          {result.page < result.pages ? <Link className="underline" to={pageLink(result.page + 1)}>Siguiente</Link> : null}
        </nav>
      </div>
    </AdminLayout>
  );
}
