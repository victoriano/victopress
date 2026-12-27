/**
 * Admin - edit one Complex Facts issue
 *
 * GET  /admin/complex-facts/:slug  editor + private preview (admin only)
 * POST intent=save    save Spanish and optional English editions
 * POST intent=upload  add a chart or image beside the issue
 *
 * Only a separate, explicitly confirmed action may change visibility.
 */

import { useEffect, useState } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs, MetaFunction } from "@remix-run/cloudflare";
import { json } from "@remix-run/cloudflare";
import { Form, Link, useActionData, useLoaderData, useNavigation } from "@remix-run/react";
import { AdminLayout } from "~/components/AdminLayout";
import { getIssueStorage } from "~/lib/complex-facts/asset-storage.server";
import {
  buildComplexFactsPost,
  loadComplexFactsPosts,
  resolveComplexFactsConfig,
} from "~/lib/complex-facts/content.server";
import {
  changeComplexFactsVisibility,
  loadComplexFactsIssueSource,
  MAX_COMPLEX_FACTS_ASSET_BYTES,
  saveComplexFactsIssue,
  uploadComplexFactsAsset,
  type ComplexFactsEditorLocale,
} from "~/lib/complex-facts/editor.server";
import { ComplexFactsIssueError } from "~/lib/complex-facts/issue-import";
import { checkAdminAuth, requireAdminUser } from "~/utils/admin-auth";

export const meta: MetaFunction = () => [
  { title: "Complex Facts - Editar - Admin" },
  { name: "robots", content: "noindex, nofollow" },
];

const LOCALES: ComplexFactsEditorLocale[] = ["es", "en"];

export async function loader({ request, context, params }: LoaderFunctionArgs) {
  const username = await requireAdminUser(request, context);
  const slug = params.slug ?? "";
  const storage = getIssueStorage(context, request);
  const issue = await loadComplexFactsIssueSource(storage, slug);
  if (!issue) throw new Response("Not found", { status: 404 });

  const posts = await loadComplexFactsPosts(storage);
  const config = resolveComplexFactsConfig(context, request);
  const previews = Object.fromEntries(LOCALES
    .filter((locale) => issue.editions[locale])
    .map((locale) => {
      const payload = buildComplexFactsPost(posts, slug, config, { includeDraft: true, locale });
      return [locale, payload?.post.contentHtml ?? ""];
    })) as Partial<Record<ComplexFactsEditorLocale, string>>;

  return json(
    {
      username,
      issue,
      previews,
      mediaBase: `${config.publicMediaUrl.replace(/\/+$/, "")}/api/images/complex-facts/${slug}/`,
    },
    { headers: { "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex, nofollow" } },
  );
}

function text(formData: FormData, key: string): string {
  const value = formData.get(key);
  return typeof value === "string" ? value : "";
}

