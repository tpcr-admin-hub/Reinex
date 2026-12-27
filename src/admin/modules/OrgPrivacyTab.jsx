import React from 'react';
import { Search } from 'lucide-react';
import { authenticatedFetch } from '@/lib/api-client.js';
import { toast } from '@/lib/toast.jsx';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import StatusBadge from '../ui/StatusBadge.jsx';
import ConfirmActionDialog from '../ui/ConfirmActionDialog.jsx';

// Legal hold, sealing and recovery of one client's details (system-admin-client-privacy and
// system-admin-pseudonymize). Every action asks for a reason, which the audit log keeps.

const STATES = {
  active: { tone: 'neutral', label: 'Readable' },
  partly_sealed: { tone: 'warning', label: 'Partly sealed' },
  sealed: { tone: 'info', label: 'Sealed' },
};

const ACTIONS = {
  place_hold: {
    label: 'Place legal hold',
    description: 'While the hold is on, this client cannot be sealed and the whole organization cannot be deleted.',
    reasonLabel: 'Why the records must be kept',
    severity: 'warning',
    done: 'Legal hold placed.',
  },
  release_hold: {
    label: 'Release hold',
    description: 'The client can be sealed again, and the organization can be deleted if no other client is on hold.',
    reasonLabel: 'Why the hold ends',
    severity: 'warning',
    done: 'Legal hold released.',
  },
  seal: {
    label: 'Seal details',
    description: 'Encrypts the identity number, phone, email, birth date and internal notes of the client, the contact details of guardians with no other active client, the answers of forms, document names, waiting list notes and imported source rows. The farm no longer sees them and cannot open the files. The name, lessons and money stay. A system admin can recover the details for a legal demand.',
    reasonLabel: 'Reason or case number',
    severity: 'destructive',
    typedConfirm: 'I confirm sealing this client',
    done: 'Details sealed.',
  },
  recover_for_farm: {
    requestedBy: 'farm_owner',
    label: "Recover for the farm's owner",
    description: "Downloads a file with the original details and links to the documents, which work for one hour. The client stays sealed. Only after the farm's owner signed the recovery request form and you confirmed who they are. Give the file only to them, and delete it afterwards.",
    reasonLabel: 'Number and date of the signed request form',
    severity: 'warning',
    done: 'The file was downloaded.',
  },
  recover_for_demand: {
    requestedBy: 'legal_demand',
    label: 'Recover for a legal demand',
    description: 'Downloads a file with the original details and links to the documents, which work for one hour. The client stays sealed. Give the file only to whoever may receive it by law, and delete it afterwards.',
    reasonLabel: 'Legal basis (court order, demand or case number)',
    severity: 'warning',
    done: 'The file was downloaded.',
  },
};

const ERRORS = {
  reason_required: 'Write a reason.',
  legal_basis_required: 'Write the request or its legal basis (at least 10 characters).',
  reason_has_personal_details: 'Do not write an identity number, phone or email here. Use a case number.',
  legal_hold_active: 'This client is under a legal hold.',
  no_legal_hold: 'This client is not under a legal hold.',
  already_anonymized: 'This client is already sealed.',
  client_not_sealed: 'This client is not sealed.',
  client_not_found: 'The client was not found.',
  student_not_found: 'The client was not found.',
  student_has_no_client_profile: 'This student has no client file.',
  student_is_active: 'The client is active. Set the client inactive, with no return date, before sealing.',
  outstanding_balance: 'The client has an open balance. Settle it before sealing.',
  seal_conflict: 'The client was changed at the same moment. Nothing was sealed; try again.',
  sealing_failed: 'Sealing failed and nothing was changed.',
  pii_key_not_configured: 'The sealing key (STUDENT_PII_ENCRYPTION_KEY) is missing or not valid. Nothing was changed.',
  pii_key_missing: 'The details were sealed with another key. Add that key to STUDENT_PII_ENCRYPTION_KEY_OLD.',
  pii_data_unreadable: 'The sealed details cannot be opened with the configured keys.',
  audit_log_write_failed: 'The action was not recorded in the audit log, so it was stopped.',
};

function actionsOf(client) {
  return [
    client.legal_hold_at ? 'release_hold' : 'place_hold',
    client.privacy_state !== 'sealed' && !client.legal_hold_at ? 'seal' : null,
    ...(client.privacy_state !== 'active' ? ['recover_for_farm', 'recover_for_demand'] : []),
  ].filter(Boolean);
}

