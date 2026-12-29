import type { ActionFunctionArgs, LoaderFunctionArgs, MetaFunction } from "@remix-run/cloudflare";
import { json } from "@remix-run/cloudflare";
import { Form, Link, useActionData, useLoaderData, useNavigation } from "@remix-run/react";
import { useState } from "react";
import { AdminLayout } from "~/components/AdminLayout";
import { methods } from "~/lib/newsletter/confirmation";
import { SubscriberTable } from "~/components/SubscriberTable";
import { READER_HEADERS } from "~/lib/complex-facts/reader-admin";
import { getStorage } from "~/lib/content-engine";
import { directoryFilters, removalSelection, subscriberDirectory } from "~/lib/newsletter/directory.server";
import { removeNewsletterSubscribers } from "~/lib/newsletter/subscriber-store.server";
import { requireAdminUser } from "~/utils/admin-auth";

export const meta: MetaFunction = () => [
  { title: "Suscriptores · VictoPress" },
  { name: "robots", content: "noindex, nofollow" },
];

export const headers = () => READER_HEADERS;

export async function loader({ request, context }: LoaderFunctionArgs) {
  const username = await requireAdminUser(request, context);
  const filters = directoryFilters(new URL(request.url).searchParams);
  const data = await subscriberDirectory(getStorage(context, request), filters);
  return json({ username, filters, ...data }, { headers: READER_HEADERS });
}

function result(message: string, status = 200) {
  return json({ ok: status === 200, message }, { status, headers: READER_HEADERS });
}

export async function action({ request, context }: ActionFunctionArgs) {
  await requireAdminUser(request, context);
  if (request.method !== "POST") return result("Método no admitido.", 405);
  if (request.headers.get("Origin") !== new URL(request.url).origin) {
    return result("Abre el panel de VictoPress para eliminar suscripciones.", 403);
  }
  if (Number(request.headers.get("Content-Length")) > 32_768) {
    return result("Selecciona solo los correos de esta página.", 413);
  }
  const form = await request.formData().catch(() => null);
  const targets = form && removalSelection(form, getStorage(context, request));
  if (!targets) return result("Revisa la selección y confirma qué suscripciones quieres eliminar.", 400);
  try {
    const { stale, removed } = await removeNewsletterSubscribers(targets);
    if (stale) return result("La selección ha cambiado. No se ha eliminado nada. Revisa la lista actualizada.", 409);
    if (removed !== targets.length) {
      return result(`Se ha podido confirmar la eliminación de ${removed} de ${targets.length} suscripciones. Revisa la lista antes de continuar.`, 409);
    }
    const addresses = new Set(targets.map((target) => target.id)).size;
    return result(`${removed === 1 ? "Se ha eliminado 1 suscripción" : "Se han eliminado " + removed + " suscripciones"} de ${addresses === 1 ? "una dirección" : addresses + " direcciones"}.`);
  } catch {
    return result("No se ha podido comprobar el resultado. Actualiza la lista antes de volver a intentarlo.", 503);
  }
}

const field = "h-10 min-w-0 w-full rounded-lg border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-sm text-gray-800 dark:text-gray-100 focus:ring-2 focus:ring-blue-500";
const label = "block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1.5";
const link = "text-sm font-medium underline underline-offset-4 decoration-gray-300 dark:decoration-gray-600 hover:decoration-current";
type Filters = ReturnType<typeof directoryFilters>;

