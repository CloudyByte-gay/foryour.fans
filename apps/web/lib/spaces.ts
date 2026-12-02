import { apiFetch } from "@/lib/apiFetch";
import { csrfHeaders } from "@/lib/csrf";
import { storePostLoginNext } from "@/lib/nav";

/**
 * Client-safe mirror of `apps/api/src/routes/spacesCreator.ts` (Spaces step
 * 05b): where a creator's subscriber-only posts are stored, whether they've
 * given the permission private storage needs, and how a move of their
 * existing posts is going. The API sends no space references or keys.
 */

export type CreatorMoveStatus = "not-started" | "copying" | "ready" | "switching" | "done" | "needs-attention";

export interface CreatorSpacesStatus {
  available: boolean;
  unavailableReason?: "not-enabled" | "not-in-early-access" | "host-not-supported";
  permission: "granted" | "not-granted" | "sign-in-expired";
  newPostsStoredIn: "your-account" | "foryour-fans";
  move: {
    status: CreatorMoveStatus;
    postsReady: number;
    postsTotal: number;
    postsHeldBack: number;
    switchedAt: string | null;
  };
  /** The creator's key vault; null when private storage isn't available. */
  keyVault: KeyVaultStatus | null;
}

export interface KeyVaultStatus {
  setUp: boolean;
  setUpAt: string | null;
  /** Keys to the creator's subscriber-only posts and media. */
  keys: number;
  /** How many of them have a copy in the vault. */
  inVault: number;
}

export const MIN_VAULT_PASSPHRASE_LENGTH = 12;

/** Plain-language copy for the key vault. Kept here so tests and audits read one place. */
export const KEY_VAULT_COPY = {
  what:
    "Your subscriber-only posts are encrypted. Your key vault keeps a copy of their keys in your own account, locked with a passphrase only you know. With it you can read your own posts without foryour.fans, and we can put your keys back if we ever lose them.",
  host: "Your account's host stores the vault, but can't open it.",
  passphraseWarning:
    "Nobody can recover this passphrase, including foryour.fans. Without it, your vault can't be opened. Use a long passphrase and keep it in a password manager.",
  usOnce:
    "We use your passphrase once, to lock your vault, and never store it. foryour.fans can still read your posts to show them to subscribers; the vault doesn't change that.",
  restore:
    "If foryour.fans has lost some of your keys (for example after restoring from a backup), enter your passphrase to put them back from your vault.",
} as const;

export type VaultOutcome<T> = { ok: true; value: T } | { ok: false; message: string };

async function vaultPost<T>(path: string, passphrase: string): Promise<VaultOutcome<T>> {
  const res = await apiFetch(path, {
    method: "POST",
    headers: { ...(csrfHeaders() as Record<string, string>), "content-type": "application/json" },
    body: JSON.stringify({ passphrase }),
  });
  const body = (await res.json().catch(() => null)) as (T & { error?: { message?: string } }) | null;
  if (!res.ok || !body) return { ok: false, message: body?.error?.message ?? "Something went wrong. Try again." };
  return { ok: true, value: body };
}

/** Sets up (or replaces) the creator's key vault with a new passphrase. */
export function setUpKeyVault(passphrase: string) {
  return vaultPost<KeyVaultStatus & { written: number; failed: number }>("/creators/me/key-vault", passphrase);
}

/** Puts back keys foryour.fans has lost, from the creator's vault. */
export function restoreKeyVault(passphrase: string) {
  return vaultPost<{ restored: number; present: number; unreadable: number; tierMissing: number }>(
    "/creators/me/key-vault/restore",
    passphrase,
  );
}

/** Plain-language copy for where posts are stored. Kept here so tests and audits read one place. */
export const STORAGE_COPY = {
  foryourFans:
    "Your subscriber-only posts are stored by foryour.fans in our private database. They aren't published to your AT Protocol account. Your subscribers can see them, and foryour.fans can access them for moderation.",
  yourAccount:
    "New subscriber-only posts are stored in a private area of your own AT Protocol account, on your account's host. foryour.fans encrypts them before they're stored there and keeps the keys: we decrypt them to show them to your subscribers and for moderation. Your host stores the encrypted posts and can see that they exist and when they were posted, but not what they say.",
  yourAccountAccess:
    "Other apps can only sync them for people foryour.fans confirms have an active subscription, and those apps still need a key from foryour.fans to read them.",
  afterAccessEnds:
    "Anyone who has already seen or saved a post keeps what they saw. Ending a subscription or deleting a post only stops access from then on.",
} as const;

export const UNAVAILABLE_COPY: Record<NonNullable<CreatorSpacesStatus["unavailableReason"]>, string> = {
  "not-enabled": "Private storage in your own account isn't available yet.",
  "not-in-early-access": "Private storage in your own account is in early access and isn't on for your account yet.",
  "host-not-supported":
    "Your account's host doesn't support private storage yet. Your subscriber-only posts stay private with foryour.fans.",
};

export function moveCopy(move: CreatorSpacesStatus["move"]): string | null {
  switch (move.status) {
    case "not-started":
      return null;
    case "copying":
      return `We're copying your existing subscriber-only posts into your private storage: ${move.postsReady} of ${move.postsTotal} copied and checked. Nothing changes for your subscribers until the move is finished.`;
    case "ready":
      return "Your existing posts are copied and checked. We'll switch them over shortly; nothing changes for your subscribers.";
    case "switching":
      return "We're switching your posts over. Posting and editing are paused for a minute or two.";
    case "done":
      return move.switchedAt
        ? `Your subscriber-only posts have been stored in your account since ${new Date(move.switchedAt).toLocaleDateString()}.`
        : "Your subscriber-only posts are stored in your account.";
    case "needs-attention":
      return `${move.postsHeldBack} ${move.postsHeldBack === 1 ? "post can't" : "posts can't"} be moved yet (for example, videos over 5 MB). ${move.postsHeldBack === 1 ? "It stays" : "They stay"} private with foryour.fans.`;
  }
}

export type ConsentOutcome = { ok: true } | { ok: false; message: string };

/**
 * Sends the creator to their account's sign-in page to approve the private
 * storage permission, returning here afterwards.
 */
export async function startSpacesConsent(returnTo: string): Promise<ConsentOutcome> {
  const res = await apiFetch("/creators/me/spaces/consent", { method: "POST", headers: csrfHeaders() });
  const body = (await res.json().catch(() => null)) as { redirectUrl?: string; error?: { message?: string } } | null;
  if (!res.ok || !body?.redirectUrl) {
    return { ok: false, message: body?.error?.message ?? "Couldn't start the permission request. Try again." };
  }
  storePostLoginNext(returnTo);
  window.location.assign(body.redirectUrl);
  return { ok: true };
}
