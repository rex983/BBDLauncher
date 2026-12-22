"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { AttachmentPreview } from "@/components/shared/AttachmentPreview";
import { LinkedText } from "@/components/shared/LinkedText";
import { formatMemoNumber } from "@/lib/memos/types";
import type { PendingMemo } from "@/lib/memos/pending";
import { FileText, ShieldCheck } from "lucide-react";

// One memo, in full, with its acknowledge button. Shown by <ClockGate> in
// place of the clock-in card (or over the app on a clock-out) until every
// memo waiting on this person is acknowledged.
export function MemoGateCard({
  memo,
  remaining,
  action,
  onAcknowledged,
  onCancel,
}: {
  memo: PendingMemo;
  /** How many memos are still waiting, this one included. */
  remaining: number;
  action: "in" | "out";
  onAcknowledged: (memoId: string) => void;
  /** Only on a clock-out: back out and stay clocked in. */
  onCancel?: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [checked, setChecked] = useState(false);
  const [signature, setSignature] = useState("");
  const signed = memo.acknowledgement_mode === "signed";

  const acknowledge = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/memos/${memo.id}/ack`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          acknowledged: true,
          signature_text: signed ? signature.trim() : undefined,
        }),
      });
      if (!res.ok) {
        const b = await res.json().catch(() => ({}));
        setError(typeof b.error === "string" ? b.error : "Could not save. Try again.");
        return;
      }
      setChecked(false);
      setSignature("");
      onAcknowledged(memo.id);
    } catch {
      setError("Could not save. Try again.");
    } finally {
      setBusy(false);
    }
  };

  const number = formatMemoNumber(memo.number);
  return (
    <div className="text-left">
      <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-wider text-muted-foreground">
        <FileText className="h-3.5 w-3.5" />
        Read this before you clock {action}
        {remaining > 1 && ` · ${remaining} memos to go`}
      </div>
      <h2 className="mt-2 text-xl font-bold">{memo.title}</h2>
      <p className="mt-1 text-xs text-muted-foreground">
        {[number, memo.author_name && `From ${memo.author_name}`].filter(Boolean).join(" · ")}
      </p>

      <div className="mt-4 max-h-[45vh] overflow-y-auto whitespace-pre-wrap rounded-md border bg-muted/30 p-4 text-sm leading-relaxed">
        <LinkedText text={memo.body} />
      </div>

      {Array.isArray(memo.attachments) && memo.attachments.length > 0 && (
        <div className="mt-3 grid gap-2 sm:grid-cols-2">
          {memo.attachments.map((a) => (
            <AttachmentPreview key={a.path} attachment={a} hrefPrefix="/api/memos/attachments/" />
          ))}
        </div>
      )}

      {signed && (
        <div className="mt-4 space-y-2">
          <label className="flex cursor-pointer items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-1"
              checked={checked}
              onChange={(e) => setChecked(e.target.checked)}
            />
            <span>I acknowledge that I have received and reviewed this memo.</span>
          </label>
          <Input
            value={signature}
            onChange={(e) => setSignature(e.target.value)}
            placeholder="Type your full name to sign"
            disabled={!checked}
          />
        </div>
      )}

      {error && <p className="mt-3 text-sm text-destructive">{error}</p>}

      <Button
        size="lg"
        className="mt-5 w-full"
        onClick={acknowledge}
        disabled={busy || (signed && (!checked || !signature.trim()))}
      >
        <ShieldCheck className="mr-2 h-5 w-5" />
        {busy ? "Saving…" : signed ? "Sign acknowledgement" : "I've read this memo"}
      </Button>
      {onCancel && (
        <Button
          variant="ghost"
          size="sm"
          className="mt-3 w-full text-muted-foreground"
          onClick={onCancel}
          disabled={busy}
        >
          Not now, stay clocked in
        </Button>
      )}
    </div>
  );
}
