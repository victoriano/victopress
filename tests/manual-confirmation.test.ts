import { test, expect } from "bun:test";
import { R2StorageAdapter } from "~/lib/content-engine/storage/r2-adapter";
import { complexFactsNewsletterStorage } from "~/lib/complex-facts/newsletter-storage.server";
import { newsletterSubscriberId } from "~/lib/newsletter/crypto.server";
import {
  getNewsletterSubscriber,
  saveNewsletterSubscriber,
  subscriberRevision,
  unsubscribeNewsletterSubscriber,
  prepareNewsletterSubscription,
  confirmNewsletterSubscriber,
  removeNewsletterSubscribers,
} from "~/lib/newsletter/subscriber-store.server";
import { directoryFilters, subscriberDirectory } from "~/lib/newsletter/directory.server";
import { confirmationMethod } from "~/lib/newsletter/confirmation";
import { createAdminSessionToken } from "~/utils/admin-auth";
import { action, loader } from "~/routes/admin.subscribers.$id";
import { FakeR2Bucket } from "./subscriptions-bucket";

const host = "https://photos.victoriano.me";
const admin = { username: "fixture-admin", password: "fixture-not-real" };
const stamp = "2026-11-08T10:00:00.000Z";
async function fixture() {
  const bucket = new FakeR2Bucket();
  const storage = new R2StorageAdapter(bucket as unknown as R2Bucket);
  const facts = complexFactsNewsletterStorage(storage);
  const email = "fixture@example.test",
    id = await newsletterSubscriberId(email);
  const signup = { id, email, locale: "es" as const, source: "test" };
  const row = (await prepareNewsletterSubscription({ ...signup, storage, now: new Date(stamp) }))
    .subscriber;
  const cf = {
    ...row,
    confirmationFlow: "combined" as const,
    openTracking: "denied",
    confirmationDeliveryFailedAt: stamp,
  };
  await saveNewsletterSubscriber(facts, cf);
  const context = {
    cloudflare: {
      env: { CONTENT_BUCKET: bucket, ADMIN_USERNAME: admin.username, ADMIN_PASSWORD: admin.password },
    },
  };
  const cookie = "admin_auth=" + (await createAdminSessionToken(admin));
  const url = host + "/admin/subscribers/" + id;
  const details = async () =>
    (
      await loader({
        request: new Request(url, { headers: { Cookie: cookie } }),
        context,
        params: { id },
      } as never)
    ).json() as Promise<any>;
  const view = await details();
  const make = (list = "facts") => {
    const form = new FormData();
    form.set("intent", "confirm-manually");
    form.set("requested", "yes");
    form.set("list", list);
    form.set("revision", list + "." + (list === "facts" ? view.reader : view.blog).revision);
    return form;
  };
  const submit = async (body: FormData, origin = host, auth = true) => {
    try {
      return (
        await action({
          request: new Request(url, {
            method: "POST",
            body,
            headers: { Origin: origin, ...(auth ? { Cookie: cookie } : {}) },
          }),
          context,
          params: { id },
        } as never)
      ).status;
    } catch (e) {
      if (e instanceof Response) return e.status;
      throw e;
    }
  };
  const lookup = (q: string) => subscriberDirectory(storage, directoryFilters(new URLSearchParams(q)));
  return { bucket, storage, facts, signup, id, row, cf, make, submit, details, lookup };
}
test("manual Facts activation is audited from the session even on a failed delivery; no consent or blog changes", async () => {
  const f = await fixture();
  const form = f.make();
  form.set("actor", "fake");
  form.set("openTracking", "granted");
  expect(await f.submit(form)).toBe(200);
  const reader = await getNewsletterSubscriber(f.facts, f.id);
  expect(reader).toMatchObject({
    ...f.cf,
    status: "active",
    confirmationMethod: "manual",
    confirmedAt: reader?.confirmedAt,
    updatedAt: reader?.confirmedAt,
  });
  expect(reader?.manualConfirmations).toEqual([
    { actor: admin.username, list: "facts", at: reader!.confirmedAt!, reason: "direct-request" },
  ]);
  expect(await getNewsletterSubscriber(f.storage, f.id)).toEqual(f.row);
  expect((await f.details()).reader.confirmation).toBe("Manual · admin");
  expect((await f.lookup("method=manual&list=facts")).result.total).toBe(1);
  expect((await f.lookup("method=manual&list=blog")).result.total).toBe(0);
  expect(await f.submit(f.make())).toBe(409);
});
test("manual blog activation, rejoin and subsequent reader action preserve the admin history", async () => {
  const f = await fixture();
  expect(await f.submit(f.make("blog"))).toBe(200);
  expect(await getNewsletterSubscriber(f.facts, f.id)).toEqual(f.cf);
  const blog = (await f.details()).blog;
  expect(blog.manualHistory[0].actor).toBe(admin.username);
  await unsubscribeNewsletterSubscriber({ storage: f.storage, id: f.id });
  expect(await f.submit(f.make("blog"))).toBe(409);
  await prepareNewsletterSubscription({ ...f.signup, storage: f.storage });
  expect((await f.details()).blog.confirmedAt).toBeNull();
  const next = await confirmNewsletterSubscriber({ storage: f.storage, id: f.id });
  expect(next?.confirmationMethod).toBe("reader");
  expect(next?.manualConfirmations).toEqual(blog.manualHistory);
});
test("reject anonymous, cross origin, wrong scope, duplicated list and missing acknowledgement", async () => {
  const f = await fixture();
  const before = [...f.bucket.objects];
  expect(await f.submit(f.make(), host, false)).toBe(302);
  expect(await f.submit(f.make(), "https://example.test")).toBe(403);
  const form = f.make();
  form.delete("requested");
  expect(await f.submit(form)).toBe(400);
  const duplicate = f.make();
  duplicate.append("list", "blog");
  expect(await f.submit(duplicate)).toBe(400);
  const wrong = f.make();
  wrong.set("list", "blog");
  expect(await f.submit(wrong)).toBe(409);
  expect([...f.bucket.objects]).toEqual(before);
});
test("a stale card cannot override edits, a removal or an unsubscribe", async () => {
  const f = await fixture();
  await saveNewsletterSubscriber(f.storage, { ...f.row, name: "new" });
  expect(await f.submit(f.make("blog"))).toBe(409);
  await removeNewsletterSubscribers([
    { storage: f.facts, id: f.id, revision: await subscriberRevision(f.cf) },
  ]);
  expect(await f.submit(f.make())).toBe(409);
  expect(await getNewsletterSubscriber(f.facts, f.id)).toBeNull();
});
test("historical methods are derived per list without claiming an admin action", async () => {
  const f = await fixture();
  const row = { ...f.row, status: "active" as const, confirmedAt: "2026-11-08T10:00:03.000Z" };
  expect(confirmationMethod(row, "blog")).toBe("link");
  expect(confirmationMethod(row, "facts")).toBe("reader");
  expect(confirmationMethod({ ...row, confirmationFlow: "combined" }, "blog")).toBe("reader");
  expect(confirmationMethod({ ...row, confirmedAt: "2026-12-30T00:00:00Z" }, "blog")).toBe("reader");
  expect(confirmationMethod({ ...row, confirmationSentAt: undefined }, "blog")).toBe("unknown");
  expect(
    confirmationMethod(
      { ...row, confirmationSentAt: undefined, importedFrom: "substack", importedAt: "2026-12-01" },
      "facts"
    )
  ).toBe("imported");
  expect(confirmationMethod(f.row, "blog")).toBeNull();
});
