import React, { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button.jsx';
import ConfirmDialog from '@/components/ui/ConfirmDialog.jsx';
import CurrencyInput from '@/components/ui/CurrencyInput.jsx';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog.jsx';
import { Input } from '@/components/ui/input.jsx';
import { Label } from '@/components/ui/label.jsx';
import { formatMonthKey } from '@/features/finance/lib/pay-summary.js';
import { describePayment, paymentAfter } from '@/features/finance/lib/hmo-pipeline-view.js';
import { authenticatedFetch } from '@/lib/api-client.js';
import { formatCurrency, isValidCurrencyInput, MAX_LEDGER_AMOUNT_AGOROT, toAgorot } from '@/lib/currency.js';
import { formatDateKey } from '@/lib/date-key-format.js';
import { localDateKey, todayKey } from '@/lib/local-time.js';
import { toast } from '@/lib/toast.jsx';
import { useAuth } from '@/auth/AuthContext.jsx';
import { useOrg } from '@/org/OrgContext.jsx';

// A fund pays a whole month at once, often more than the ₪100,000 one entry of a client allows:
// its limit is the ledger's own (₪20,000,000; the server refuses more, loudly).
const MAX_FUND_PAYMENT_AGOROT = MAX_LEDGER_AMOUNT_AGOROT;

/**
 * Money received from a fund for one service month (stage 7 S7). The amount is per month, not per
 * line: the dialog shows what the month will look like after it (paid in full, partly, the gap). The
 * payments already recorded are listed, and one recorded by mistake is cancelled here.
 */
export default function HmoPaymentDialog({ open, onOpenChange, providerId, providerName, monthKey, payment, payments = [], submittedCount = 0, onSaved }) {
  const { session } = useAuth();
  const { activeOrgId } = useOrg();
  const [amount, setAmount] = useState('');
  const [receivedOn, setReceivedOn] = useState(todayKey());
  const [reference, setReference] = useState('');
  const [idempotencyKey, setIdempotencyKey] = useState('');
  const [saving, setSaving] = useState(false);
  const [cancelling, setCancelling] = useState(null);

  useEffect(() => {
    if (!open) return;
    setAmount('');
    setReceivedOn(todayKey());
    setReference('');
    setIdempotencyKey(crypto.randomUUID());
  }, [open]);

  const expected = payment?.expected || 0;
  const received = payment?.received || 0;
  const valid = isValidCurrencyInput(amount, MAX_FUND_PAYMENT_AGOROT);
  const after = valid ? describePayment(paymentAfter(payment, toAgorot(amount))) : null;

  const save = async () => {
    if (!valid) return;
    setSaving(true);
    try {
      await authenticatedFetch('billing', {
        session,
        method: 'POST',
        body: {
          org_id: activeOrgId,
          action: 'record_hmo_payment',
          hmo_provider_id: providerId,
          service_month: monthKey,
          amount: toAgorot(amount),
          effective_at: receivedOn,
          external_reference: reference || undefined,
          idempotency_key: idempotencyKey,
        },
      });
      toast.success('התשלום נשמר.');
      onOpenChange(false);
      if (typeof onSaved === 'function') await onSaved();
    } catch (error) {
      toast.apiError(error, { fallback: 'שמירת התשלום נכשלה.' });
    } finally {
      setSaving(false);
    }
  };

  const cancelPayment = async () => {
    setSaving(true);
    try {
      await authenticatedFetch('billing', {
        session,
        method: 'POST',
        body: { org_id: activeOrgId, action: 'reverse_transaction', transaction_id: cancelling.id, reason_code: 'manual_reversal' },
      });
      toast.success('התשלום בוטל.');
      setCancelling(null);
      if (typeof onSaved === 'function') await onSaved();
    } catch (error) {
      toast.apiError(error, { fallback: 'ביטול התשלום נכשל.' });
    } finally {
      setSaving(false);
    }
  };

  return (
    // While the payment is saving the dialog stays open: closing it and opening it again would start
    // a new entry (a new idempotency key) and could record the same payment twice.
    <Dialog open={open} onOpenChange={(next) => { if (!saving) onOpenChange(next); }}>
      <DialogContent className="max-w-lg" dir="rtl">
        <DialogHeader className="text-right">
          <DialogTitle>{`התקבל מ${providerName} · ${formatMonthKey(monthKey)}`}</DialogTitle>
          <DialogDescription>
            {submittedCount > 0
              ? `הוגשו ${submittedCount === 1 ? 'שיעור אחד' : `${submittedCount} שיעורים`} · צפוי ${formatCurrency(expected)}${received > 0 ? ` · התקבל עד עכשיו ${formatCurrency(received)}` : ''}`
              : 'לא הוגשו שיעורים בחודש הזה.'}
          </DialogDescription>
        </DialogHeader>

        {payments.length > 0 && (
          <ul className="divide-y divide-slate-100 rounded-xl border border-slate-200 text-sm" aria-label="תשלומים שנרשמו">
            {payments.map((row) => (
              <li key={row.id} className="flex items-center gap-3 px-3 py-1.5">
                <span className="tabular-nums text-slate-600">{formatDateKey(localDateKey(row.effective_at))}</span>
                <span className="font-semibold tabular-nums">{formatCurrency(row.amount)}</span>
                {row.external_reference && <span className="min-w-0 truncate text-xs text-slate-500" title={row.external_reference}><bdi>{row.external_reference}</bdi></span>}
                <Button type="button" variant="ghost" size="sm" className="ms-auto h-8 px-2 text-xs" onClick={() => setCancelling(row)} disabled={saving}>ביטול התשלום</Button>
              </li>
            ))}
          </ul>
        )}

        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1.5">
            <Label htmlFor="hmo-payment-amount">סכום שהתקבל</Label>
            <CurrencyInput id="hmo-payment-amount" value={amount} onChange={setAmount} disabled={saving} max={MAX_FUND_PAYMENT_AGOROT} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="hmo-payment-date">תאריך קבלה</Label>
            <Input id="hmo-payment-date" type="date" value={receivedOn} onChange={(event) => setReceivedOn(event.target.value)} disabled={saving} />
          </div>
          <div className="col-span-2 space-y-1.5">
            <Label htmlFor="hmo-payment-reference">אסמכתה (לא חובה)</Label>
            <Input id="hmo-payment-reference" value={reference} onChange={(event) => setReference(event.target.value)} disabled={saving} />
          </div>
        </div>

        {after && (
          <div className={`rounded-xl px-3 py-2.5 text-sm ${after.tone === 'ok' ? 'bg-emerald-50 text-emerald-900' : 'bg-amber-50 text-amber-900'}`}>
            <div className="font-semibold">{after.label}</div>
            <div className="text-xs">{after.sums}</div>
          </div>
        )}

        <p className="text-xs text-slate-500">התשלום נרשם לחודש השירות כולו, לא לשיעור מסוים. הפרש שנשאר פתוח מופיע בחודש הזה.</p>

        <DialogFooter className="gap-2 sm:justify-start">
          <Button type="button" onClick={save} disabled={!valid || saving || !receivedOn}>
            {saving && <Loader2 className="me-2 h-4 w-4 animate-spin" />}
            שמירה
          </Button>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>ביטול</Button>
        </DialogFooter>

        <ConfirmDialog
          open={Boolean(cancelling)}
          onOpenChange={(next) => { if (!next) setCancelling(null); }}
          onConfirm={cancelPayment}
          title="לבטל את התשלום?"
          description={cancelling ? `${formatCurrency(cancelling.amount)}${cancelling.external_reference ? ` · אסמכתה ${cancelling.external_reference}` : ''}. הסכום יירד ממה שהתקבל בחודש הזה.` : ''}
          confirmLabel="ביטול התשלום"
        />
      </DialogContent>
    </Dialog>
  );
}