export async function action({ request, context, params }: ActionFunctionArgs) {
  await checkAdminAuth(request, context);
  if (request.method !== "POST" || request.headers.get("Origin") !== new URL(request.url).origin) {
    throw new Response("Forbidden", { status: 403 });
  }
  const slug = params.slug ?? "";
  const storage = getIssueStorage(context, request);
  const formData = await request.formData();
  try {
    const intent = formData.get("intent");
    if (intent === "publish" || intent === "withdraw") {
      if (formData.get("confirmed") !== intent) throw new ComplexFactsIssueError("Confirma el cambio primero.");
      await changeComplexFactsVisibility(storage, slug, intent, text(formData, "revision"));
      return json({ ok: true, message: intent === "publish"
        ? "Publicado en facts.victoriano.me. No se han enviado correos."
        : "Retirado del archivo público. Puede tardar unos minutos en desaparecer." });
    }
    if (intent === "upload") {
      const file = formData.get("file");
      if (!(file instanceof File) || !file.name) {
        return json({ ok: false, message: "Elige un archivo." }, { status: 400 });
      }
      if (file.size > MAX_COMPLEX_FACTS_ASSET_BYTES) {
        return json({ ok: false, message: "La imagen supera 5 MB." }, { status: 400 });
      }
      const key = await uploadComplexFactsAsset(storage, slug, {
        name: file.name,
        bytes: await file.arrayBuffer(),
      });
      return json({ ok: true, message: `Subida: ${key.split("/").pop()}. Úsala como ![](${key.split("/").pop()})` });
    }

    if (intent !== "save") throw new ComplexFactsIssueError("Acción no válida.");
    const editions = Object.fromEntries(LOCALES.map((locale) => [locale, {
      title: text(formData, `title_${locale}`),
      description: text(formData, `description_${locale}`),
      content: text(formData, `content_${locale}`),
    }]));
    const result = await saveComplexFactsIssue(storage, {
      slug,
      date: text(formData, "date").trim(),
      create: false,
      editions,
    });
    return json({
      ok: true, saved: true,
      message: result.draft ? "Borrador guardado." : "Actualizado en la web.",
    });
  } catch (error) {
    if (error instanceof ComplexFactsIssueError) {
      return json({ ok: false, message: error.message }, { status: 400 });
    }
    throw error;
  }
}

const input =
  "w-full rounded-lg border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 py-2 text-sm";