function DirectoryFilters({ filters }: { filters: Filters }) {
  const [list, setList] = useState(filters.list);
  const hasFilters = Boolean(filters.q || filters.list || filters.locale || filters.status || filters.tracking || filters.method);
  const [expanded, setExpanded] = useState(hasFilters);
  return (
    <>
    <button type="button" className="mt-4 flex min-h-10 items-center gap-2 rounded-lg border border-gray-300 px-3 text-sm font-medium dark:border-gray-700 sm:hidden"
      aria-expanded={expanded} aria-controls="directory-filters" onClick={() => setExpanded(!expanded)}>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
        <path d="M3 6h18M6 12h12m-9 6h6" />
      </svg>{expanded ? "Ocultar filtros" : "Buscar y filtrar"}
    </button>
    <Form method="get" action="/admin/subscribers" role="search"
      id="directory-filters"
      className={`mt-4 ${expanded ? "grid" : "hidden"} grid-cols-2 items-end gap-3 sm:mt-6 sm:grid sm:grid-cols-3 xl:grid-cols-[minmax(11rem,2fr)_1.2fr_1fr_0.85fr_1.2fr_1.2fr_auto]`}>
      <label className="col-span-2 min-w-0 sm:col-span-1">
        <span className={label}>Buscar</span>
        <span className="relative block">
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="absolute left-3 top-3 text-gray-500" aria-hidden="true">
            <circle cx="10.5" cy="10.5" r="7" /><path d="m16 16 5 5" />
          </svg>
          <input type="search" name="q" defaultValue={filters.q} maxLength={254} aria-label="Buscar correo o nombre"
            placeholder="Correo o nombre" className={`${field} pl-9`} />
        </span>
      </label>
      <label className="min-w-0">
        <span className={label}>Newsletter</span>
        <select name="list" className={field} value={list} onChange={(e) => setList(e.target.value as Filters["list"])}>
          <option value="">Todas</option>
          <option value="facts">Complex Facts</option>
          <option value="blog">Blog personal</option>
          <option value="both">Ambas activas</option>
        </select>
      </label>
      <label className="min-w-0">
        <span className={label}>Estado</span>
        <select name="status" key={list === "both" ? "both" : "single"} disabled={list === "both"}
          className={field} defaultValue={list === "both" ? "active" : filters.status}>
          <option value="">Todos</option>
          <option value="active">Activo</option>
          <option value="pending">Pendiente</option>
          <option value="unsubscribed">Baja</option>
        </select>
      </label>
      <label className="min-w-0">
        <span className={label}>Idioma</span>
        <select name="locale" className={field} defaultValue={filters.locale}>
          <option value="">Todos</option>
          <option value="es">Español</option>
          <option value="en">Inglés</option>
        </select>
      </label>
      <label className="min-w-0">
        <span className={label}>Aperturas de Facts</span>
        <select name="tracking" key={list === "blog" ? "blog" : "facts"} className={field} disabled={list === "blog"}
          defaultValue={list === "blog" ? "" : filters.tracking}>
          <option value="">Todos</option>
          <option value="granted">Con permiso</option>
          <option value="denied">Sin permiso</option>
        </select>
      </label>
      <label className="min-w-0">
        <span className={label}>Confirmación</span>
        <select name="method" className={field} defaultValue={filters.method}>
          <option value="">Todas</option>
          {Object.entries(methods).map(([key, text]) => <option key={key} value={key}>{text}</option>)}
        </select>
      </label>
      <div className="col-span-2 flex items-center gap-3 sm:col-span-1">
        <button type="submit" className="h-10 grow rounded-lg bg-gray-900 px-4 text-sm font-semibold text-white dark:bg-gray-100 dark:text-gray-900">Filtrar</button>
        {hasFilters && <Link className={link} to="/admin/subscribers">Limpiar</Link>}
      </div>
    </Form>
    </>
  );
}

export default function Subscribers() {
  const { username, filters, stats, result } = useLoaderData<typeof loader>();
  const outcome = useActionData<typeof action>();
  const busy = useNavigation().state !== "idle";
  function pageLink(page: number) {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries({ ...filters, page })) {
      if (v !== "") params.set(k, String(v));
    }
    return `/admin/subscribers?${params}`;
  }
  const key = JSON.stringify(filters);
  return (
    <AdminLayout username={username || undefined}>
      <div className="mx-auto max-w-[1550px] px-4 py-6 text-gray-900 sm:p-6 lg:p-8 dark:text-gray-100">
        <header className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="text-2xl font-bold tracking-tight">Suscriptores</h1>
          <nav className="flex flex-wrap items-center gap-3" aria-label="Envíos">
            <Link to="/admin/complex-facts/campaigns" className={link}>Envíos de Complex Facts</Link>
            <Link to="/admin/newsletter" className={link}>Envíos del blog</Link>
          </nav>
        </header>
        <details className="mt-2 text-sm leading-6 text-gray-600 dark:text-gray-400">
          <summary className="w-fit cursor-pointer">
            <strong className="text-gray-900 dark:text-gray-100">{stats.active} {stats.active === 1 ? "correo activo" : "correos activos"}</strong>
            {" · "}{stats.facts.active} en Complex Facts{" · "}{stats.blog.active} en el blog{" · "}{stats.both} en ambas
          </summary>
          <div className="mt-3 grid grid-cols-1 gap-3 border-l-2 border-gray-300 pl-4 sm:grid-cols-2 dark:border-gray-700">
            {(["facts", "blog"] as const).map((list) => {
              const info = stats[list];
              return <section key={list}>
                <h2 className="font-semibold text-gray-900 dark:text-gray-100">{list === "facts" ? "Complex Facts" : "Blog personal"}</h2>
                <p>{info.active} {info.active === 1 ? "activo" : "activos"} ({info.activeByLocale.es} ES · {info.activeByLocale.en} EN)
                  {" · "}{info.pending} {info.pending === 1 ? "pendiente" : "pendientes"}{" · "}{info.unsubscribed} {info.unsubscribed === 1 ? "baja" : "bajas"}</p>
              </section>;
            })}
          </div>
        </details>
        <DirectoryFilters key={key} filters={filters} />
        {outcome && <p role={outcome.ok ? "status" : "alert"} className={`mt-4 rounded-lg border p-3 text-sm ${outcome.ok
          ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-800 dark:text-emerald-200"
          : "border-red-500/30 bg-red-500/10 text-red-800 dark:text-red-200"}`}>{outcome.message}</p>}
        <SubscriberTable key={key + JSON.stringify(result.rows.map((row) => row.memberships.map((m) => m.revision)))}
          result={result} pageLink={pageLink} busy={busy} />
      </div>
    </AdminLayout>
  );
}
