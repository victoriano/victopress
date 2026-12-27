/**
 * Content Indexer
 * 
 * Main entry point for the content engine.
 * Generates the full content index (index.json).
 */

import type { ContentIndex, Gallery, StorageAdapter } from "./types";
import { scanGalleries, type PhotoCache } from "./gallery-scanner";
import {
  scanBlog,
  scanBlogPost,
  filterPublishedPosts,
  normalizeBlogSlug,
} from "./blog-scanner";
import { buildTagIndex } from "./tag-indexer";
import { sortByDateDesc } from "./utils";

/** Share the same visible content between the public counts, tags and listings. */
export function publicGalleryList(galleries: Gallery[]): Gallery[] {
  return galleries
    .filter((gallery) => !gallery.private && !gallery.password)
    .map(({ classificationHint, password, photos, cover, ...gallery }) => {
      const shown = photos.filter((photo) => !photo.hidden);
      const coverIsHidden = cover && photos.some((photo) => photo.hidden && photo.path === cover);
      return {
        ...gallery,
        cover: coverIsHidden ? shown[0]?.path : cover,
        photos: shown,
        photoCount: shown.length,
      };
    });
}

/**
 * Generate the complete content index
 */
export async function generateContentIndex(
  storage: StorageAdapter,
  photoCache?: PhotoCache,
): Promise<ContentIndex> {
  // Scan all content
  const [allGalleries, allPosts] = await Promise.all([
    scanGalleries(storage, photoCache),
    scanBlog(storage),
  ]);

  // Filter for public content
  const publicGalleries = publicGalleryList(allGalleries);
  const publishedPosts = filterPublishedPosts(allPosts);

  // Sort by date (most recent first)
  const sortedGalleries = sortByDateDesc(publicGalleries);
  const sortedPosts = sortByDateDesc(publishedPosts);

  // Build tag index
  const tags = buildTagIndex(publicGalleries, publishedPosts);

  // Calculate stats
  const totalPhotos = publicGalleries.reduce(
    (sum, gallery) => sum + gallery.photos.length,
    0
  );

  const index: ContentIndex = {
    galleries: sortedGalleries,
    posts: sortedPosts,
    tags,
    lastUpdated: new Date(),
    stats: {
      totalGalleries: publicGalleries.length,
      totalPhotos,
      totalPosts: publishedPosts.length,
      totalTags: tags.length,
    },
  };

  return index;
}

/**
 * Get a single gallery by slug
 */
export async function getGalleryBySlug(
  storage: StorageAdapter,
  slug: string
): Promise<Awaited<ReturnType<typeof scanGalleries>>[number] | null> {
  const galleries = await scanGalleries(storage);
  return galleries.find((g) => g.slug === slug) || null;
}

/**
 * Get a single post by slug
 */
export async function getPostBySlug(
  storage: StorageAdapter,
  slug: string
): Promise<Awaited<ReturnType<typeof scanBlog>>[number] | null> {
  const normalizedSlug = normalizeBlogSlug(slug);
  if (!normalizedSlug) return null;

  const directPost = await scanBlogPost(storage, normalizedSlug);
  if (directPost?.slug === normalizedSlug) return directPost;

  // Preserve compatibility with uncommon legacy layouts where the frontmatter
  // slug does not match the containing folder or flat filename.
  const posts = await scanBlog(storage);
  return posts.find((p) => p.slug === normalizedSlug) || null;
}
