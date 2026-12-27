/**
 * API Route: Content Index
 * 
 * GET /api/content
 * Returns the full content index (galleries, posts, tags)
 */

import { json } from "@remix-run/cloudflare";
import type { LoaderFunctionArgs } from "@remix-run/cloudflare";
import { buildTagIndex, generateContentIndex, getStorage } from "~/lib/content-engine";
import { readContentIndex, buildPhotoCacheFromIndex } from "~/lib/content-engine/content-index";
import { withoutComplexFactsArchive } from "~/lib/complex-facts/config";

export async function loader({ context }: LoaderFunctionArgs) {
  const storage = getStorage(context);
  
  try {
    // Avoid re-reading the image bytes of every gallery to filter the blog.
    const cache = buildPhotoCacheFromIndex(await readContentIndex(storage));
    const fullIndex = await generateContentIndex(storage, cache);
    // Complex Facts archive posts live on facts.victoriano.me, not here.
    const posts = withoutComplexFactsArchive(fullIndex.posts, context);
    const tags = posts.length === fullIndex.posts.length
      ? fullIndex.tags
      : buildTagIndex(fullIndex.galleries, posts);
    const index = {
      ...fullIndex, posts, tags,
      stats: { ...fullIndex.stats, totalPosts: posts.length, totalTags: tags.length },
    };
    
    return json(index, {
      headers: {
        "Cache-Control": "public, max-age=60, s-maxage=300",
      },
    });
  } catch (error) {
    console.error("Failed to generate content index:", error);
    return json(
      { error: "Failed to load content" },
      { status: 500 }
    );
  }
}