export default function AdminComplexFactsIssue() {
  const { username, issue, previews, mediaBase } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const busy = navigation.state !== "idle";
  const [dirty, setDirty] = useState(false);
  useEffect(() => {
    if (actionData?.ok && "saved" in actionData && actionData.saved) setDirty(false);
  }, [actionData]);
  const visibility = issue.draft ? "publish" : "withdraw";
  const ordered = [issue.sourceLocale, issue.sourceLocale === "es" ? "en" : "es"] as ComplexFactsEditorLocale[];

  return (
    <AdminLayout username={username || undefined}>
      <div className="p-6 lg:p-8 max-w-6xl">
        <div className="mb-6 flex flex-wrap items-baseline gap-3">
          <Link to="/admin/complex-facts" className="text-sm underline">Complex Facts</Link>
          <h1 className="text-2xl font-bold text-gray-900 dark:text-white">{issue.editions[issue.sourceLocale]?.title || issue.slug}</h1>
          <span className="text-sm px-2 py-0.5 rounded bg-gray-100 dark:bg-gray-800">
            {issue.draft ? "Borrador (privado)" : "Publicado"}
          </span>
        </div>

        {actionData?.message ? (
          <p role="status" className={`mb-4 text-sm ${actionData.ok ? "text-green-700" : "text-red-600"}`}>
            {actionData.message}
          </p>
        ) : null}

        <Form method="post" className="space-y-6" onChange={() => setDirty(true)}>
          <input type="hidden" name="intent" value="save" />
          <label className="block text-sm max-w-xs">
            <span className="block mb-1 text-gray-600 dark:text-gray-400">Fecha</span>
            <input name="date" type="date" required defaultValue={issue.date.slice(0, 10)} className={input} />
          </label>

          {ordered.map((locale) => {
            const edition = issue.editions[locale];
            const main = locale === issue.sourceLocale;
            return (
              <fieldset key={locale} className="bg-white dark:bg-gray-950 rounded-xl border border-gray-200 dark:border-gray-800 p-4 space-y-3">
                <legend className="px-1 text-sm font-medium">
                  {locale === "es" ? "Español" : "English"} {main ? "(principal)" : "(opcional, vacío = sin versión)"}
                </legend>
                <input
                  name={`title_${locale}`}
                  required={main}
                  defaultValue={edition?.title ?? ""}
                  placeholder="Título"
                  className={input}
                />
                <input
                  name={`description_${locale}`}
                  defaultValue={edition?.description ?? ""}
                  placeholder="Entradilla (opcional)"
                  className={input}
                />
                <textarea
                  name={`content_${locale}`}
                  defaultValue={edition?.content ?? ""}
                  rows={main ? 22 : 12}
                  placeholder="Markdown. Gráficos: ![Descripción](grafico.svg)"
                  className={`${input} font-mono`}
                />
              </fieldset>
            );
          })}

          <button
            type="submit"
            disabled={busy}
            className="px-4 py-2 rounded-lg bg-gray-900 text-white dark:bg-gray-100 dark:text-gray-900 text-sm font-medium disabled:opacity-50"
          >
            {issue.draft ? "Guardar borrador" : "Guardar cambios en la web"}
          </button>
        </Form>

        <section className="mt-10 bg-white dark:bg-gray-950 rounded-xl border border-gray-200 dark:border-gray-800 p-4">
          <h2 className="font-medium mb-2">Imágenes y gráficos</h2>
          <p className="text-sm text-gray-500 mb-3">
            SVG (sin scripts ni recursos externos), PNG, JPG, WebP, GIF o AVIF, hasta 5 MB.
            Son privadas mientras el número sea borrador.
          </p>
          <ul className="text-sm mb-3 space-y-1">
            {issue.assets.map((name) => (
              <li key={name}>
                <code>{name}</code>{" "}
                <a className="underline" href={`${mediaBase}${encodeURIComponent(name)}`} target="_blank" rel="noreferrer">ver</a>
              </li>
            ))}
          </ul>
          <Form method="post" encType="multipart/form-data" className="flex gap-3 items-center">
            <input type="hidden" name="intent" value="upload" />
            <input type="file" name="file" accept=".svg,.png,.jpg,.jpeg,.webp,.gif,.avif" required />
            <button type="submit" disabled={busy} className="px-3 py-1.5 rounded-lg border text-sm">
              Subir
            </button>
          </Form>
        </section>

        {ordered.filter((locale) => previews[locale]).map((locale) => (
          <section key={locale} className="mt-10">
            <h2 className="font-medium mb-2">Vista previa privada ({locale.toUpperCase()})</h2>
            <iframe
              title={`Vista previa ${locale}`}
              sandbox="allow-same-origin"
              className="w-full h-[70vh] rounded-xl border border-gray-200 dark:border-gray-800 bg-white"
              srcDoc={`<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><style>body{font:17px/1.6 Georgia,serif;max-width:680px;margin:2rem auto;padding:0 1rem;color:#111}img{max-width:100%;height:auto}</style>${previews[locale]}`}
            />
          </section>
        ))}

        <details key={issue.revision} className="mt-8 rounded-xl border border-gray-200 dark:border-gray-800 p-4">
          <summary className="cursor-pointer font-medium">
            {issue.draft ? "Publicar en la web" : "Volver a borrador"}
          </summary>
          <Form method="post" className="mt-4 space-y-3">
            <input type="hidden" name="intent" value={visibility} />
            <input type="hidden" name="revision" value={issue.revision} />
            <p className="text-sm">
              {issue.draft
                ? "Las versiones guardadas y sus gráficos aparecerán en facts.victoriano.me y en su RSS. No se enviará ningún correo."
                : "El número dejará de aparecer en el archivo y en el RSS. Las copias ya descargadas seguirán disponibles."}
            </p>
            {dirty ? <p className="text-sm">Guarda los cambios y revisa la vista previa antes de continuar.</p> : null}
            <label className="block text-sm">
              <input type="checkbox" required name="confirmed" value={visibility} className="mr-2" />
              {issue.draft ? "He revisado la vista previa y quiero publicar este número." : "Quiero retirar este número de la web."}
            </label>
            <button type="submit" disabled={busy || dirty}
              className="px-4 py-2 rounded-lg bg-gray-900 text-white dark:bg-gray-100 dark:text-gray-900 text-sm font-medium disabled:opacity-50">
              {issue.draft ? "Publicar sin enviar" : "Retirar de la web"}
            </button>
          </Form>
        </details>
      </div>
    </AdminLayout>
  );
}
