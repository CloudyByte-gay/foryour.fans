"use client";

import { useState } from "react";
import { Badge, Button, Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui";
import {
  moveCopy,
  startSpacesConsent,
  STORAGE_COPY,
  UNAVAILABLE_COPY,
  type CreatorSpacesStatus,
} from "@/lib/spaces";

/**
 * Spaces step 05b: where a creator's subscriber-only posts are stored, the
 * permission private storage needs, and how moving existing posts is going.
 * Says who can read the posts in plain words; never shows space references.
 */
export function PrivateStoragePanel({ status, returnTo }: { status: CreatorSpacesStatus; returnTo: string }) {
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inYourAccount = status.newPostsStoredIn === "your-account" || status.move.status === "done";
  const move = moveCopy(status.move);

  async function askPermission() {
    setStarting(true);
    setError(null);
    const outcome = await startSpacesConsent(returnTo);
    if (!outcome.ok) {
      setError(outcome.message);
      setStarting(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Where your subscriber-only posts are stored</CardTitle>
        <CardDescription>
          {inYourAccount ? "In your own account, encrypted." : "With foryour.fans, privately."}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {inYourAccount ? (
          <>
            <p>{STORAGE_COPY.yourAccount}</p>
            <p>{STORAGE_COPY.yourAccountAccess}</p>
          </>
        ) : (
          <p>{STORAGE_COPY.foryourFans}</p>
        )}
        <p className="text-muted">{STORAGE_COPY.afterAccessEnds}</p>

        {move && (
          <p role="status" className="rounded-md bg-surface-muted p-3">
            {move}
          </p>
        )}

        {!status.available ? (
          status.unavailableReason && <p className="text-muted">{UNAVAILABLE_COPY[status.unavailableReason]}</p>
        ) : status.permission === "granted" ? (
          <p className="flex items-center gap-2">
            <Badge variant="success">Permission given</Badge>
            <span className="text-muted">foryour.fans can manage private storage in your account.</span>
          </p>
        ) : (
          <div className="space-y-2">
            <p>
              {status.permission === "sign-in-expired"
                ? "Your sign-in with your account has expired. Sign in again to keep private storage working."
                : "To store subscriber-only posts in your own account, foryour.fans needs your permission to create and manage a private area there. You'll go to your account's sign-in page to approve it, then come back here."}
            </p>
            <Button onClick={askPermission} disabled={starting}>
              {status.permission === "sign-in-expired" ? "Sign in again" : "Give permission"}
            </Button>
            {error && (
              <p role="alert" className="text-danger">
                {error}
              </p>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