function downloadDetails(client, answer) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(answer, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `client-${client.student_id}.json`;
  link.click();
  URL.revokeObjectURL(url);
}

async function runAction(orgId, client, action, reason) {
  if (action === 'seal') {
    return authenticatedFetch('system-admin-pseudonymize', {
      method: 'POST',
      body: { org_id: orgId, student_id: client.student_id, reason, actor_confirmation: ACTIONS.seal.typedConfirm },
    });
  }
  const { requestedBy } = ACTIONS[action];
  const target = requestedBy
    ? { action: 'recover', student_id: client.student_id, legal_basis: reason, requested_by: requestedBy }
    : { action, client_profile_id: client.client_profile_id, reason };
  const answer = await authenticatedFetch('system-admin-client-privacy', { method: 'POST', body: { org_id: orgId, ...target } });
  if (requestedBy) downloadDetails(client, answer);
  return answer;
}

const findClients = (orgId, query) => authenticatedFetch('system-admin-client-privacy', {
  method: 'POST', body: { org_id: orgId, action: 'find', query },
});

export default function OrgPrivacyTab({ orgId }) {
  const [query, setQuery] = React.useState('');
  const [result, setResult] = React.useState(null);
  const [searching, setSearching] = React.useState(false);
  const [pending, setPending] = React.useState(null);

  const search = async (text) => {
    setSearching(true);
    try {
      const data = await findClients(orgId, text);
      setResult({ query: text, clients: data?.clients ?? [], limit: data?.limit });
    } catch (error) {
      toast.apiError(error, { fallback: 'Failed to search clients.' });
    } finally {
      setSearching(false);
    }
  };

  const confirm = async ({ reason }) => {
    try {
      await runAction(orgId, pending.client, pending.action, reason);
    } catch (error) {
      throw new Error(ERRORS[error?.code] || `The action failed (${error?.code || 'no answer'}${error?.supportCode ? `, ${error.supportCode}` : ''}).`);
    }
    toast.success(ACTIONS[pending.action].done);
    setPending(null);
    await search(result.query);
  };

  const dialog = pending ? ACTIONS[pending.action] : null;

  return (
    <div className="space-y-4">
      <form
        className="flex gap-2"
        onSubmit={(event) => { event.preventDefault(); if (query.trim()) search(query.trim()); }}
      >
        <Input
          dir="auto"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Client name"
          aria-label="Client name"
          autoComplete="off"
        />
        <Button type="submit" variant="outline" disabled={searching || !query.trim()}>
          <Search className="me-1.5 h-4 w-4" aria-hidden="true" />
          {searching ? 'Searching…' : 'Find'}
        </Button>
      </form>

      {result && result.clients.length === 0 ? (
        <p className="text-sm text-slate-500">No client with this name.</p>
      ) : null}

      {result?.clients.length ? (
        <div className="divide-y divide-slate-100 rounded-md border border-slate-200">
          {result.clients.map((client) => (
            <div key={client.student_id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5">
              <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm font-medium text-slate-900">
                <bdi>{client.name}</bdi>
                <StatusBadge tone={STATES[client.privacy_state].tone} size="sm">{STATES[client.privacy_state].label}</StatusBadge>
                {client.legal_hold_at ? <StatusBadge tone="warning" size="sm">Legal hold</StatusBadge> : null}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {actionsOf(client).map((action) => (
                  <Button key={action} type="button" size="sm" variant="outline" onClick={() => setPending({ client, action })}>
                    {ACTIONS[action].label}
                  </Button>
                ))}
              </div>
            </div>
          ))}
        </div>
      ) : null}
      {result && result.clients.length === result.limit ? (
        <p className="text-xs text-slate-500">Showing the first {result.limit}. Write more of the name to narrow the list.</p>
      ) : null}

      <ConfirmActionDialog
        open={Boolean(pending)}
        onOpenChange={(open) => { if (!open) setPending(null); }}
        title={dialog ? `${dialog.label}: ${pending.client.name}` : ''}
        description={dialog?.description}
        severity={dialog?.severity}
        confirmLabel={dialog?.label}
        requireReason
        reasonLabel={dialog?.reasonLabel}
        reasonPlaceholder="A case or request number. No personal details."
        requireTypedConfirm={dialog?.typedConfirm ?? null}
        onConfirm={confirm}
      />
    </div>
  );
}
