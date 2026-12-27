"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import {
  AlertBox,
  Banner,
  Button,
  Chip,
  EmptyState,
  PageHeader,
  RouteChip,
  Table,
  TableContainer,
  Tbody,
  Td,
  Th,
  Thead,
  Tr,
  TextInput,
} from "@fleet/ui";
import {
  createApiToken,
  revokeApiToken,
  rotateApiToken,
  type TokenActionResult,
} from "./token-actions";
import type { TokenListItem, TokensData } from "./live";
import {
  createConfirmCopy,
  revokeConfirmCopy,
  rotateConfirmCopy,
  TOKEN_PAGE_SCOPES,
  tokenTargetCopy,
  validateCreateDraft,
  type TokenPageScope,
} from "./tokens-view";
import styles from "./tokens.module.css";

type Dialog = "create" | "rotate" | "revoke" | null;

interface DraftState {
  readonly scopes: readonly TokenPageScope[];
  readonly expiresInDays: string;
}

interface OnceShownSecret {
  readonly id: string;
  readonly secret: string;
  readonly expiresAt: string;
}

interface BannerState {
  readonly tone: "ok" | "warn";
  readonly text: string;
}

const createCopy = createConfirmCopy();
const rotateCopy = rotateConfirmCopy();
const revokeCopy = revokeConfirmCopy();

function tokenDate(value: string | null): string {
  return value ?? "Never";
}

function routeChip(data: TokensData) {
  if (data.view === "listed") {
    return <RouteChip>live · GET /v1/tokens</RouteChip>;
  }
  if (data.view === "not-configured") {
    return <RouteChip variant="gap">not configured · not read</RouteChip>;
  }
  if (data.view === "unavailable") {
    return <RouteChip variant="gap">unavailable · GET /v1/tokens</RouteChip>;
  }
  if (data.view === "error") {
    return <RouteChip variant="gap">error · not read</RouteChip>;
  }
  return <RouteChip variant="gap">query refused · not read</RouteChip>;
}

function TokenRows({
  tokens,
  submitting,
  onRotate,
  onRevoke,
}: {
  readonly tokens: readonly TokenListItem[];
  readonly submitting: boolean;
  readonly onRotate: (id: string) => void;
  readonly onRevoke: (id: string) => void;
}) {
  return (
    <TableContainer>
      <Table>
        <Thead>
          <Tr>
            <Th>Token</Th>
            <Th>Scopes</Th>
            <Th>Expires</Th>
            <Th>Last used</Th>
            <Th>Revoked</Th>
            <Th>Actions</Th>
          </Tr>
        </Thead>
        <Tbody>
          {tokens.map((token) => (
            <Tr key={token.id}>
              <Td mono>{token.id}</Td>
              <Td>
                <span className={styles.scopeList}>
                  {token.scopes.map((scope) => (
                    <Chip key={scope} mono>
                      {scope}
                    </Chip>
                  ))}
                </span>
              </Td>
              <Td mono>{token.expiresAt}</Td>
              <Td mono>{tokenDate(token.lastUsedAt)}</Td>
              <Td mono>{token.revokedAt ?? "Not revoked"}</Td>
              <Td>
                <span className={styles.actions}>
                  <Button
                    size="sm"
                    tone="neutral"
                    variant="outline"
                    disabled={token.revokedAt !== null || submitting}
                    onClick={() => onRotate(token.id)}
                  >
                    Rotate
                  </Button>
                  <Button
                    size="sm"
                    tone="warn"
                    variant="outline"
                    disabled={token.revokedAt !== null || submitting}
                    onClick={() => onRevoke(token.id)}
                  >
                    Revoke
                  </Button>
                </span>
              </Td>
            </Tr>
          ))}
        </Tbody>
      </Table>
    </TableContainer>
  );
}

