import { describe, expect, test } from "bun:test";
import type { FileInfo, StorageAdapter } from "~/lib/content-engine";
import { scanBlog } from "~/lib/content-engine/blog-scanner";
import {
  buildComplexFactsIndex,
  buildComplexFactsPost,
  isPublishedComplexFactsAsset,
  loadComplexFactsPosts,
} from "~/lib/complex-facts/content.server";
import {
  buildCloudflareEmailRequest,
  complexFactsListHeaders,
  ComplexFactsEmailError,
  resolveComplexFactsEmailConfig,
  sendComplexFactsTransactionalEmail,
} from "~/lib/complex-facts/email.server";
import {
  complexFactsNewsletterStorage,
  ComplexFactsStorageScopeError,
} from "~/lib/complex-facts/newsletter-storage.server";
import {
  ComplexFactsNewsletterUnavailableError,
  complexFactsUnsubscribeUrl,
  confirmComplexFactsToken,
  inspectComplexFactsUnsubscribeToken,
  requestComplexFactsSubscription,
  resolveComplexFactsNewsletterConfig,
  unsubscribeComplexFactsToken,
} from "~/lib/complex-facts/newsletter.server";
import {
  complexFactsSubscriberStats,
  importComplexFactsSubscribers,
} from "~/lib/complex-facts/subscribers.server";
import { newsletterSubscriberId } from "~/lib/newsletter/crypto.server";
import {
  getNewsletterSubscriber,
  listNewsletterSubscribers,
} from "~/lib/newsletter/subscriber-store.server";
import type { HeadlessBlogConfig } from "~/lib/headless-blog";

class MemoryStorage implements StorageAdapter {
  files = new Map<string, string | ArrayBuffer>();
  private versions = new Map<string, string>();
  private nextVersion = 1;

  async list(prefix: string): Promise<FileInfo[]> {
    const base = prefix.replace(/\/$/, "");
    const children = new Map<string, FileInfo>();
    for (const [key, value] of this.files) {
      if (!key.startsWith(`${base}/`)) continue;
      const rest = key.slice(base.length + 1);
      const [head, ...tail] = rest.split("/");
      const path = `${base}/${head}`;
      children.set(path, {
        name: head,
        path,
        size: typeof value === "string" ? value.length : value.byteLength,
        lastModified: new Date("2026-12-01T10:00:00.000Z"),
        isDirectory: tail.length > 0,
      });
    }
    return [...children.values()];
  }

  async listRecursive(prefix: string): Promise<FileInfo[]> {
    return [...this.files.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, value]) => ({
        name: key.split("/").pop() || key,
        path: key,
        size: typeof value === "string" ? value.length : value.byteLength,
        lastModified: new Date("2026-12-01T10:00:00.000Z"),
        isDirectory: false,
      }));
  }

  async get(key: string): Promise<ArrayBuffer | null> {
    const value = this.files.get(key);
    if (value === undefined) return null;
    return typeof value === "string" ? new TextEncoder().encode(value).buffer : value;
  }

  async getText(key: string): Promise<string | null> {
    const value = this.files.get(key);
    if (value === undefined) return null;
    return typeof value === "string" ? value : new TextDecoder().decode(value);
  }

  async put(key: string, data: ArrayBuffer | string): Promise<void> {
    this.files.set(key, data);
    this.versions.set(key, String(this.nextVersion++));
  }

  async getVersionedText(key: string) {
    return { text: await this.getText(key), version: this.versions.get(key) || null };
  }

  async putTextIfVersion(key: string, data: string, version: string | null) {
    if ((this.versions.get(key) || null) !== version) return false;
    await this.put(key, data);
    return true;
  }

  async delete(key: string): Promise<void> {
    this.files.delete(key);
  }

  async deleteDirectory(prefix: string) {
    const keys = [...this.files.keys()].filter((key) => key.startsWith(prefix));
    keys.forEach((key) => this.files.delete(key));
    return { deleted: keys.length };
  }

  async exists(key: string): Promise<boolean> {
    return this.files.has(key);
  }

  async move(from: string, to: string): Promise<void> {
    const value = this.files.get(from);
    if (value === undefined) throw new Error("Missing source.");
    this.files.set(to, value);
    this.files.delete(from);
  }

  async copy(from: string, to: string): Promise<void> {
    const value = this.files.get(from);
    if (value === undefined) throw new Error("Missing source.");
    this.files.set(to, value);
  }

  async getSignedUrl(key: string): Promise<string> {
    return key;
  }
}

