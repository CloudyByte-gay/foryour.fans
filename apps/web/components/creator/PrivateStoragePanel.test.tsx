import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { STORAGE_COPY, UNAVAILABLE_COPY, type CreatorSpacesStatus } from "@/lib/spaces";
import { PrivateStoragePanel } from "./PrivateStoragePanel";

function status(over: Partial<CreatorSpacesStatus> = {}): CreatorSpacesStatus {
  return {
    available: true,
    permission: "granted",
    newPostsStoredIn: "your-account",
    move: { status: "not-started", postsReady: 0, postsTotal: 0, postsHeldBack: 0, switchedAt: null },
    keyVault: null,
    ...over,
  };
}

describe("PrivateStoragePanel", () => {
  it("explains storage in the creator's account, who holds keys, and that saved copies aren't recalled", () => {
    render(<PrivateStoragePanel status={status()} returnTo="/creator/settings" />);
    expect(screen.getByText(STORAGE_COPY.yourAccount)).toBeInTheDocument();
    expect(screen.getByText(STORAGE_COPY.yourAccountAccess)).toBeInTheDocument();
    expect(screen.getByText(STORAGE_COPY.afterAccessEnds)).toBeInTheDocument();
    expect(screen.getByText("Permission given")).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("asks for permission when it hasn't been given, and to sign in again when it expired", () => {
    const { rerender } = render(<PrivateStoragePanel status={status({ permission: "not-granted" })} returnTo="/x" />);
    expect(screen.getByRole("button", { name: "Give permission" })).toBeInTheDocument();
    rerender(<PrivateStoragePanel status={status({ permission: "sign-in-expired" })} returnTo="/x" />);
    expect(screen.getByRole("button", { name: "Sign in again" })).toBeInTheDocument();
  });

  it("keeps posts described as private with foryour.fans when unavailable, with no call to switch hosts", () => {
    render(
      <PrivateStoragePanel
        status={status({ available: false, unavailableReason: "host-not-supported", newPostsStoredIn: "foryour-fans", permission: "not-granted" })}
        returnTo="/x"
      />,
    );
    expect(screen.getByText(STORAGE_COPY.foryourFans)).toBeInTheDocument();
    expect(screen.getByText(UNAVAILABLE_COPY["host-not-supported"])).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/at:space|did:|PDS|alpha/i);
  });

  it("shows the move's progress and held-back posts", () => {
    const { rerender } = render(
      <PrivateStoragePanel
        status={status({ newPostsStoredIn: "foryour-fans", move: { status: "copying", postsReady: 3, postsTotal: 5, postsHeldBack: 0, switchedAt: null } })}
        returnTo="/x"
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("3 of 5 copied and checked");
    rerender(
      <PrivateStoragePanel
        status={status({ newPostsStoredIn: "foryour-fans", move: { status: "needs-attention", postsReady: 4, postsTotal: 5, postsHeldBack: 1, switchedAt: null } })}
        returnTo="/x"
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("1 post can't be moved yet");
  });
});
