-- Creator key vault (docs/creator-key-recovery.md): the creator's recovery
-- public key (X25519, base64) and when the vault was set up; each content
-- key records which recovery key its vault copy is sealed to.
ALTER TABLE "creators"
  ADD COLUMN "keyVaultPublicKey" TEXT,
  ADD COLUMN "keyVaultSetUpAt" TIMESTAMP(3);

ALTER TABLE "content_keys"
  ADD COLUMN "vaultRecipient" TEXT;
