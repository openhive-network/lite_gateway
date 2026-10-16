/**
 * Lite-account names: the grammar the lite_account app enforces is hived's own account-name
 * grammar (`check_account_name`: 3..16 chars, dot-separated segments of at least 3 chars,
 * each starting with a letter and ending with a letter or digit, hyphens allowed inside), so
 * a lite name can be carried over to L1 at graduation. The app also refuses the name of an L1
 * account that exists at registration time. Plus an adjective-noun-number generator so users
 * need not pick one.
 */
export const LITE_NAME_PATTERN = /^(?=.{3,16}$)[a-z][a-z0-9-]+[a-z0-9](\.[a-z][a-z0-9-]+[a-z0-9])*$/;
export const LITE_DID_PREFIX = 'did:lite:';

export function isValidLiteName(name: string): boolean {
  return LITE_NAME_PATTERN.test(name);
}

export function liteDid(name: string): string {
  return `${LITE_DID_PREFIX}${name}`;
}

const ADJECTIVES = [
  'amber',
  'bold',
  'brave',
  'bright',
  'brisk',
  'calm',
  'clever',
  'cosmic',
  'crisp',
  'daring',
  'eager',
  'fair',
  'fleet',
  'gentle',
  'glad',
  'golden',
  'happy',
  'hardy',
  'humble',
  'jolly',
  'keen',
  'kind',
  'lively',
  'lucky',
  'merry',
  'mighty',
  'nimble',
  'noble',
  'plucky',
  'proud',
  'quick',
  'quiet',
  'rapid',
  'rosy',
  'shiny',
  'silver',
  'smart',
  'snowy',
  'sunny',
  'swift',
  'tidy',
  'trusty',
  'vivid',
  'warm',
  'wise',
  'witty',
  'zesty'
];

const NOUNS = [
  'badger',
  'bear',
  'beaver',
  'bison',
  'crane',
  'dolphin',
  'eagle',
  'falcon',
  'ferret',
  'finch',
  'fox',
  'gecko',
  'heron',
  'ibis',
  'jaguar',
  'koala',
  'lemur',
  'lynx',
  'marten',
  'moose',
  'narwhal',
  'newt',
  'ocelot',
  'otter',
  'owl',
  'panda',
  'parrot',
  'pelican',
  'puffin',
  'quail',
  'rabbit',
  'raven',
  'robin',
  'salmon',
  'seal',
  'sparrow',
  'stoat',
  'swan',
  'tapir',
  'tiger',
  'toucan',
  'turtle',
  'walrus',
  'weasel',
  'wombat',
  'wren',
  'yak',
  'zebra'
];

// Generated names must fit the 16-char L1 limit: adjective (<= 5) + '-' + noun (<= 6) + '-' + 3 digits.
const SHORT_ADJECTIVES = ADJECTIVES.filter((w) => w.length <= 5);
const SHORT_NOUNS = NOUNS.filter((w) => w.length <= 6);

/** Uniform random index in [0, n); uses the platform CSPRNG. */
function randomIndex(n: number): number {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return (buf[0] ?? 0) % n;
}

/** e.g. "brave-otter-482" — valid under LITE_NAME_PATTERN (<= 16 chars) by construction. */
export function generateLiteName(): string {
  const adjective = SHORT_ADJECTIVES[randomIndex(SHORT_ADJECTIVES.length)] ?? 'brave';
  const noun = SHORT_NOUNS[randomIndex(SHORT_NOUNS.length)] ?? 'otter';
  const number = 100 + randomIndex(900);
  return `${adjective}-${noun}-${number}`;
}

/** hived's HIVE_MIN/MAX_ACCOUNT_NAME_LENGTH. */
export const L1_NAME_MIN = 3;
export const L1_NAME_MAX = 16;
const L1_SEGMENT = /^[a-z][a-z0-9-]*[a-z0-9]$/;

/**
 * hived's `check_account_name`: 3..16 chars, dot-separated segments of at least 3 chars,
 * each starting with a letter and ending with a letter or digit, hyphens allowed inside.
 */
export function isValidHiveAccountName(name: string): boolean {
  if (name.length < L1_NAME_MIN || name.length > L1_NAME_MAX) return false;
  return name.split('.').every((segment) => segment.length >= 3 && L1_SEGMENT.test(segment));
}

/**
 * A name that is valid in BOTH grammars, so it can be carried over to L1 at graduation. The
 * lite grammar now IS the L1 grammar, so this equals isValidLiteName; kept for callers that
 * distinguish the two concepts.
 */
export function isGraduatableLiteName(name: string): boolean {
  return isValidLiteName(name) && isValidHiveAccountName(name);
}