function markdown(slug: string, title: string, extra: string, body = "Texto del artículo.") {
  return `---\ntitle: ${title}\nslug: ${slug}\ndate: 2026-12-01\nlocale: es\n${extra}---\n\n${body}\n`;
}

function seededStorage() {
  const storage = new MemoryStorage();
  storage.files.set("blog/hola/index.md", markdown("hola", "Post general", ""));
  storage.files.set(
    "complex-facts/publicado/index.md",
    markdown(
      "publicado",
      "Número publicado",
      "",
      "Un párrafo con dato [1].\n\n![Gráfico](/api/images/complex-facts/publicado/grafico-1.svg \"Fuente: INE\")\n\n## Fuentes\n\n1. [INE](https://www.ine.es)",
    ),
  );
  storage.files.set("complex-facts/publicado/grafico-1.svg", "<svg xmlns=\"http://www.w3.org/2000/svg\"/>");
  storage.files.set("complex-facts/borrador/index.md", markdown("borrador", "Número borrador", "draft: true\n"));
  storage.files.set("complex-facts/borrador/grafico.png", new Uint8Array([1, 2, 3]).buffer);
  return storage;
}

const config: HeadlessBlogConfig = {
  siteName: "Complex Facts",
  publicBlogUrl: "https://facts.victoriano.me",
  mediaOrigin: "https://photos.victoriano.me",
  publicMediaUrl: "https://photos.victoriano.me",
} as unknown as HeadlessBlogConfig;

const SECRET = "x".repeat(40);
const contextWith = (vars: Record<string, string>) => ({ cloudflare: { env: vars } });
const request = new Request("https://photos.victoriano.me/api/v1/complex-facts/subscribe");

describe("Complex Facts content isolation", () => {
  test("the general blog scan never sees Complex Facts issues", async () => {
    const posts = await scanBlog(seededStorage());
    expect(posts.map((post) => post.slug)).toEqual(["hola"]);
  });

  test("the Complex Facts index lists only published issues at the facts origin", async () => {
    const posts = await loadComplexFactsPosts(seededStorage());
    expect(posts.map((post) => post.slug).sort()).toEqual(["borrador", "publicado"]);
    const index = buildComplexFactsIndex(posts, config);
    expect(index.posts.map((post) => post.slug)).toEqual(["publicado"]);
    expect(index.posts[0].canonicalUrl).toBe("https://facts.victoriano.me/publicado");
  });

  test("drafts 404 unless an admin preview asks for them", async () => {
    const posts = await loadComplexFactsPosts(seededStorage());
    expect(buildComplexFactsPost(posts, "borrador", config)).toBeNull();
    expect(buildComplexFactsPost(posts, "borrador", config, { includeDraft: true })?.post.title)
      .toBe("Número borrador");
    expect(buildComplexFactsPost(posts, "hola", config)).toBeNull();
  });

  test("published issues keep paragraphs, charts and sources", async () => {
    const posts = await loadComplexFactsPosts(seededStorage());
    const html = buildComplexFactsPost(posts, "publicado", config)?.post.contentHtml || "";
    expect(html).toContain("<p>");
    expect(html).toContain("grafico-1.svg");
    expect(html).toContain("Fuentes");
    expect(html).toContain("https://www.ine.es");
  });

  test("draft assets are not public, published ones are", async () => {
    const storage = seededStorage();
    expect(await isPublishedComplexFactsAsset(storage, "complex-facts/publicado/grafico-1.svg")).toBe(true);
    expect(await isPublishedComplexFactsAsset(storage, "complex-facts/borrador/grafico.png")).toBe(false);
    expect(await isPublishedComplexFactsAsset(storage, "complex-facts/no-existe/a.png")).toBe(false);
    expect(await isPublishedComplexFactsAsset(storage, "blog/hola/a.png")).toBe(true);
  });
});

