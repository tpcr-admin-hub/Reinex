import React, { useEffect, useId, useMemo, useState } from 'react';
import { AlertTriangle, BanknoteX, ChevronDown, FileSpreadsheet, Loader2, Printer } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useOrg } from '@/org/OrgContext.jsx';
import { authenticatedFetch } from '@/lib/api-client.js';
import { formatCurrency } from '@/lib/currency.js';
import { toast } from '@/lib/toast.jsx';
import { useLatestRequest } from '@/hooks/useLatestRequest.js';
import LoadFailedNotice from '@/components/ui/LoadFailedNotice.jsx';
import { localDateKey } from '@/lib/local-time.js';
import { downloadExcel } from '@/lib/excel-download.js';
import { buildPayrollSheets } from '../lib/payroll-export.js';
import { buildPayrollTableRows, formatMonthLabel, monthBounds } from '../lib/pay-summary.js';
import EmployeePaySummary from './EmployeePaySummary.jsx';
import { PaySummaryPrintSheet, PayrollPrintTable, PrintPortal } from './PaySummaryPrint.jsx';

function EmployeeRow({ row, open, onToggle, children }) {
  const contentId = useId();
  return (
    <li data-payroll-row={row.id} className="border-b border-slate-100 last:border-b-0">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={contentId}
        onClick={onToggle}
        className="grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-3 px-2 py-2.5 text-start transition hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
      >
        <span className="flex min-w-0 items-start gap-2">
          <ChevronDown aria-hidden="true" className={`mt-1 h-4 w-4 shrink-0 text-slate-400 transition-transform ${open ? '' : 'rotate-90'}`} />
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <span className="min-w-0 break-words font-medium text-slate-900">{row.name}</span>
          {row.tags.map((tag) => (
            <span
              key={tag.key}
              data-payroll-tag={tag.key}
              className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium ${tag.tone === 'danger' ? 'border-red-200 bg-red-50 text-red-900' : 'border-amber-200 bg-amber-50 text-amber-900'}`}
            >
              {tag.tone === 'danger'
                ? <BanknoteX aria-hidden="true" className="h-3 w-3" />
                : <AlertTriangle aria-hidden="true" className="h-3 w-3" />}
              {tag.label}
            </span>
          ))}
          </span>
        </span>
        <span className="tabular-nums font-semibold text-slate-900">{formatCurrency(row.total)}</span>
      </button>
      {open ? (
        <div id={contentId} className="px-1 pb-3">
          {children}
        </div>
      ) : null}
    </li>
  );
}

/**
 * Everyone's pay for the month: one row per employee with the total and the exception tags, and the
 * total for all at the bottom. A row opens that employee's summary in place; its details are read
 * only then, for that employee. The page's own month switcher drives `monthDate`; `payroll`, `ready`
 * and `failed` come from its keyed load (useKeyedLoad), so they always belong to that month.
 */
export default function PayrollMonthTable({ payroll, loading, ready, failed = false, error = null, orgId, session, monthDate, onChanged }) {
  const { currentOrg, activeOrg } = useOrg();
  const org = currentOrg ?? activeOrg;
  const [openId, setOpenId] = useState(null);
  // What is printed is fixed when the button is pressed: the month on screen may change meanwhile.
  const [printRequest, setPrintRequest] = useState(null);
  // Which action waits for everyone's details: 'print', 'excel' or null.
  const [loadingDetails, setLoadingDetails] = useState(null);
  const latestDetails = useLatestRequest();
  const monthLabel = formatMonthLabel(monthDate);
  const { start, end } = useMemo(() => monthBounds(monthDate), [monthDate]);
  const rows = useMemo(() => buildPayrollTableRows(payroll?.employees), [payroll]);
  const canPrint = ready && rows.length > 0;

  useEffect(() => {
    setOpenId(null);
    // Details still on their way belong to the month that was left: they are not printed.
    latestDetails.cancel();
    setLoadingDetails(null);
  }, [latestDetails, orgId, start]);

  // Every employee with all the lines needs everyone's details: one request, on demand.
  async function withDetails(action, consume, failureMessage) {
    const isCurrent = latestDetails.begin();
    setLoadingDetails(action);
    try {
      const payload = await authenticatedFetch('payroll', {
        session,
        params: { org_id: orgId, start_date: start, end_date: end, details: '1' },
      });
      if (!isCurrent()) return;
      await consume(payload);
    } catch (error) {
      if (!isCurrent()) return;
      console.error(`Failed to prepare the pay details (${action})`, error);
      toast.apiError(error, { fallback: failureMessage });
    } finally {
      if (isCurrent()) setLoadingDetails(null);
    }
  }

  const handlePrintDetailed = () => withDetails(
    'print',
    (details) => setPrintRequest({ detailed: true, id: Date.now(), monthLabel, payroll: details }),
    'טעינת פירוט השכר להדפסה נכשלה.',
  );

  const handleExcel = () => withDetails(
    'excel',
    async (details) => {
      await downloadExcel(buildPayrollSheets(details, { orgName: org?.name, monthLabel }), `שכר ${monthLabel}.xlsx`);
      const unmarked = (details?.employees || []).reduce((total, pay) => total + (Number(pay.unmarked_lesson_count) || 0), 0);
      if (unmarked > 0 || end >= localDateKey(new Date())) {
        toast.warning(unmarked > 0
          ? `הקובץ ירד, אבל ${unmarked === 1 ? 'שיעור אחד עוד לא סומן' : `${unmarked} שיעורים עוד לא סומנו`} ביומן. אחרי הסימון כדאי להוריד שוב.`
          : 'הקובץ ירד. החודש עוד לא הסתיים, ולכן הסכומים עוד ישתנו.');
      } else {
        toast.success('הקובץ ירד למחשב.');
      }
    },
    'הכנת קובץ השכר נכשלה.',
  );

  if (failed) {
    return <LoadFailedNotice message="לא הצלחנו לטעון את נתוני השכר." onRetry={onChanged} error={error} />;
  }

  if (!payroll) {
    return (
      <div role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
        טוענים את נתוני השכר...
      </div>
    );
  }

  return (
    <div className="space-y-2" data-payroll-table="">
      <div className="flex flex-wrap items-center justify-end gap-1">
        <Button size="sm" variant="ghost" className="gap-1 px-2" disabled={!canPrint} onClick={() => setPrintRequest({ detailed: false, id: Date.now(), monthLabel, payroll })}>
          <Printer className="h-4 w-4" aria-hidden="true" />
          סיכום
        </Button>
        <Button size="sm" variant="ghost" className="gap-1 px-2" disabled={!canPrint || Boolean(loadingDetails)} onClick={handlePrintDetailed}>
          {loadingDetails === 'print' ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Printer className="h-4 w-4" aria-hidden="true" />}
          סיכום עם פירוט
        </Button>
        <Button size="sm" variant="ghost" className="gap-1 px-2" data-payroll-excel="" disabled={!canPrint || Boolean(loadingDetails)} onClick={handleExcel}>
          {loadingDetails === 'excel' ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <FileSpreadsheet className="h-4 w-4" aria-hidden="true" />}
          אקסל לרואה חשבון
        </Button>
      </div>

      <div className={loading ? 'opacity-60' : ''} aria-busy={loading || undefined}>
        <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-3 border-b border-slate-200 px-2 pb-2 text-xs text-muted-foreground">
          <span className="ps-6">עובד</span>
          <span>שכר צפוי</span>
        </div>
        {rows.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground">אין נתוני שכר להצגה בחודש הנבחר.</p>
        ) : (
          <ul>
            {rows.map((row) => (
              <EmployeeRow
                key={row.id}
                row={row}
                open={openId === row.id}
                onToggle={() => setOpenId((current) => (current === row.id ? null : row.id))}
              >
                <EmployeePaySummary
                  orgId={orgId}
                  session={session}
                  employeeId={row.id}
                  monthDate={monthDate}
                  showHeader={false}
                  onChanged={onChanged}
                />
              </EmployeeRow>
            ))}
          </ul>
        )}
        <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-3 border-t-2 border-slate-300 px-2 py-2.5 font-bold text-slate-900" data-payroll-total="">
          <span className="ps-6">סה&quot;כ לכל העובדים</span>
          <span className="tabular-nums">{formatCurrency(payroll.totals?.total_amount ?? 0)}</span>
        </div>
      </div>

      {printRequest ? (
        <PrintPortal
          key={printRequest.id}
          title={`${printRequest.detailed ? 'סיכום שכר עם פירוט' : 'סיכום שכר'} — ${printRequest.monthLabel}`}
          onDone={() => setPrintRequest(null)}
        >
          {printRequest.detailed
            // A page per employee only when there is something to read on it: pay, or a lesson to fix.
            ? (printRequest.payroll?.employees || [])
              .filter((pay) => Number(pay.total_amount) !== 0 || Number(pay.unmarked_lesson_count) > 0 || Number(pay.missing_rate_lesson_count) > 0 || Number(pay.half_leave_without_hours_count) > 0)
              .map((pay) => (
              <PaySummaryPrintSheet key={pay.employee_id} pay={pay} orgName={org?.name} monthLabel={printRequest.monthLabel} detailed />
            ))
            : (
              <PayrollPrintTable
                employees={printRequest.payroll.employees}
                totalAmount={printRequest.payroll.totals?.total_amount ?? 0}
                orgName={org?.name}
                monthLabel={printRequest.monthLabel}
              />
            )}
        </PrintPortal>
      ) : null}
    </div>
  );
}
