"use client";

import { useState } from "react";
import { AlertBox, Banner, Button, Select } from "@fleet/ui";
import {
  OWNER_ITEM_WITHDRAW_REASONS,
  canResolveOwnerItem,
  isWithdrawReason,
  resolveConfirmBody,
  resolveOwnerItemViaProxy,
  withdrawConfirmBody,
  type BoardActionOutcome,
  type ResolvableOwnerItemKind,
  type ResolveOwnerItemWebAction,
} from "../../../lib/api/board-actions";

export interface ResolvableOwnerItem {
  readonly id: string;
  readonly origin: string;
  readonly kind: string;
  readonly subject: string | null;
}

type OpenDialog = "done" | "withdraw" | null;

interface OutcomeBanner {
  readonly tone: "ok" | "danger";
  readonly text: string;
}

function outcomeBanner(result: BoardActionOutcome): OutcomeBanner {
  if (result.ok) {
    return {
      tone: "ok",
      text:
        result.outcome === "resolved"
          ? "Recorded; the item leaves Waiting."
          : "Already resolved; nothing was changed.",
    };
  }
  return { tone: "danger", text: "Not recorded (" + result.code + "): " + result.reason };
}

export function ResolveOwnerItemButton({
  item,
  onResolve,
  onCompleted,
}: {
  item: ResolvableOwnerItem;
  onResolve?: (itemId: string, payload: ResolveOwnerItemWebAction) => Promise<BoardActionOutcome>;
  onCompleted?: () => void;
}) {
  const [dialog, setDialog] = useState<OpenDialog>(null);
  const [withdrawReason, setWithdrawReason] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [banner, setBanner] = useState<OutcomeBanner | null>(null);

  if (!canResolveOwnerItem(item)) {
    return (
      <p>
        Merge, decision and question items clear only via forge, plan or Questions; they cannot be
        resolved here.
      </p>
    );
  }

  const kind = item.kind as ResolvableOwnerItemKind;
  const doneBody = resolveConfirmBody(kind, item.subject);
  const withdrawBody = withdrawConfirmBody(kind, item.subject, withdrawReason);

  function close(): void {
    setDialog(null);
    setWithdrawReason("");
  }

  async function confirm(payload: ResolveOwnerItemWebAction): Promise<void> {
    if (submitting) {
      return;
    }
    setSubmitting(true);
    let result: BoardActionOutcome;
    try {
      result = await (onResolve ?? resolveOwnerItemViaProxy)(item.id, payload);
    } catch {
      result = { ok: false, code: "network", reason: "the request failed" };
    }
    setSubmitting(false);
    setBanner(outcomeBanner(result));
    close();
    if (result.ok === true) {
      onCompleted?.();
    }
  }

  return (
    <div>
      <Button size="sm" tone="ok" disabled={submitting} onClick={() => setDialog("done")}>
        Mark done
      </Button>
      <Button size="sm" tone="neutral" disabled={submitting} onClick={() => setDialog("withdraw")}>
        Withdraw
      </Button>
      {banner !== null ? <Banner tone={banner.tone}>{banner.text}</Banner> : null}
      <AlertBox
        open={dialog === "done"}
        tone="warn"
        title="Mark owner item done?"
        confirmLabel="Mark done"
        confirmDisabled={submitting}
        onConfirm={() => void confirm({ action: "done" })}
        onCancel={close}
      >
        <p>{doneBody.does}</p>
        <p>{doneBody.doesNot}</p>
        <p>{doneBody.route}</p>
      </AlertBox>
      <AlertBox
        open={dialog === "withdraw"}
        tone="warn"
        title="Withdraw owner item?"
        confirmLabel="Withdraw"
        confirmDisabled={submitting || !isWithdrawReason(withdrawReason)}
        onConfirm={() => {
          if (isWithdrawReason(withdrawReason)) {
            void confirm({ action: "withdraw", reason: withdrawReason });
          }
        }}
        onCancel={close}
      >
        <p>{withdrawBody.does}</p>
        <p>{withdrawBody.doesNot}</p>
        <p>{withdrawBody.route}</p>
        <Select
          label="Reason"
          value={withdrawReason}
          onChange={(event) => setWithdrawReason(event.target.value)}
        >
          <option value="">Choose a reason</option>
          {OWNER_ITEM_WITHDRAW_REASONS.map((reason) => (
            <option key={reason} value={reason}>
              {reason}
            </option>
          ))}
        </Select>
      </AlertBox>
    </div>
  );
}
