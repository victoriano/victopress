import { Form, Link } from "@remix-run/react";
import { useEffect, useRef, useState } from "react";
import { READER_STATUS, readerDate } from "~/lib/complex-facts/reader-admin";
import type { DirectoryContact, Publication } from "~/lib/newsletter/directory.server";

const titles = { facts: "Complex Facts", blog: "Blog personal" };
const checkbox = "h-4 w-4 cursor-pointer rounded border-gray-300 accent-blue-600 dark:accent-blue-400";
const muted = "text-gray-600 dark:text-gray-400";
type Membership = DirectoryContact["memberships"][number];

function Status({ member }: { member: Membership }) {
  const tones = {
    active: "text-emerald-700 dark:text-emerald-300",
    pending: "text-amber-800 dark:text-amber-300",
    unsubscribed: "text-gray-600 dark:text-gray-400",
  };
  return <span className={`inline-flex items-center gap-1.5 ${tones[member.status]}`}>
    <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-current" />{READER_STATUS[member.status]}
  </span>;
}

function Badge({ list }: { list: Publication }) {
  return <span className={`inline-flex items-center rounded-md px-2 py-0.5 text-[13px] font-medium leading-5 ${list === "facts"
    ? "bg-blue-50 text-blue-800 dark:bg-blue-400/10 dark:text-blue-200"
    : "bg-violet-50 text-violet-800 dark:bg-violet-400/10 dark:text-violet-200"}`}>
    {titles[list]}
  </span>;
}

function CompactSubscriptions({ row }: { row: DirectoryContact }) {
  return <div className="space-y-2 xl:hidden">
    {row.memberships.map((member) => <div key={member.list} className="mt-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Badge list={member.list} /><Status member={member} />
        <span className={`text-xs uppercase ${muted}`}>{member.locale}</span>
      </div>
      <dl className={`mt-1 flex flex-wrap gap-x-3 text-xs leading-5 tabular-nums ${muted}`}>
        <div><dt className="inline">Alta </dt><dd className="inline">{readerDate(member.createdAt, "sin fecha")}</dd></div>
        {member.status === "unsubscribed" &&
          <div><dt className="inline">Baja </dt><dd className="inline">{readerDate(member.unsubscribedAt, "sin fecha")}</dd></div>}
        {member.list === "facts" &&
          <div><dt className="inline">Permiso de aperturas </dt><dd className="inline">{member.openTracking === "granted" ? "Sí" : "No"}</dd></div>}
        {member.status !== "pending" && <div><dt className="inline">Confirmación </dt><dd className="inline">{member.confirmation}</dd></div>}
        <div className="[overflow-wrap:anywhere]"><dt className="sr-only">Origen</dt><dd>{member.source}</dd></div>
      </dl>
    </div>)}
  </div>;
}

const columns = [
  { title: "Suscripciones", render: (m: Membership) => <Badge list={m.list} /> },
  { title: "Estado", render: (m: Membership) => <Status member={m} /> },
  { title: "Idioma", render: (m: Membership) => m.locale.toUpperCase() },
  { title: "Alta", render: (m: Membership) => readerDate(m.createdAt) },
  { title: "Baja", render: (m: Membership) => m.status === "unsubscribed" ? readerDate(m.unsubscribedAt) : null },
  { title: "Permiso de aperturas", render: (m: Membership) => m.list === "facts"
    ? (m.openTracking === "granted" ? "Sí" : "No")
    : <span aria-label="El blog no registra este permiso" title="El blog no registra este permiso">Sin dato</span> },
  { title: "Confirmación", render: (m: Membership) => m.confirmation },
  { title: "Origen", render: (m: Membership) => <span className="block max-w-[13rem] truncate" title={m.source}>{m.source}</span> },
];

