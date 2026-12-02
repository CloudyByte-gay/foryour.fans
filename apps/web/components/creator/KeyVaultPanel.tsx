"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Badge, Button, Card, CardContent, CardDescription, CardHeader, CardTitle, Input, Label } from "@/components/ui";
import {
  KEY_VAULT_COPY,
  MIN_VAULT_PASSPHRASE_LENGTH,
  restoreKeyVault,
  setUpKeyVault,
  type KeyVaultStatus,
} from "@/lib/spaces";

/**
 * The creator key vault (docs/creator-key-recovery.md): a copy of the keys
 * to their subscriber-only posts in their own account, locked with a
 * passphrase. Shown once private storage is available and permitted.
 */
export function KeyVaultPanel({ vault }: { vault: KeyVaultStatus }) {
  const router = useRouter();
  const [mode, setMode] = useState<"idle" | "set-up" | "restore">(vault.setUp ? "idle" : "set-up");
  const [message, setMessage] = useState<string | null>(null);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Your key vault</CardTitle>
        <CardDescription>{vault.setUp ? "Set up in your account." : "Not set up yet."}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <p>{KEY_VAULT_COPY.what}</p>
        <p className="text-muted">{KEY_VAULT_COPY.host}</p>

        {vault.setUp && (
          <p className="flex items-center gap-2" role="status">
            <Badge variant={vault.inVault === vault.keys ? "success" : "neutral"}>
              {vault.inVault === vault.keys ? "Up to date" : "Catching up"}
            </Badge>
            <span className="text-muted">
              {vault.inVault} of {vault.keys} {vault.keys === 1 ? "key is" : "keys are"} in your vault.
            </span>
          </p>
        )}

        {message && (
          <p role="status" className="rounded-md bg-surface-muted p-3">
            {message}
          </p>
        )}

        {mode === "set-up" && (
          <SetUpForm
            replacing={vault.setUp}
            onCancel={vault.setUp ? () => setMode("idle") : undefined}
            onDone={(text) => {
              setMessage(text);
              setMode("idle");
              router.refresh();
            }}
          />
        )}
        {mode === "restore" && (
          <RestoreForm
            onCancel={() => setMode("idle")}
            onDone={(text) => {
              setMessage(text);
              setMode("idle");
              router.refresh();
            }}
          />
        )}
        {mode === "idle" && vault.setUp && (
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" onClick={() => setMode("set-up")}>
              Change passphrase
            </Button>
            <Button variant="ghost" onClick={() => setMode("restore")}>
              Restore keys
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function SetUpForm({ replacing, onCancel, onDone }: { replacing: boolean; onCancel?: () => void; onDone: (message: string) => void }) {
  const [passphrase, setPassphrase] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const tooShort = passphrase.length > 0 && passphrase.length < MIN_VAULT_PASSPHRASE_LENGTH;
  const mismatch = confirm.length > 0 && confirm !== passphrase;

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (passphrase.length < MIN_VAULT_PASSPHRASE_LENGTH || passphrase !== confirm) return;
    setBusy(true);
    setError(null);
    const outcome = await setUpKeyVault(passphrase);
    setBusy(false);
    if (!outcome.ok) {
      setError(outcome.message);
      return;
    }
    setPassphrase("");
    setConfirm("");
    onDone(
      outcome.value.failed > 0
        ? `Your vault is set up. ${outcome.value.failed} ${outcome.value.failed === 1 ? "key" : "keys"} will be added shortly.`
        : "Your vault is set up and holds all your keys.",
    );
  }

  return (
    <form onSubmit={submit} className="space-y-3">
      <p>{KEY_VAULT_COPY.passphraseWarning}</p>
      {replacing && <p className="text-muted">A new passphrase re-locks every key. Your old passphrase stops working.</p>}
      <div className="space-y-1">
        <Label htmlFor="vault-passphrase">Vault passphrase</Label>
        <Input
          id="vault-passphrase"
          type="password"
          autoComplete="new-password"
          value={passphrase}
          onChange={(e) => setPassphrase(e.target.value)}
          invalid={tooShort}
          aria-describedby="vault-passphrase-hint"
        />
        <p id="vault-passphrase-hint" className={tooShort ? "text-danger" : "text-muted"}>
          At least {MIN_VAULT_PASSPHRASE_LENGTH} characters.
        </p>
      </div>
      <div className="space-y-1">
        <Label htmlFor="vault-passphrase-confirm">Type it again</Label>
        <Input
          id="vault-passphrase-confirm"
          type="password"
          autoComplete="new-password"
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
          invalid={mismatch}
          aria-describedby={mismatch ? "vault-passphrase-mismatch" : undefined}
        />
        {mismatch && (
          <p id="vault-passphrase-mismatch" className="text-danger">
            The passphrases don&apos;t match.
          </p>
        )}
      </div>
      <p className="text-muted">{KEY_VAULT_COPY.usOnce}</p>
      {error && (
        <p role="alert" className="text-danger">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <Button type="submit" disabled={busy || passphrase.length < MIN_VAULT_PASSPHRASE_LENGTH || passphrase !== confirm}>
          {busy ? "Locking your vault…" : replacing ? "Change passphrase" : "Set up key vault"}
        </Button>
        {onCancel && (
          <Button type="button" variant="ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </Button>
        )}
      </div>
    </form>
  );
}

function RestoreForm({ onCancel, onDone }: { onCancel: () => void; onDone: (message: string) => void }) {
  const [passphrase, setPassphrase] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    const outcome = await restoreKeyVault(passphrase);
    setBusy(false);
    if (!outcome.ok) {
      setError(outcome.message);
      return;
    }
    setPassphrase("");
    const { restored } = outcome.value;
    onDone(restored === 0 ? "Nothing was missing: foryour.fans already has all your keys." : `Put back ${restored} ${restored === 1 ? "key" : "keys"} from your vault.`);
  }

  return (
    <form onSubmit={submit} className="space-y-3">
      <p>{KEY_VAULT_COPY.restore}</p>
      <div className="space-y-1">
        <Label htmlFor="vault-restore-passphrase">Vault passphrase</Label>
        <Input
          id="vault-restore-passphrase"
          type="password"
          autoComplete="current-password"
          value={passphrase}
          onChange={(e) => setPassphrase(e.target.value)}
        />
      </div>
      {error && (
        <p role="alert" className="text-danger">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <Button type="submit" disabled={busy || passphrase.length === 0}>
          {busy ? "Opening your vault…" : "Restore keys"}
        </Button>
        <Button type="button" variant="ghost" onClick={onCancel} disabled={busy}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
