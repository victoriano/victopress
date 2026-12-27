/**
 * Admin - Complex Facts issues
 *
 * GET  /admin/complex-facts  list of issues (drafts included, admin only)
 * POST /admin/complex-facts  create a new draft issue
 */

import type { ActionFunctionArgs, LoaderFunctionArgs, MetaFunction } from "@remix-run/cloudflare";
import { json, redirect } from "@remix-run/cloudflare";
import { Form, Link, useActionData, useLoaderData, useNavigation } from "@remix-run/react";
import { AdminLayout } from "~/components/AdminLayout";
import { getIssueStorage } from "~/lib/complex-facts/asset-storage.server";
import { COMPLEX_FACTS_PUBLIC_URL } from "~/lib/complex-facts/config";
import {
  listComplexFactsIssues,
  saveComplexFactsIssue,
} from "~/lib/complex-facts/editor.server";
import { complexFactsSubscriberStats } from "~/lib/complex-facts/subscribers.server";
import { ComplexFactsIssueError } from "~/lib/complex-facts/issue-import";
import { checkAdminAuth, requireAdminUser } from "~/utils/admin-auth";

export const meta: MetaFunction = () => [
  { title: "Complex Facts - Admin" },
  { name: "robots", content: "noindex, nofollow" },
];

export async function loader({ request, context }: LoaderFunctionArgs) {
  const username = await requireAdminUser(request, context);
  const storage = getIssueStorage(context, request);
  const [issues, subscribers] = await Promise.all([
    listComplexFactsIssues(storage),
    complexFactsSubscriberStats(storage),
  ]);
  return json(
    { username, issues, subscribers, publicUrl: COMPLEX_FACTS_PUBLIC_URL },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}

function text(formData: FormData, key: string): string {
  const value = formData.get(key);
  return typeof value === "string" ? value : "";
}

export async function action({ request, context }: ActionFunctionArgs) {
  await checkAdminAuth(request, context);
  const formData = await request.formData();
  const slug = text(formData, "slug").trim();
  try {
    await saveComplexFactsIssue(getIssueStorage(context, request), {
      slug,
      date: text(formData, "date").trim(),
      create: true,
      editions: {
        es: { title: text(formData, "title"), description: "", content: "" },
      },
    });
  } catch (error) {
    if (error instanceof ComplexFactsIssueError) {
      return json({ error: error.message }, { status: 400 });
    }
    throw error;
  }
  return redirect(`/admin/complex-facts/${slug}`);
}

const input =
  "w-full rounded-lg border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 py-2 text-sm";

export default function AdminComplexFacts() {
  const { username, issues, subscribers, publicUrl } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const today = new Date().toISOString().slice(0, 10);

  return (
    <AdminLayout username={username || undefined}>
      <div className="p-6 lg:p-8 max-w-5xl">
        <div className="mb-8">
          <h1 className="text-2xl font-bold text-gray-900 dark:text-white">Complex Facts</h1>
          <p className="text-gray-500 dark:text-gray-400 mt-1">
            Los números nuevos se guardan en privado. Guardar no publica ni envía correos.{" "}
            <a className="underline" href={publicUrl} target="_blank" rel="noreferrer">
              {publicUrl.replace(/^https:\/\//, "")}
            </a>
          </p>
          <p className="mt-2 text-sm">
            <Link className="underline" to="/admin/complex-facts/subscribers">Lectores</Link>
            {" · "}
            <Link className="underline" to="/admin/complex-facts/campaigns">Envíos y aperturas</Link>
          </p>
          <p className="mt-4 text-sm text-gray-700 dark:text-gray-300">
            <strong>{subscribers.active} suscriptores activos</strong>
            {" · "}{subscribers.pending} pendientes de confirmar
            {" · "}{subscribers.unsubscribed} bajas
          </p>
        </div>

        <Form method="post" className="mb-8 grid gap-3 sm:grid-cols-[1fr_1fr_10rem_auto] items-end bg-white dark:bg-gray-950 rounded-xl border border-gray-200 dark:border-gray-800 p-4">
          <label className="text-sm">
            <span className="block mb-1 text-gray-600 dark:text-gray-400">Título (ES)</span>
            <input name="title" required className={input} />
          </label>
          <label className="text-sm">
            <span className="block mb-1 text-gray-600 dark:text-gray-400">Slug</span>
            <input
              name="slug"
              required
              pattern="[a-z0-9]+(-[a-z0-9]+)*"
              maxLength={120}
              placeholder="como-se-llama-el-numero"
              className={input}
            />
          </label>
          <label className="text-sm">
            <span className="block mb-1 text-gray-600 dark:text-gray-400">Fecha</span>
            <input name="date" type="date" required defaultValue={today} className={input} />
          </label>
          <button
            type="submit"
            disabled={navigation.state !== "idle"}
            className="px-4 py-2 rounded-lg bg-gray-900 text-white dark:bg-gray-100 dark:text-gray-900 text-sm font-medium disabled:opacity-50"
          >
            Crear borrador
          </button>
          {actionData?.error ? (
            <p role="alert" className="sm:col-span-4 text-sm text-red-600">{actionData.error}</p>
          ) : null}
        </Form>

        <div className="bg-white dark:bg-gray-950 rounded-xl border border-gray-200 dark:border-gray-800 overflow-hidden">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-gray-200 dark:border-gray-800 text-left text-xs uppercase text-gray-500">
                <th className="px-4 py-3">Título</th>
                <th className="px-4 py-3 hidden sm:table-cell">Fecha</th>
                <th className="px-4 py-3">Estado</th>
                <th className="px-4 py-3 hidden md:table-cell">Idiomas</th>
                <th className="px-4 py-3 text-right">Acciones</th>
              </tr>
            </thead>
            <tbody>
              {issues.map((issue) => (
                <tr key={issue.slug} className="border-b last:border-0 border-gray-100 dark:border-gray-900">
                  <td className="px-4 py-3 text-gray-900 dark:text-white">{issue.title}</td>
                  <td className="px-4 py-3 hidden sm:table-cell text-gray-500">
                    {issue.date ? issue.date.slice(0, 10) : ""}
                  </td>
                  <td className="px-4 py-3">
                    {issue.archive ? "Archivo" : issue.draft ? "Borrador" : "Publicado"}
                  </td>
                  <td className="px-4 py-3 hidden md:table-cell uppercase text-gray-500">
                    {issue.locales.join(" · ")}
                  </td>
                  <td className="px-4 py-3 text-right">
                    {issue.archive ? (
                      <span className="text-gray-400" title="Se edita en Blog">Solo lectura</span>
                    ) : (
                      <Link className="underline" to={`/admin/complex-facts/${issue.slug}`}>
                        Editar
                      </Link>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </AdminLayout>
  );
}
