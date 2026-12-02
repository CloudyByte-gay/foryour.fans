import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { KEY_VAULT_COPY } from "@/lib/spaces";
import { KeyVaultPanel } from "./KeyVaultPanel";

const refreshMock = vi.fn();
const apiFetchMock = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: refreshMock }) }));
vi.mock("@/lib/apiFetch", () => ({ apiFetch: (...a: unknown[]) => apiFetchMock(...a) }));
vi.mock("@/lib/csrf", () => ({ csrfHeaders: () => ({ "x-csrf-token": "t" }) }));

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

beforeEach(() => {
  refreshMock.mockReset();
  apiFetchMock.mockReset();
});

describe("KeyVaultPanel", () => {
  it("explains the vault and asks for a passphrase twice before setting it up", async () => {
    apiFetchMock.mockResolvedValue(json(200, { setUp: true, setUpAt: "2026-12-02T00:00:00Z", keys: 3, inVault: 3, written: 3, failed: 0 }));
    render(<KeyVaultPanel vault={{ setUp: false, setUpAt: null, keys: 3, inVault: 0 }} />);
    expect(screen.getByText(KEY_VAULT_COPY.what)).toBeInTheDocument();
    expect(screen.getByText(KEY_VAULT_COPY.passphraseWarning)).toBeInTheDocument();

    const submit = screen.getByRole("button", { name: "Set up key vault" });
    expect(submit).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Vault passphrase"), { target: { value: "short" } });
    expect(screen.getByText(/At least 12 characters/)).toHaveClass("text-danger");
    fireEvent.change(screen.getByLabelText("Vault passphrase"), { target: { value: "a long creator passphrase" } });
    fireEvent.change(screen.getByLabelText("Type it again"), { target: { value: "a long creator passphras" } });
    expect(screen.getByText("The passphrases don't match.")).toBeInTheDocument();
    expect(submit).toBeDisabled();

    fireEvent.change(screen.getByLabelText("Type it again"), { target: { value: "a long creator passphrase" } });
    fireEvent.click(submit);
    await waitFor(() => expect(screen.getByText("Your vault is set up and holds all your keys.")).toBeInTheDocument());
    const [path, init] = apiFetchMock.mock.calls[0]!;
    expect(path).toBe("/creators/me/key-vault");
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({ passphrase: "a long creator passphrase" });
    expect((init as RequestInit).headers).toMatchObject({ "x-csrf-token": "t" });
    expect(refreshMock).toHaveBeenCalled();
  });

  it("shows progress once set up, and restores with the passphrase", async () => {
    apiFetchMock.mockResolvedValue(json(200, { restored: 2, present: 5, unreadable: 0, tierMissing: 0 }));
    render(<KeyVaultPanel vault={{ setUp: true, setUpAt: "2026-12-02T00:00:00Z", keys: 7, inVault: 5 }} />);
    expect(screen.getByText("Catching up")).toBeInTheDocument();
    expect(screen.getByText("5 of 7 keys are in your vault.")).toBeInTheDocument();
    expect(screen.queryByLabelText("Vault passphrase")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Restore keys" }));
    expect(screen.getByText(KEY_VAULT_COPY.restore)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Vault passphrase"), { target: { value: "a long creator passphrase" } });
    fireEvent.click(screen.getByRole("button", { name: "Restore keys" }));
    await waitFor(() => expect(screen.getByText("Put back 2 keys from your vault.")).toBeInTheDocument());
    expect(apiFetchMock.mock.calls[0]![0]).toBe("/creators/me/key-vault/restore");
  });

  it("says when the passphrase is wrong", async () => {
    apiFetchMock.mockResolvedValue(json(403, { error: { message: "That passphrase doesn't open your key vault." } }));
    render(<KeyVaultPanel vault={{ setUp: true, setUpAt: null, keys: 1, inVault: 1 }} />);
    expect(screen.getByText("Up to date")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Restore keys" }));
    fireEvent.change(screen.getByLabelText("Vault passphrase"), { target: { value: "nope nope nope" } });
    fireEvent.click(screen.getByRole("button", { name: "Restore keys" }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("That passphrase doesn't open your key vault."));
    expect(refreshMock).not.toHaveBeenCalled();
  });

  it("warns that changing the passphrase re-locks everything", () => {
    render(<KeyVaultPanel vault={{ setUp: true, setUpAt: null, keys: 1, inVault: 1 }} />);
    fireEvent.click(screen.getByRole("button", { name: "Change passphrase" }));
    expect(screen.getByText(/Your old passphrase stops working/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByLabelText("Vault passphrase")).not.toBeInTheDocument();
  });
});
