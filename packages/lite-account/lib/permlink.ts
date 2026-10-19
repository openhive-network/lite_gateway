/**
 * Permlinks for bridged comments, minted client-side:
 *   reply (instant-comment spec §B.1): re-<parent-author>-<parent-permlink prefix>-<content-hash prefix><random>
 *   root post (Hive title-slug convention): <title slug>-<content-hash prefix><random>,
 *     or just <content-hash prefix><random> when the title slugs to nothing
 * Hive permlinks: lowercase a-z, 0-9, '-'; up to 256 chars; unique per (author, permlink).
 */
const MAX_PARENT_SLUG = 60;
const MAX_TITLE_SLUG = 60;
const HASH_PREFIX = 6;
const RANDOM_SUFFIX = 4;
const ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

function slug(text: string, max: number): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/g, '');
}

function randomSuffix(length: number): string {
  const buf = new Uint8Array(length);
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => ALPHABET[b % ALPHABET.length] ?? 'a').join('');
}

export function mintReplyPermlink(parentAuthor: string, parentPermlink: string, contentHashHex: string): string {
  const parent = slug(`${parentAuthor}-${parentPermlink}`, MAX_PARENT_SLUG);
  return `re-${parent}-${contentHashHex.slice(0, HASH_PREFIX)}${randomSuffix(RANDOM_SUFFIX)}`;
}

export function mintRootPermlink(title: string, contentHashHex: string): string {
  const unique = `${contentHashHex.slice(0, HASH_PREFIX)}${randomSuffix(RANDOM_SUFFIX)}`;
  const titleSlug = slug(title, MAX_TITLE_SLUG);
  return titleSlug ? `${titleSlug}-${unique}` : unique;
}

/** Root post (`parent_author === ''`) → title-slug form; anything else → `re-` reply form. */
export function mintPermlink(
  comment: { parent_author: string; parent_permlink: string; title: string },
  contentHashHex: string
): string {
  return comment.parent_author === ''
    ? mintRootPermlink(comment.title, contentHashHex)
    : mintReplyPermlink(comment.parent_author, comment.parent_permlink, contentHashHex);
}

export function isValidPermlink(permlink: string): boolean {
  return /^[a-z0-9-]{1,256}$/.test(permlink);
}
