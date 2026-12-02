import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { KeyVaultPanel } from "@/components/creator/KeyVaultPanel";
import { PrivateStoragePanel } from "@/components/creator/PrivateStoragePanel";
import { fetchApi } from "@/lib/serverApi";
import type { CreatorSpacesStatus } from "@/lib/spaces";
import { CreatorSettingsPanel } from "./CreatorSettingsPanel";

export const metadata: Metadata = { title: "Creator settings" };

export interface OwnCreator {
  did: string;
  handle: string | null;
  displayName: string | null;
  bio: string | null;
  website: string | null;
  avatarUrl: string | null;
  bannerUrl: string | null;
  siteAvatarUrl: string | null;
  siteBannerUrl: string | null;
  status: string;
  verificationStatus: string;
  createdAt: string;
  updatedAt: string;
}

export default async function CreatorSettingsPage() {
  // `/creators/me` is always the caller's own account — there is no way to
  // load another creator's edit surface (ownership by construction).
  const res = await fetchApi("/creators/me");
  if (res.status === 404) {
    redirect("/become-a-creator");
  }
  if (!res.ok) {
    throw new Error(`Failed to load /creators/me: ${res.status}`);
  }
  const creator = (await res.json()) as OwnCreator;
  // Spaces step 05b. The route exists only while Spaces is enabled; any
  // other answer just hides the panel.
  const spacesRes = await fetchApi("/creators/me/spaces");
  const spaces = spacesRes.ok ? ((await spacesRes.json()) as CreatorSpacesStatus) : null;

  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <h1 className="font-display text-2xl font-bold tracking-tight">Creator settings</h1>
      <CreatorSettingsPanel creator={creator} />
      {spaces && <PrivateStoragePanel status={spaces} returnTo="/creator/settings" />}
      {spaces?.available && spaces.permission === "granted" && spaces.keyVault && <KeyVaultPanel vault={spaces.keyVault} />}
    </div>
  );
}