export function TokensClient({ data }: { readonly data: TokensData }) {
  const router = useRouter();
  const [dialog, setDialog] = useState<Dialog>(null);
  const [selectedTokenId, setSelectedTokenId] = useState<string | null>(null);
  const [draft, setDraft] = useState<DraftState>({
    scopes: ["read"],
    expiresInDays: "90",
  });
  const [submitting, setSubmitting] = useState(false);
  const [banner, setBanner] = useState<BannerState | null>(null);
  const [onceShown, setOnceShown] = useState<OnceShownSecret | null>(null);
  const [copyNote, setCopyNote] = useState<string | null>(null);

  function draftInput(): unknown {
    const expiresInDays =
      draft.expiresInDays.trim().length === 0
        ? Number.NaN
        : Number(draft.expiresInDays);
    return { scopes: draft.scopes, expiresInDays };
  }

  const draftValidation = validateCreateDraft(draftInput());
  const listedTokens = data.view === "listed" ? data.tokens : [];
  const target = tokenTargetCopy(listedTokens, selectedTokenId);

  function toggleScope(scope: TokenPageScope): void {
    setDraft((current) => ({
      ...current,
      scopes: current.scopes.includes(scope)
        ? current.scopes.filter((entry) => entry !== scope)
        : [...current.scopes, scope],
    }));
  }

  function openRotate(id: string): void {
    setSelectedTokenId(id);
    setBanner(null);
    setDialog("rotate");
  }

  function openRevoke(id: string): void {
    setSelectedTokenId(id);
    setBanner(null);
    setDialog("revoke");
  }

  async function perform(action: () => Promise<TokenActionResult>): Promise<void> {
    if (submitting) {
      return;
    }
    setSubmitting(true);
    setBanner(null);
    try {
      const result = await action();
      if (!result.ok) {
        setBanner({ tone: "warn", text: result.reason });
        setDialog(null);
        return;
      }
      // The list is read on the server; read it again so it shows the change.
      router.refresh();
      if ("secret" in result && "expiresAt" in result) {
        setOnceShown({
          id: result.id,
          secret: result.secret,
          expiresAt: result.expiresAt,
        });
        setCopyNote(null);
      } else {
        setOnceShown(null);
        setBanner({ tone: "ok", text: "Token revoked." });
      }
      setDialog(null);
    } catch {
      setBanner({ tone: "warn", text: "the request failed" });
      setDialog(null);
    } finally {
      setSubmitting(false);
    }
  }

  async function copySecret(): Promise<void> {
    if (onceShown === null) {
      return;
    }
    try {
      if (typeof navigator.clipboard?.writeText !== "function") {
        setCopyNote("Copy failed.");
        return;
      }
      await navigator.clipboard.writeText(onceShown.secret);
      setCopyNote("Copied.");
    } catch {
      setCopyNote("Copy failed.");
    }
  }

  return (
    <div className={styles.page}>
      <PageHeader
        title="Tokens"
        description="Organisation tokens read from the configured API. Client state is not a record. Scope choices and a shown secret live in this tab only and are cleared on reload."
        actions={routeChip(data)}
      />

      {banner !== null ? <Banner tone={banner.tone}>{banner.text}</Banner> : null}

      {data.view === "listed" ? (
        <section className={styles.section} aria-label="Organisation tokens">
          <div className={styles.createPanel}>
            <div>
              <h2 className={styles.sectionTitle}>Create a token</h2>
              <p className={styles.meta}>
                Scope choices are client state in this tab only. A reload clears them.
              </p>
            </div>
            <div className={styles.scopeChoices} role="group" aria-label="Token scopes">
              {TOKEN_PAGE_SCOPES.map((scope) => {
                const selected = draft.scopes.includes(scope);
                return (
                  <Button
                    key={scope}
                    size="sm"
                    tone={selected ? "accent" : "neutral"}
                    variant={selected ? "solid" : "outline"}
                    aria-pressed={selected}
                    onClick={() => toggleScope(scope)}
                  >
                    {scope}
                  </Button>
                );
              })}
            </div>
            <TextInput
              label="Expiry days"
              type="number"
              min={1}
              max={90}
              value={draft.expiresInDays}
              onChange={(event) => {
                setDraft((current) => ({
                  ...current,
                  expiresInDays: event.currentTarget.value,
                }));
              }}
            />
            <Button
              tone="accent"
              disabled={!draftValidation.ok || submitting}
              onClick={() => {
                setDialog("create");
              }}
            >
              Create token
            </Button>
            {!draftValidation.ok ? (
              <p className={styles.meta}>{draftValidation.reason}</p>
            ) : null}
          </div>

          {data.tokens.length === 0 ? (
            <EmptyState title="No tokens yet." />
          ) : (
            <TokenRows
              tokens={data.tokens}
              submitting={submitting}
              onRotate={openRotate}
              onRevoke={openRevoke}
            />
          )}
        </section>
      ) : (
        <EmptyState
          title="Token list unavailable."
          description={
            data.view === "query-refused"
              ? "The query was refused, so no token list was read."
              : data.view === "not-configured"
                ? "Configure the API boundary to read organisation tokens."
                : data.view === "unavailable"
                  ? "The token list route is not available."
                  : data.reason
          }
        />
      )}

      {onceShown !== null ? (
        <section className={styles.secretPanel} aria-label="Token secret">
          <div>
            <h2 className={styles.sectionTitle}>Secret shown once</h2>
            <p className={styles.meta}>
              This secret exists only in this tab and is cleared when the page reloads.
            </p>
          </div>
          <TextInput
            label="Token secret"
            value={onceShown.secret}
            readOnly
            autoComplete="off"
          />
          <span className={styles.actions}>
            <Button size="sm" variant="outline" onClick={() => void copySecret()}>
              Copy secret
            </Button>
            <Button
              size="sm"
              tone="neutral"
              variant="outline"
              onClick={() => {
                setOnceShown(null);
                setCopyNote(null);
              }}
            >
              Dismiss secret
            </Button>
          </span>
          {copyNote !== null ? <span role="status">{copyNote}</span> : null}
        </section>
      ) : null}

      <AlertBox
        open={dialog === "create"}
        tone="warn"
        title="Create this token?"
        confirmLabel="Create token"
        busy={submitting}
        confirmDisabled={submitting}
        onConfirm={() => {
          void perform(() => createApiToken(draftInput()));
        }}
        onCancel={() => setDialog(null)}
      >
        <p>{createCopy.does}</p>
        <p>{createCopy.doesNot}</p>
        <p>{createCopy.route}</p>
      </AlertBox>

      <AlertBox
        open={dialog === "rotate"}
        tone="warn"
        title="Rotate this token?"
        confirmLabel="Rotate token"
        busy={submitting}
        confirmDisabled={submitting || !target.found}
        onConfirm={() => {
          void perform(() => rotateApiToken(selectedTokenId));
        }}
        onCancel={() => setDialog(null)}
      >
        <p>{target.line}</p>
        <p>{rotateCopy.does}</p>
        <p>{rotateCopy.doesNot}</p>
        <p>{rotateCopy.route}</p>
      </AlertBox>

      <AlertBox
        open={dialog === "revoke"}
        tone="warn"
        title="Revoke this token?"
        confirmLabel="Revoke token"
        busy={submitting}
        confirmDisabled={submitting || !target.found}
        onConfirm={() => {
          void perform(() => revokeApiToken(selectedTokenId));
        }}
        onCancel={() => setDialog(null)}
      >
        <p>{target.line}</p>
        <p>{revokeCopy.does}</p>
        <p>{revokeCopy.doesNot}</p>
        <p>{revokeCopy.route}</p>
      </AlertBox>
    </div>
  );
}