function RemovalDialog({ selected, busy, onClose }: {
  selected: DirectoryContact[];
  busy: boolean;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const count = (list: Publication) => selected.filter((r) => r.memberships.some((m) => m.list === list)).length;
  const facts = count("facts");
  const blog = count("blog");
  const [scope, setScope] = useState<Publication | "both" | "">(facts && blog ? "" : facts ? "facts" : "blog");
  const affected = selected.map((row) => ({
    ...row, memberships: row.memberships.filter((m) => scope === "both" || m.list === scope),
  })).filter((row) => row.memberships.length);
  const total = affected.reduce((sum, row) => sum + row.memberships.length, 0);
  const choices = [
    { list: "facts", title: "Solo Complex Facts", count: facts },
    { list: "blog", title: "Solo el blog personal", count: blog },
    { list: "both", title: "Ambas listas", count: facts + blog },
  ] as const;
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => { dialog.close(); };
  }, []);
  return (
    <dialog ref={ref} aria-labelledby="remove-title" aria-describedby="remove-explanation"
      onCancel={(event) => { event.preventDefault(); if (!busy) onClose(); }}
      className="m-auto max-h-[92dvh] w-[calc(100%-1.5rem)] max-w-lg overflow-auto rounded-2xl border border-gray-200 bg-white p-0 text-gray-900 shadow-xl backdrop:bg-gray-950/60 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100">
      <Form method="post" replace className="p-5 sm:p-6">
        <input type="hidden" name="intent" value="remove" />
        <h2 id="remove-title" className="text-xl font-bold">{selected.length === 1 ? "Eliminar suscripción" : "Eliminar suscripciones"}</h2>
        <p id="remove-explanation" className={`mt-2 text-sm ${muted}`}>
          Se eliminarán los datos de las listas que elijas. Se conservarán las estadísticas de envíos anteriores y una marca para evitar que una importación vuelva a dar de alta a estos correos.
        </p>
        {facts && blog ? <fieldset className="mt-5 space-y-2">
          <legend className="mb-1 text-sm font-semibold">¿De dónde quieres eliminarlos?</legend>
          {choices.map((option) => <label key={option.list}
            className={`flex cursor-pointer items-center gap-3 rounded-lg border px-3 py-2.5 text-sm ${scope === option.list
              ? "border-blue-500 bg-blue-500/10" : "border-gray-300 dark:border-gray-700"}`}>
            <input type="radio" name="scope" value={option.list} required checked={scope === option.list}
              onChange={() => setScope(option.list)} className={checkbox} />
            <span className="grow">{option.title}</span><span className={muted}>{option.count}</span>
          </label>)}
        </fieldset> : <input type="hidden" name="scope" value={scope} />}
        {scope && <>
          <p aria-live="polite" className="mt-5 text-sm font-semibold">
            {affected.length} {affected.length === 1 ? "dirección" : "direcciones"} · {total} {total === 1 ? "suscripción" : "suscripciones"}
          </p>
          <ul className="mt-2 max-h-[22dvh] divide-y divide-gray-200 overflow-auto border-y border-gray-200 dark:divide-gray-700 dark:border-gray-700">
            {affected.map((row) => <li key={row.id} className="py-2 text-sm [overflow-wrap:anywhere]">
              {row.email}
              <span className="mt-0.5 flex flex-wrap gap-x-3 text-xs text-gray-600 dark:text-gray-400">
                {row.memberships.map((member) => <span key={member.list}>
                  <input type="hidden" name={member.list} value={member.id + "." + member.revision} />
                  {titles[member.list]} · {READER_STATUS[member.status]}
                </span>)}
              </span>
            </li>)}
          </ul>
          <p className="mt-3 text-sm text-red-700 dark:text-red-300">Esta acción no se puede deshacer.</p>
        </>}
        <div className="mt-5 flex flex-wrap justify-end gap-3 text-sm font-semibold">
          <button type="button" className="rounded-lg border border-gray-300 px-4 py-2.5 dark:border-gray-600"
            onClick={onClose} disabled={busy}>Cancelar</button>
          <button type="submit" className="rounded-lg bg-red-700 px-4 py-2.5 text-white hover:bg-red-800 disabled:opacity-40"
            name="confirmed" value="remove" disabled={!total || busy}>
            {busy ? "Eliminando…" : total > 0 ? `Eliminar ${total} ${total === 1 ? "suscripción" : "suscripciones"}` : "Eliminar"}
          </button>
        </div>
      </Form>
    </dialog>
  );
}

