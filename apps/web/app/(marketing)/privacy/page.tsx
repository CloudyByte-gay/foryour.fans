import type { Metadata } from "next";
import { LegalPage } from "@/components/marketing/LegalPage";

export const metadata: Metadata = {
  title: "Privacy Policy",
  description: "Placeholder Privacy Policy for foryour.fans, pending legal review.",
  alternates: { canonical: "/privacy" },
  robots: { index: false },
};

export default function PrivacyPage() {
  return (
    <LegalPage
      title="Privacy Policy"
      lastUpdated="September 2026"
      intro="This will describe what data foryour.fans collects, why, and how it is handled. The sections below are placeholders for a completed policy."
      sections={[
        {
          heading: "Data from your Bluesky identity",
          body: "Your handle, display name, avatar and banner are cached from your public Bluesky profile (an AT Protocol identity). Your DID is stored to identify your account. These public profile fields are owned by your PDS, not by foryour.fans.",
        },
        {
          heading: "Data foryour.fans holds privately",
          body: "Subscription and billing records, entitlements, and (for creators) verification and payout status are stored in foryour.fans' own database and are never written to the public network.",
        },
        {
          heading: "Subscriber-only content",
          body: "Subscriber-only posts and media are never published as public records. By default foryour.fans stores them in its own private database. Where a creator uses private storage in their own AT Protocol account, foryour.fans encrypts the posts before storing them there and keeps the keys; the account's host stores the encrypted copy and can see that posts exist and when they were posted, but not what they say. Either way, foryour.fans can read subscriber-only content to show it to entitled subscribers and for moderation. Anyone who has already seen or saved a post keeps what they saw; ending a subscription or deleting a post stops access from then on.",
        },
        {
          heading: "What is public by design",
          body: "Anything you publish as a public post is an AT Protocol record on the open network — including Bluesky — and can be read and copied by other apps. Subscriber-only content is not public.",
        },
        {
          heading: "Your choices",
          body: "How to refresh cached profile data, deactivate your account, and the limits of deletion for records in your own repository will be described here.",
        },
      ]}
    />
  );
}