describe("Complex Facts subscriber list", () => {
  test("scoped storage only reaches the Complex Facts prefix", async () => {
    const base = new MemoryStorage();
    const scoped = complexFactsNewsletterStorage(base);
    await scoped.put(".victopress/newsletter/subscribers/a.json", "{}");
    expect([...base.files.keys()]).toEqual([".victopress/newsletters/complex-facts/subscribers/a.json"]);
    await expect(scoped.put("blog/x.md", "x")).rejects.toBeInstanceOf(ComplexFactsStorageScopeError);
    await expect(scoped.get(".victopress/newsletter/../secrets.json")).rejects.toBeInstanceOf(ComplexFactsStorageScopeError);
  });

  test("import dedups, keeps opt-outs and never touches the general list", async () => {
    const storage = new MemoryStorage();
    const header = "Email,Start date,Subscription source (free)";
    const subscribersCsv = [
      header,
      "uno@example.com,2024-01-01T00:00:00.000Z,substack",
      "UNO@example.com,2024-01-02T00:00:00.000Z,substack",
      "baja@example.com,2024-01-03T00:00:00.000Z,substack",
    ].join("\n");
    const unsubscribedCsv = "Email,Unsubscribed at\nbaja@example.com,2025-05-05T00:00:00.000Z\nsolo-baja@example.com,\n";

    const first = await importComplexFactsSubscribers({
      storage,
      subscribersCsv,
      unsubscribedCsv,
      now: new Date("2026-12-26T10:00:00.000Z"),
    });
    expect(first.stats.active).toBe(1);
    expect(first.stats.unsubscribed).toBe(2);
    expect(first.subscribers?.duplicateRows).toBe(1);
    expect(first.subscribers?.preservedUnsubscribed).toBe(1);

    // Re-importing the Substack file alone must not reactivate opt-outs.
    const second = await importComplexFactsSubscribers({ storage, subscribersCsv });
    expect(second.stats.active).toBe(1);
    expect(second.stats.unsubscribed).toBe(2);

    const general = [...storage.files.keys()].filter((key) => key.startsWith(".victopress/newsletter/"));
    expect(general).toEqual([]);
    expect(await listNewsletterSubscribers(storage)).toEqual([]);
    expect((await complexFactsSubscriberStats(storage)).total).toBe(3);
  });
});