export function SubscriberTable({ result, pageLink, busy }: {
  result: { rows: DirectoryContact[]; page: number; pages: number; total: number };
  pageLink: (page: number) => string;
  busy: boolean;
}) {
  const { rows, page, pages, total } = result;
  const [ids, setIds] = useState<Set<string>>(new Set());
  const [review, setReview] = useState(false);
  const selected = rows.filter((row) => ids.has(row.id));
  const all = rows.length > 0 && selected.length === rows.length;
  const toggle = (id: string) => setIds((old) => {
    const next = new Set(old);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });
  const master = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (master.current) master.current.indeterminate = !all && selected.length > 0;
  }, [all, selected.length]);
  // Failures without a loader change still return the user to the visible status message.
  useEffect(() => {
    if (busy) setReview(false);
  }, [busy]);
  const pager = pages > 1 && <nav aria-label="Páginas" className={`flex items-center gap-3 text-sm ${muted}`}>
    {page > 1 && <Link className="p-1 text-lg" aria-label="Página anterior" to={pageLink(page - 1)}>←</Link>}
    <span>Página {page} de {pages}</span>
    {page < pages && <Link className="p-1 text-lg" aria-label="Página siguiente" to={pageLink(page + 1)}>→</Link>}
  </nav>;
  return (
    <>
      <div className="sticky top-16 z-10 -mx-1 mt-2 flex min-h-14 flex-wrap items-center justify-between gap-2 bg-gray-50 px-1 py-2 text-sm dark:bg-gray-900 lg:top-0">
        {selected.length ? <>
          <div className="flex flex-wrap items-center gap-3">
            <span aria-live="polite" className="font-semibold">{selected.length} {selected.length === 1 ? "seleccionado" : "seleccionados"}</span>
            <button type="button" onClick={() => setIds(new Set())} className={`underline underline-offset-2 ${muted}`}>Desmarcar</button>
          </div>
          <button type="button" disabled={busy} onClick={() => setReview(true)}
            className="inline-flex items-center gap-2 rounded-lg border border-red-300 px-3 py-2 font-semibold text-red-700 hover:bg-red-50 dark:border-red-400/50 dark:text-red-300 dark:hover:bg-red-500/10">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M3 6h18M9 6V3h6v3m-10 0 1 14h12l1-14M10 10v6m4-6v6" />
            </svg>Eliminar
          </button>
        </> : <>
          <p className={muted} aria-live="polite">{total} {total === 1 ? "dirección" : "direcciones"}</p>
          {pager}
        </>}
      </div>
      <div className="overflow-hidden rounded-xl border border-gray-200 bg-white dark:border-gray-800 dark:bg-gray-950">
        <table className="w-full table-fixed text-left text-sm xl:table-auto" aria-label="Suscriptores">
          <thead className="border-b border-gray-200 bg-gray-100/70 text-xs uppercase text-gray-600 dark:border-gray-800 dark:bg-gray-800/40 dark:text-gray-300">
            <tr>
              <th scope="col" className="w-11">
                <label className="flex h-11 w-11 cursor-pointer items-center justify-center">
                  <input ref={master} type="checkbox" className={checkbox} disabled={!rows.length || busy}
                    aria-label="Seleccionar todos los correos de esta página" checked={all}
                    onChange={() => setIds(all ? new Set() : new Set(rows.map((row) => row.id)))} />
                </label>
              </th>
              <th scope="col" className="py-3 pr-2">Correo<span className="xl:hidden"> y suscripciones</span></th>
              {columns.map(({ title }) => <th key={title} scope="col"
                className={`hidden px-2 py-3 ${title === "Origen" ? "min-[1500px]:table-cell" : "xl:table-cell"}`}>{title}</th>)}
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100 dark:divide-gray-800/80">
            {rows.map((row) => <tr key={row.id} className={ids.has(row.id)
              ? "bg-blue-50 dark:bg-blue-400/10" : "hover:bg-gray-50 dark:hover:bg-gray-900/80"}>
              <td className="w-11 align-top xl:align-middle">
                <label className="flex h-12 w-11 cursor-pointer items-center justify-center">
                  <input type="checkbox" checked={ids.has(row.id)} disabled={busy} className={checkbox}
                    aria-label={`Seleccionar ${row.email}`} onChange={() => toggle(row.id)} />
                </label>
              </td>
              <th scope="row" className="max-w-[22rem] py-3 pr-3 font-normal [overflow-wrap:anywhere]">
                <Link to={`/admin/subscribers/${row.id}`} className="font-medium underline decoration-gray-300 underline-offset-4 hover:decoration-current dark:decoration-gray-600">
                  {row.email}
                </Link>
                {row.name && <span className={`mt-1 block text-xs ${muted}`}>{row.name}</span>}
                <CompactSubscriptions row={row} />
              </th>
              {columns.map(({ title, render }) => (
                <td key={title} className={`hidden whitespace-nowrap px-2 py-2 tabular-nums ${muted} ${title === "Origen" ? "min-[1500px]:table-cell" : "xl:table-cell"}`}>
                  {row.memberships.map((m) => <div className="flex h-8 items-center" key={m.list}>
                    {title !== "Suscripciones" && <span className="sr-only">{titles[m.list]} </span>}{render(m)}
                  </div>)}
                </td>
              ))}
            </tr>)}
          </tbody>
        </table>
        {!rows.length && <p className={`p-8 text-center text-sm ${muted}`}>No hay direcciones que coincidan con los filtros.</p>}
      </div>
      {pages > 1 && <div className="mt-3 flex justify-end">{pager}</div>}
      {review && <RemovalDialog selected={selected} busy={busy} onClose={() => setReview(false)} />}
    </>
  );
}