describe("Complex Facts email and tokens", () => {
  test("email is off by default and subscriptions refuse to store anything", async () => {
    const storage = new MemoryStorage();
    const cfg = resolveComplexFactsNewsletterConfig(
      contextWith({ NEWSLETTER_TOKEN_SECRET: SECRET }),
      request,
    );
    expect(cfg.email.enabled).toBe(false);
    await expect(requestComplexFactsSubscription({
      storage,
      config: cfg,
      email: "nuevo@example.com",
      source: "test",
    })).rejects.toBeInstanceOf(ComplexFactsNewsletterUnavailableError);
    expect(storage.files.size).toBe(0);
  });

  test("double opt-in and one-click unsubscribe with a fake Cloudflare API", async () => {
    const storage = new MemoryStorage();
    const vars = {
      NEWSLETTER_TOKEN_SECRET: SECRET,
      PUBLIC_NEWSLETTER_URL: "https://photos.victoriano.me",
      COMPLEX_FACTS_EMAIL_ENABLED: "true",
      COMPLEX_FACTS_CF_ACCOUNT_ID: "acc",
      COMPLEX_FACTS_CF_EMAIL_TOKEN: "tok",
      COMPLEX_FACTS_FROM_EMAIL: "facts@victoriano.me",
    };
    const cfg = resolveComplexFactsNewsletterConfig(contextWith(vars), request);
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fakeFetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }) as unknown as typeof fetch;

    await requestComplexFactsSubscription({
      storage,
      config: cfg,
      email: "nuevo@example.com",
      source: "test",
      fetchImpl: fakeFetch,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.cloudflare.com/client/v4/accounts/acc/email/sending/send");
    const html = String(calls[0].body.html);
    const token = decodeURIComponent(html.match(/token=([^"&<]+)/)?.[1] || "");
    expect(await confirmComplexFactsToken({ storage, config: cfg, token })).toBe("confirmed");

    // A token signed for the general list must not work here.
    const generalCfg = { ...cfg, tokenSecret: SECRET };
    const id = await newsletterSubscriberId("nuevo@example.com");
    const unsubscribeUrl = await complexFactsUnsubscribeUrl({ config: cfg, subscriberId: id });
    const generalUrl = await complexFactsUnsubscribeUrl({ config: generalCfg, subscriberId: id });
    const tokenOf = (url: string) => new URL(url).searchParams.get("token") || "";
    expect(await inspectComplexFactsUnsubscribeToken({ storage, config: cfg, token: tokenOf(generalUrl) })).toBeNull();

    const result = await unsubscribeComplexFactsToken({ storage, config: cfg, token: tokenOf(unsubscribeUrl) });
    expect(result?.status).toBe("unsubscribed");
    const stored = await getNewsletterSubscriber(complexFactsNewsletterStorage(storage), id);
    expect(stored?.status).toBe("unsubscribed");

    // Signing up again after an opt-out does not silently reactivate.
    await requestComplexFactsSubscription({
      storage, config: cfg, email: "nuevo@example.com", source: "test", fetchImpl: fakeFetch,
    });
    expect((await getNewsletterSubscriber(complexFactsNewsletterStorage(storage), id))?.status)
      .not.toBe("active");
  });

  test("Cloudflare request rejects unknown headers and insecure one-click", () => {
    const emailConfig = resolveComplexFactsEmailConfig(contextWith({}));
    expect(emailConfig.enabled).toBe(false);
    const base = { from: "a@b.c", to: "d@e.f", subject: "s", html: "<p>x</p>", text: "x" };
    expect(() => buildCloudflareEmailRequest(emailConfig, { ...base, headers: { "Bcc": "x@y.z" } }))
      .toThrow(ComplexFactsEmailError);
    expect(() => complexFactsListHeaders("http://facts.victoriano.me/u")).toThrow(ComplexFactsEmailError);
    const headers = complexFactsListHeaders("https://photos.victoriano.me/complex-facts/newsletter/unsubscribe?token=t");
    const { init } = buildCloudflareEmailRequest(emailConfig, { ...base, headers });
    expect(JSON.parse(String(init.body)).headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
  });

  test("sending is refused while disabled", async () => {
    await expect(sendComplexFactsTransactionalEmail({
      config: resolveComplexFactsEmailConfig(contextWith({})),
      message: { from: "a@b.c", to: "d@e.f", subject: "s", html: "x", text: "x" },
      fetchImpl: (() => { throw new Error("must not fetch"); }) as unknown as typeof fetch,
    })).rejects.toBeInstanceOf(ComplexFactsEmailError);
  });
});

describe("Complex Facts issue import", () => {
  test("forces draft, fixes slug and rewrites chart paths", async () => {
    const { prepareComplexFactsIssue } = await import("~/lib/complex-facts/issue-import");
    const result = prepareComplexFactsIssue({
      slug: "numero-1",
      markdown: "---\ntitle: Uno\ndate: 2026-12-01\ndraft: false\nslug: otro\n---\n\nTexto [1].\n\n![Paro](grafico-1.svg \"Fuente: INE\")\n\n## Fuentes\n\n1. INE\n",
      assetNames: ["grafico-1.svg", "sin-usar.png"],
    });
    expect(result.markdown).toContain("draft: true");
    expect(result.markdown).toContain("slug: numero-1");
    expect(result.markdown).toContain("](/api/images/complex-facts/numero-1/grafico-1.svg \"Fuente: INE\")");
    expect(result.assets).toEqual(["grafico-1.svg"]);
  });

  test("rejects unsafe SVGs, bad slugs and missing charts", async () => {
    const mod = await import("~/lib/complex-facts/issue-import");
    expect(() => mod.assertSafeComplexFactsSvg("a.svg", "<svg><script>x</script></svg>")).toThrow(mod.ComplexFactsIssueError);
    expect(() => mod.assertSafeComplexFactsSvg("a.svg", "<svg onload=\"x()\"/>")).toThrow(mod.ComplexFactsIssueError);
    expect(() => mod.assertSafeComplexFactsSvg("a.svg", "<svg><image href=\"https://x.y/a.png\"/></svg>")).toThrow(mod.ComplexFactsIssueError);
    expect(() => mod.assertSafeComplexFactsSvg("a.svg", "<svg xmlns=\"http://www.w3.org/2000/svg\"><rect/></svg>")).not.toThrow();
    const md = "---\ntitle: T\ndate: 2026-12-01\n---\n![x](falta.png)\n";
    expect(() => mod.prepareComplexFactsIssue({ slug: "../x", markdown: md, assetNames: [] })).toThrow(mod.ComplexFactsIssueError);
    expect(() => mod.prepareComplexFactsIssue({ slug: "ok", markdown: md, assetNames: [] })).toThrow(mod.ComplexFactsIssueError);
  });
});

describe("Complex Facts archive from the Substack posts", () => {
  test("archive posts appear under short slugs with working images", async () => {
    const { LocalStorageAdapter } = await import("~/lib/content-engine/storage/local-adapter");
    const { COMPLEX_FACTS_ARCHIVE } = await import("~/lib/complex-facts/config");
    const storage = new LocalStorageAdapter(`${process.cwd()}/content`);
    const posts = await loadComplexFactsPosts(storage);
    const index = buildComplexFactsIndex(posts, config);
    for (const entry of COMPLEX_FACTS_ARCHIVE) {
      expect(index.posts.some((post) => post.slug === entry.slug)).toBe(true);
    }
    const first = buildComplexFactsPost(posts, COMPLEX_FACTS_ARCHIVE[0].slug, config);
    expect(first?.issueNumber).toBe(1);
    expect(first?.post.canonicalUrl).toBe(`https://facts.victoriano.me/${COMPLEX_FACTS_ARCHIVE[0].slug}`);
    expect(first?.post.contentHtml).toContain(`blog/${COMPLEX_FACTS_ARCHIVE[0].blogSlug}/image-0`);
  });

  test("the general blog hides them by default, with an explicit opt-out", async () => {
    const { withoutComplexFactsArchive, COMPLEX_FACTS_ARCHIVE } = await import("~/lib/complex-facts/config");
    const posts = [{ slug: COMPLEX_FACTS_ARCHIVE[1].blogSlug }, { slug: "2024/1/1/otro" }];
    expect(withoutComplexFactsArchive(posts, contextWith({}))).toEqual([{ slug: "2024/1/1/otro" }]);
    expect(withoutComplexFactsArchive(posts, contextWith({ COMPLEX_FACTS_ARCHIVE_SEPARATED: "true" })))
      .toEqual([{ slug: "2024/1/1/otro" }]);
    expect(withoutComplexFactsArchive(posts, contextWith({ COMPLEX_FACTS_ARCHIVE_SEPARATED: "false" })))
      .toHaveLength(2);
  });
});

describe("Complex Facts archive clean-up", () => {
  test("drops private Notion links and absolutises CMS image paths", async () => {
    const { sanitizeComplexFactsHtml, sanitizeComplexFactsMarkdown, isPrivateNotionUrl } =
      await import("~/lib/complex-facts/sanitize");
    const media = "https://photos.victoriano.me";
    expect(isPrivateNotionUrl("https://app.notion.com/p/abc#x")).toBe(true);
    expect(isPrivateNotionUrl("https://www.notion.so/abc")).toBe(true);
    expect(isPrivateNotionUrl("https://victoriano.notion.site/abc")).toBe(false);
    const html = sanitizeComplexFactsHtml(
      '<p>Antes</p>\n<p><a href="https://app.notion.com/p/e7#a5" target="_blank">bookmark</a></p>\n' +
      '<p>Ver <a href="https://www.notion.so/x">nota</a> y <a href="https://www.ine.es">INE</a></p>' +
      '<img src="/api/images/blog/a/image-01.jpg"><img src="complex-facts/n/g.svg">',
      media,
    );
    expect(html).not.toContain("notion");
    expect(html).not.toContain("bookmark");
    expect(html).toContain("Ver nota y <a href=\"https://www.ine.es\">INE</a>");
    expect(html).toContain('src="https://photos.victoriano.me/api/images/blog/a/image-01.jpg"');
    expect(html).toContain('src="https://photos.victoriano.me/api/images/complex-facts/n/g.svg"');
    const md = sanitizeComplexFactsMarkdown(
      "Uno\n\n[bookmark](https://app.notion.com/p/e7#a5)\n\n[nota](https://notion.so/x) " +
      "![](/api/images/blog/a/image-01.jpg \"text-width\")",
      media,
    );
    expect(md).not.toContain("notion");
    expect(md).toContain("nota ![](https://photos.victoriano.me/api/images/blog/a/image-01.jpg \"text-width\")");
  });

  test("the real archive serves no Notion link and only absolute images", async () => {
    const { LocalStorageAdapter } = await import("~/lib/content-engine/storage/local-adapter");
    const storage = new LocalStorageAdapter(`${process.cwd()}/content`);
    const posts = await loadComplexFactsPosts(storage);
    const index = buildComplexFactsIndex(posts, config);
    for (const summary of index.posts) {
      for (const locale of ["es", "en"] as const) {
        const post = buildComplexFactsPost(posts, summary.slug, config, { locale })!.post;
        const serialized = JSON.stringify(post);
        expect(serialized).not.toMatch(/notion\.(?:so|com)/);
        expect(post.contentMarkdown).not.toMatch(/\]\(\/api\/images\//);
        expect(post.contentHtml).not.toMatch(/\s(?:src|href)="\/(?!\/)/);
        if (post.coverUrl) expect(post.coverUrl).toStartWith("https://photos.victoriano.me/");
      }
    }
  });
});

describe("Complex Facts bilingual issues", () => {
  test("Spanish is the default, English lives under /en/ with alternates", async () => {
    const storage = seededStorage();
    storage.files.set(
      "complex-facts/publicado/index.en.md",
      "---\ntitle: Published issue\nlocale: en\ncover: /api/images/complex-facts/publicado/01-en.png\n---\n\nEnglish text.\n",
    );
    const posts = await loadComplexFactsPosts(storage);
    const es = buildComplexFactsPost(posts, "publicado", config)!.post;
    const en = buildComplexFactsPost(posts, "publicado", config, { locale: "en" })!.post;
    expect(es.title).toBe("Número publicado");
    expect(en.title).toBe("Published issue");
    expect(en.contentHtml).toContain("English text.");
    expect(es.canonicalUrl).toBe("https://facts.victoriano.me/publicado");
    expect(en.canonicalUrl).toBe("https://facts.victoriano.me/en/publicado");
    expect(en.alternateUrls).toEqual({
      es: "https://facts.victoriano.me/publicado",
      en: "https://facts.victoriano.me/en/publicado",
    });
    const enIndex = buildComplexFactsIndex(posts, config, "en");
    expect(en.coverUrl).toContain("/publicado/01-en.png");
    expect(es.coverUrl).not.toBe(en.coverUrl);
    expect(enIndex.posts[0].coverUrl).toBe(en.coverUrl);
    expect(enIndex.site.blogUrl).toBe("https://facts.victoriano.me/en/");
    expect(enIndex.posts.map((post) => post.slug)).toEqual(["publicado"]);
  });

  test("a Spanish-only issue points both alternates at the Spanish URL", async () => {
    const posts = await loadComplexFactsPosts(seededStorage());
    const en = buildComplexFactsPost(posts, "publicado", config, { locale: "en" })!.post;
    expect(en.isFallback).toBe(true);
    expect(en.canonicalUrl).toBe("https://facts.victoriano.me/publicado");
    expect(en.alternateUrls.en).toBe("https://facts.victoriano.me/publicado");
  });

  test("the subscription is reported closed until email is configured", async () => {
    const { isComplexFactsSubscriptionOpen } = await import("~/lib/complex-facts/newsletter.server");
    expect(isComplexFactsSubscriptionOpen(
      resolveComplexFactsNewsletterConfig(contextWith({ NEWSLETTER_TOKEN_SECRET: SECRET }), request),
    )).toBe(false);
    expect(isComplexFactsSubscriptionOpen(resolveComplexFactsNewsletterConfig(contextWith({
      NEWSLETTER_TOKEN_SECRET: SECRET,
      COMPLEX_FACTS_EMAIL_ENABLED: "true",
      COMPLEX_FACTS_CF_ACCOUNT_ID: "acc",
      COMPLEX_FACTS_CF_EMAIL_TOKEN: "tok",
      COMPLEX_FACTS_FROM_EMAIL: "facts@victoriano.me",
    }), request))).toBe(true);
  });
});

describe("Complex Facts admin editor", () => {
  test("creates drafts, keeps state on save and adds an optional English edition", async () => {
    const { saveComplexFactsIssue, loadComplexFactsIssueSource, listComplexFactsIssues } =
      await import("~/lib/complex-facts/editor.server");
    const storage = seededStorage();
    await saveComplexFactsIssue(storage, {
      slug: "nuevo",
      date: "2026-12-20",
      create: true,
      editions: { es: { title: "Nuevo número", description: "", content: "Hola." } },
    });
    let source = await loadComplexFactsIssueSource(storage, "nuevo");
    expect(source?.draft).toBe(true);
    expect(source?.sourceLocale).toBe("es");
    expect(buildComplexFactsPost(await loadComplexFactsPosts(storage), "nuevo", config)).toBeNull();

    const saved = await saveComplexFactsIssue(storage, {
      slug: "publicado",
      date: "2026-12-01",
      create: false,
      editions: {
        es: { title: "Número publicado", description: "Entradilla", content: "Texto editado." },
        en: { title: "Published issue", description: "", content: "English." },
      },
    });
    expect(saved.draft).toBe(false);
    expect(saved.written).toEqual([
      "complex-facts/publicado/index.md",
      "complex-facts/publicado/index.en.md",
    ]);
    source = await loadComplexFactsIssueSource(storage, "publicado");
    expect(source?.editions.en?.title).toBe("Published issue");
    expect(String(storage.files.get("complex-facts/publicado/index.md"))).toContain("draft: false");
    expect(String(storage.files.get("complex-facts/publicado/index.en.md"))).not.toContain("draft");

    const list = await listComplexFactsIssues(storage);
    expect(list.find((issue) => issue.slug === "nuevo")?.draft).toBe(true);
    expect(list.find((issue) => issue.slug === "publicado")?.locales.sort()).toEqual(["en", "es"]);
  });

  test("rejects duplicates, archive slugs, bad dates, unsafe uploads and missing charts", async () => {
    const { saveComplexFactsIssue, uploadComplexFactsAsset } =
      await import("~/lib/complex-facts/editor.server");
    const { COMPLEX_FACTS_ARCHIVE } = await import("~/lib/complex-facts/config");
    const storage = seededStorage();
    const es = { title: "T", description: "", content: "" };
    await expect(saveComplexFactsIssue(storage, { slug: "publicado", date: "2026-12-01", create: true, editions: { es } }))
      .rejects.toThrow("Ya existe");
    await expect(saveComplexFactsIssue(storage, { slug: COMPLEX_FACTS_ARCHIVE[0].slug, date: "2026-12-01", create: true, editions: { es } }))
      .rejects.toThrow("archivo");
    await expect(saveComplexFactsIssue(storage, { slug: "x", date: "ayer", create: true, editions: { es } }))
      .rejects.toThrow("fecha");
    await expect(saveComplexFactsIssue(storage, {
      slug: "borrador",
      date: "2026-12-01",
      create: false,
      editions: { es: { title: "B", description: "", content: "![](falta.svg)" } },
    })).rejects.toThrow("Missing asset");
    const evil = new TextEncoder().encode('<svg onload="alert(1)"></svg>').buffer;
    await expect(uploadComplexFactsAsset(storage, "borrador", { name: "g.svg", bytes: evil }))
      .rejects.toThrow("unsafe");
    await expect(uploadComplexFactsAsset(storage, "borrador", { name: "../x.svg", bytes: evil }))
      .rejects.toThrow("Unsupported");
    const ok = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>').buffer;
    expect(await uploadComplexFactsAsset(storage, "borrador", { name: "g.svg", bytes: ok }))
      .toBe("complex-facts/borrador/g.svg");
    expect(await isPublishedComplexFactsAsset(storage, "complex-facts/borrador/g.svg")).toBe(false);
  });
});

test("older image endpoints cannot serve stored draft assets by their public file names", async () => {
  const { issueStorage } = await import("~/lib/complex-facts/asset-storage.server");
  const { loadComplexFactsIssueSource, uploadComplexFactsAsset } = await import("~/lib/complex-facts/editor.server");
  const underlying = new MemoryStorage();
  const storage = issueStorage(underlying);
  const asset = "complex-facts/privado/chart.png";
  const article = "complex-facts/privado/index.md";
  const png = new Uint8Array([137,80,78,71]).buffer;
  await storage.put(article, markdown("privado", "La pregunta", "draft: true\n"));
  await uploadComplexFactsAsset(storage, "privado", { name: "chart.png", bytes: png });
  expect(await underlying.get(asset)).toBeNull();
  expect(await underlying.get(asset + ".cfasset")).toEqual(png);
  expect(await storage.get(asset)).toEqual(png);
  expect(await isPublishedComplexFactsAsset(storage, asset)).toBe(false);
  expect((await loadComplexFactsIssueSource(storage, "privado"))?.assets).toEqual(["chart.png"]);
  expect((await storage.listRecursive("complex-facts")).some(f => f.path === asset)).toBe(true);
  await storage.put(article, markdown("privado", "La pregunta", "draft: false\n"));
  expect(await isPublishedComplexFactsAsset(storage, asset)).toBe(true);
  await storage.put("blog/archivo/mapa.jpg", png);
  expect(await underlying.get("blog/archivo/mapa.jpg")).toEqual(png);
});

test("publication changes only the reviewed issue, without a mailing or a blog entry", async () => {
  const { changeComplexFactsVisibility, loadComplexFactsIssueSource } = await import("~/lib/complex-facts/editor.server");
  const storage = seededStorage();
  const load = () => loadComplexFactsIssueSource(storage, "borrador");
  const first = await load();
  const originalKeys = [...storage.files.keys()];
  expect(first?.draft).toBe(true);
  await expect(changeComplexFactsVisibility(storage, "borrador", "publish", "stale")).rejects.toThrow();
  await changeComplexFactsVisibility(storage, "borrador", "publish", first!.revision);
  const visible = await load();
  expect(visible?.draft).toBe(false);
  expect(visible?.editions).toEqual(first?.editions);
  expect(await isPublishedComplexFactsAsset(storage, "complex-facts/borrador/grafico.png")).toBe(true);
  await expect(changeComplexFactsVisibility(storage, "borrador", "publish", first!.revision)).rejects.toThrow();
  await changeComplexFactsVisibility(storage, "borrador", "withdraw", visible!.revision);
  expect((await load())?.draft).toBe(true);
  expect([...storage.files.keys()]).toEqual(originalKeys);
  expect((await scanBlog(storage)).map(post => post.slug)).toEqual(["hola"]);
  await storage.put("complex-facts/borrador/index.md", markdown("borrador", "New", "draft: true\n", ""));
  await expect(changeComplexFactsVisibility(storage, "borrador", "publish", (await load())!.revision)).rejects.toThrow();
  await storage.put("complex-facts/borrador/index.md", markdown("borrador", "New", "draft: true\n",
    "![chart](/api/images/complex-facts/borrador/missing.png)"));
  await expect(changeComplexFactsVisibility(storage, "borrador", "publish", (await load())!.revision)).rejects.toThrow();
});

test("the public blog index and its tag counts use only visible galleries and photos", async () => {
  const { publicGalleryList } = await import("~/lib/content-engine/indexer");
  const sample = {
    id: "gallery", slug: "gallery", title: "Test", path: "gallery",
    photoCount: 2, lastModified: new Date(), hasCustomMetadata: true,
    classificationHint: "internal", cover: "gallery/hide.png",
    photos: [
      { path: "gallery/hide.png", hidden: true },
      { path: "gallery/show.png" },
    ],
  } as import("~/lib/content-engine/types").Gallery;
  const visible = publicGalleryList([sample, { ...sample, private: true }, { ...sample, password: "example" }]);
  expect(visible).toHaveLength(1);
  expect(visible[0]?.cover).toBe("gallery/show.png");
  expect(visible[0]?.photoCount).toBe(1);
  expect(visible[0]?.classificationHint).toBeUndefined();
  expect(sample.photos).toHaveLength(2);
});
